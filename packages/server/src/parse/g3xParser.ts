import type { Readable } from 'node:stream';
import { parse } from 'csv-parse';
import {
  conversionFor,
  normalizeUnit,
  parseG3xTimestamp,
  PARAM_BY_NAME,
  type Convert,
  type ParameterMap,
  type Sample,
} from '@foqa/shared';

/**
 * Streaming, garbage-tolerant G3X CSV parser (Stage A).
 *
 * File shape: `#airframe_info ...` metadata line, two header rows, then 1 Hz
 * data rows in local time + UTC offset. The header rows are either
 *  - long names with units, "GPS Altitude (ft)", then short names, "AltGPS"
 *    (what a G3X Touch writes; some short names are blank, and exported files
 *    may lack the short-name row), or
 *  - a `#`-prefixed units row, then the names (G1000 family, g3x-synth).
 * Tolerates torn last rows, NUL filler after a power cut, `---`/empty null tokens, duplicate timestamps
 * (first wins) and out-of-order rows (sorted). Columns not in the parameter
 * map — or whose units can't be safely converted — are preserved verbatim in
 * `extra` rather than guessed at.
 */

export interface ParsedLog {
  metadata: Record<string, string>;
  samples: Sample[];
  warnings: string[];
  /** Rows discarded (unparseable time, torn beyond use). */
  droppedRows: number;
  duplicateRows: number;
}

const NULL_TOKENS = new Set(['', '---', '--', 'NaN']);

/** First cell of the long-name row, e.g. "Date (yyyy-mm-dd)"; exports prefix it with '#'. */
const LONG_NAME_ROW = /^#?\s*Date \(/;

/** "GPS Altitude (ft)" → name "GPS Altitude", unit "ft"; no parentheses → no unit. */
function splitLongName(cell: string): { name: string; unit?: string } {
  const m = /^(.*?)\s*\(([^()]*)\)$/.exec(cell);
  return m ? { name: m[1]!, unit: m[2]! } : { name: cell };
}

/** Empty, a null token, or NUL bytes (space the unit reserved but had not written yet). */
function isNull(raw: string | undefined): raw is undefined {
  return raw === undefined || NULL_TOKENS.has(raw) || raw.includes('\0');
}

interface ColumnPlan {
  index: number;
  header: string;
  kind: 'canonical' | 'extra';
  canonical?: string;
  convert?: Convert;
}

function parseAirframeInfo(line: string): Record<string, string> {
  const meta: Record<string, string> = {};
  for (const m of line.matchAll(/([a-zA-Z_][a-zA-Z0-9_ ]*)=("([^"]*)"|[^,]*)/g)) {
    const key = m[1]!.trim();
    const value = (m[3] ?? m[2] ?? '').trim();
    if (key) meta[key] = value;
  }
  return meta;
}

export async function parseG3xCsv(input: Readable, map: ParameterMap): Promise<ParsedLog> {
  const warnings: string[] = [];
  const metadata: Record<string, string> = {};
  let unitsRow: (string | undefined)[] | null = null;
  let longNames: string[] | null = null;
  let plan: ColumnPlan[] | null = null;
  let timeIdx: { date: number; time: number; offset: number } | null = null;

  const parser = parse({
    relax_column_count: true,
    relax_quotes: true,
    skip_empty_lines: true,
    trim: true,
    bom: true,
    comment: undefined,
  });

  const byTs = new Map<number, Sample>();
  let droppedRows = 0;
  let duplicateRows = 0;
  let headerDone = false;
  /** The last data row, when it is shorter than the header: its last cell may be cut in half. */
  let tornTail: { sample: Sample; index: number } | null = null;

  const buildPlan = (headers: string[]): void => {
    const longBase = longNames?.map((n) => splitLongName(n).name);
    const findTime = (names: string[]): number => {
      const i = headers.findIndex((h) => names.includes(h));
      return i >= 0 ? i : (longBase?.findIndex((h) => names.includes(h)) ?? -1);
    };
    const dateIdx = findTime(map.time.date);
    const tIdx = findTime(map.time.time);
    const oIdx = findTime(map.time.utcOffset);
    if (dateIdx < 0 || tIdx < 0 || oIdx < 0) {
      throw new Error(
        `G3X header missing time columns (found date=${dateIdx}, time=${tIdx}, offset=${oIdx})`,
      );
    }
    timeIdx = { date: dateIdx, time: tIdx, offset: oIdx };

    const columns = Array.from(
      { length: Math.max(headers.length, longNames?.length ?? 0) },
      (_, index) => {
        const short = headers[index] ?? '';
        const base = longBase?.[index] ?? '';
        const known = map.headerToCanonical.has(short) ? short : base;
        return {
          index,
          header: short || longNames?.[index] || `column ${index + 1}`,
          known,
          canonical: map.headerToCanonical.get(known),
        };
      },
    ).filter((c) => c.index !== dateIdx && c.index !== tIdx && c.index !== oIdx);

    // Two columns can map to one parameter (coolant and CHT1). The spelling listed first in
    // parameter-map.yaml wins and the other is kept in extra, whatever their order in the file.
    const rank = new Map([...map.headerToCanonical.keys()].map((h, i) => [h, i]));
    const winner = new Map<string, (typeof columns)[number]>();
    for (const c of columns) {
      if (!c.canonical) continue;
      const best = winner.get(c.canonical);
      if (!best || rank.get(c.known)! < rank.get(best.known)!) winner.set(c.canonical, c);
    }

    plan = columns.map((c): ColumnPlan => {
      const { index, header, canonical } = c;
      if (!canonical) return { index, header, kind: 'extra' };
      const used = winner.get(canonical)!;
      if (used !== c) {
        warnings.push(
          `column "${header}": ${canonical} already comes from "${used.header}"; keeping raw in extra`,
        );
        return { index, header, kind: 'extra' };
      }
      const def = PARAM_BY_NAME.get(canonical)!;
      const rawUnit = unitsRow?.[index];
      const sourceUnit = rawUnit !== undefined ? normalizeUnit(rawUnit) : def.unit;
      const convert = conversionFor(sourceUnit, def.unit);
      if (!convert) {
        warnings.push(
          `column "${header}": unit "${sourceUnit}" cannot be converted to ${def.unit}; keeping raw in extra`,
        );
        return { index, header, kind: 'extra' };
      }
      return { index, header, kind: 'canonical', canonical, convert };
    });
  };

  for await (const record of input.pipe(parser)) {
    const cells = record as string[];
    const first = cells[0] ?? '';
    if (!headerDone) {
      if (first.startsWith('#airframe_info') || first.startsWith('# airframe_info')) {
        Object.assign(metadata, parseAirframeInfo(cells.join(',')));
        continue;
      }
      if (longNames === null && LONG_NAME_ROW.test(first)) {
        longNames = cells.map((c, i) => (i === 0 ? c.replace(/^#/, '') : c).trim());
        unitsRow = longNames.map((c) => splitLongName(c).unit);
        continue;
      }
      if (first.startsWith('#')) {
        unitsRow = cells.map((c) => c.replace(/^#/, '').trim());
        continue;
      }
      headerDone = true;
      if (longNames && /^\d{4}-/.test(first)) {
        buildPlan([]); // no short-name row: this is already the first data row
      } else {
        buildPlan(cells.map((c) => c.trim())); // column header row
        continue;
      }
    }
    if (first.startsWith('#')) continue; // stray comment mid-file
    tornTail = null;

    const ti = timeIdx!;
    const dateCell = cells[ti.date];
    const timeCell = cells[ti.time];
    const offsetCell = cells[ti.offset];
    if (dateCell === undefined || timeCell === undefined || offsetCell === undefined) {
      droppedRows++;
      continue;
    }
    const ts = parseG3xTimestamp(dateCell, timeCell, offsetCell);
    if (!ts) {
      droppedRows++;
      continue;
    }
    if (byTs.has(ts.getTime())) {
      duplicateRows++;
      continue; // first row for a timestamp wins
    }

    const values: Record<string, number | null> = {};
    const extra: Record<string, string> = {};
    for (const col of plan!) {
      const raw = cells[col.index];
      if (col.kind === 'canonical') {
        if (isNull(raw)) {
          values[col.canonical!] = null;
        } else {
          const n = Number(raw);
          values[col.canonical!] = Number.isFinite(n) ? col.convert!(n) : null;
        }
      } else if (!isNull(raw)) {
        extra[col.header] = raw;
      }
    }
    const sample: Sample = { ts, values, extra };
    byTs.set(ts.getTime(), sample);
    if (cells.length <= plan!.at(-1)!.index) tornTail = { sample, index: cells.length - 1 };
  }

  if (tornTail !== null) {
    const { sample, index } = tornTail as { sample: Sample; index: number };
    const col = plan!.find((c) => c.index === index);
    if (col?.kind === 'canonical') sample.values[col.canonical!] = null;
    else if (col) delete sample.extra[col.header];
  }

  if (!headerDone) throw new Error('no column header row found — not a G3X log?');

  const samples = [...byTs.values()].sort((a, b) => a.ts.getTime() - b.ts.getTime());
  if (duplicateRows > 0) warnings.push(`${duplicateRows} duplicate-timestamp rows ignored`);
  if (droppedRows > 0) warnings.push(`${droppedRows} unparseable rows dropped`);
  return { metadata, samples, warnings, droppedRows, duplicateRows };
}
