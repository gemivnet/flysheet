import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateScenario } from '@foqa/g3x-synth';
import { loadConfig } from '../src/config.js';
import { withTransaction } from '../src/db.js';
import { reconcileFlights } from '../src/pipeline/assemble.js';
import { parseRawFile } from '../src/pipeline/parseFile.js';
import { insertRawFile } from '../src/pipeline/storage.js';
import { createTestDb, type TestDb } from './helpers/testdb.js';

const config = loadConfig();
const dir = mkdtempSync(join(tmpdir(), 'foqa-assembly-'));
let db: TestDb;
let n = 0;

beforeEach(async () => {
  db = await createTestDb();
});
afterEach(async () => {
  await db.teardown();
});

async function register(csv: string): Promise<number> {
  const id = ++n;
  const path = join(dir, `f${id}.csv`);
  writeFileSync(path, csv);
  const row = await insertRawFile(db.pool, {
    sha256: `assembly-${id}`,
    originalName: `f${id}.csv`,
    archivePath: path,
    sizeBytes: csv.length,
  });
  return row!.id;
}
const count = async (sql: string): Promise<number> =>
  Number((await db.pool.query(`SELECT count(*) FROM ${sql}`)).rows[0].count);

/** Rows of a generated CSV without its three header lines, and those lines. */
function split(csv: string): { head: string[]; rows: string[] } {
  const lines = csv.trimEnd().split('\n');
  return { head: lines.slice(0, 3), rows: lines.slice(3) };
}
const join3 = (head: string[], rows: string[], tail = '') =>
  [...head, ...rows].join('\n') + '\n' + tail;

const powerCut = () => generateScenario('power-interruption', { seed: 42 }).files.map((f) => split(f.csv));

describe('stitching a flight across a power cut', () => {
  it('still stitches when the last row was cut off before or inside the position', async () => {
    const [a, b] = powerCut();
    const cells = a!.rows.at(-1)!.split(',');
    const torn = [...cells.slice(0, 3), cells[3]!.slice(0, 2)].join(','); // latitude "41"
    await parseRawFile(db.pool, config, await register(join3(a!.head, a!.rows.slice(0, -1), torn)));
    await parseRawFile(db.pool, config, await register(join3(b!.head, b!.rows)));
    expect(await count('flights')).toBe(1);
  });

  it('still stitches when the unit has no GPS position yet as it comes back', async () => {
    const [a, b] = powerCut();
    const noFix = b!.rows.map((r, i) => {
      const c = r.split(',');
      if (i < 5) c[3] = c[4] = '';
      return c.join(',');
    });
    await parseRawFile(db.pool, config, await register(join3(a!.head, a!.rows)));
    await parseRawFile(db.pool, config, await register(join3(b!.head, noFix)));
    expect(await count('flights')).toBe(1);
  });

  it('keeps the samples of a short file that arrives before the flight it belongs to', async () => {
    const [a, b] = powerCut();
    const short = b!.rows.slice(0, 6); // too short to count as movement on its own
    const first = await parseRawFile(db.pool, config, await register(join3(b!.head, short)));
    expect(first.flightId).toBeNull();
    await parseRawFile(db.pool, config, await register(join3(a!.head, a!.rows)));
    expect(await count('flights')).toBe(1);
    expect(await count('samples')).toBe(a!.rows.length + short.length);
  });

  it('accepts a second file whose clock overlaps the first', async () => {
    const [a] = powerCut();
    // the unit restarted with its clock 20 s slow: same place, timestamps already used
    const again = a!.rows.slice(-20);
    await parseRawFile(db.pool, config, await register(join3(a!.head, a!.rows)));
    await parseRawFile(db.pool, config, await register(join3(a!.head, again)));
    expect(await count(`raw_files WHERE status = 'parsed'`)).toBe(2);
    expect(await count('flights')).toBe(1);
    expect(await count('samples')).toBe(a!.rows.length);
  });
});

describe('a partial copy of a log, then the whole log', () => {
  it.each([['partial first', false], ['whole first', true]])('is one flight, not two (%s)', async (_n, whole) => {
    const { head, rows } = split(generateScenario('normal-xc', { seed: 42 }).files[0]!.csv);
    const part = join3(head, rows.slice(0, Math.floor(rows.length / 2)));
    const files = whole ? [join3(head, rows), part] : [part, join3(head, rows)];
    const ids: number[] = [];
    for (const f of files) {
      ids.push(await register(f));
      await parseRawFile(db.pool, config, ids.at(-1)!);
    }
    const check = async () => {
      expect(await count('flights')).toBe(1);
      expect(await count('samples')).toBe(rows.length);
      const f = (await db.pool.query('SELECT start_ts, end_ts FROM flights')).rows[0];
      const s = (await db.pool.query('SELECT max(last_move_ts) AS e, min(first_move_ts) AS b FROM log_sessions')).rows[0];
      expect(f.end_ts).toEqual(s.e);
      expect(f.start_ts).toEqual(s.b);
    };
    await check();
    // reparsing the partial copy must not take the whole log's samples with it
    for (const id of ids) {
      await parseRawFile(db.pool, config, id);
      await check();
    }
  });
});

describe('a clock that is wrong until the unit has a GPS fix', () => {
  const xc = () => split(generateScenario('normal-xc', { seed: 42 }).files[0]!.csv);
  const at = (row: string) => Date.parse(`${row.split(',').slice(0, 2).join('T')}Z`);
  const shift = (row: string, ms: number) => {
    const t = new Date(at(row) + ms).toISOString();
    return [t.slice(0, 10), t.slice(11, 19), ...row.split(',').slice(2)].join(',');
  };
  const load = async (...logs: string[][]) => {
    for (const rows of logs) {
      await parseRawFile(db.pool, config, await register(join3(xc().head, rows)));
    }
  };
  const perFlight = async () =>
    (await db.pool.query('SELECT count(*)::int AS n FROM samples GROUP BY flight_id')).rows.map((r) => r.n);

  it.each([false, true])('does not join two flights with a quick turn between them (reversed: %s)', async (rev) => {
    const { rows } = xc();
    const turn = at(rows.at(-1)!) - at(rows[0]!) + 60_000;
    const next = rows.map((r, i) => shift(r, turn - (i < 30 ? 186_000 : 0)));
    await load(...(rev ? [next, rows] : [rows, next]));
    expect(await perFlight()).toEqual([rows.length, rows.length]);
  });

  it('does not join every flight since the year the clock fell back to', async () => {
    const { rows } = xc();
    const day = 86_400_000;
    const reset = rows.map((r, i) => (i < 20 ? shift(r, -9000 * day) : r));
    await load(rows.map((r) => shift(r, -30 * day)), rows.map((r) => shift(r, -10 * day)), reset);
    expect(await perFlight()).toEqual([rows.length, rows.length, rows.length]);
  });
});

it('the row a power cut tore is completed by the whole log', async () => {
  const { head, rows } = split(generateScenario('normal-xc', { seed: 42 }).files[0]!.csv);
  const torn = rows[900]!.slice(0, 60);
  await parseRawFile(db.pool, config, await register(join3(head, rows.slice(0, 900), torn)));
  await parseRawFile(db.pool, config, await register(join3(head, rows)));
  expect(await count('samples')).toBe(rows.length);
  expect(await count('samples WHERE rpm IS NULL')).toBe(0);
});

it('joins two flights that share timestamps when a later file shows they are one', async () => {
  const { head, rows } = split(generateScenario('normal-xc', { seed: 42 }).files[0]!.csv);
  // The second half starts with a slow clock and no GPS, miles from where the first one ends.
  const noGps = rows.slice(890, 895).map((r) => [...r.split(',').slice(0, 3), ',,,'].join(','));
  const load = async (r: string[]) =>
    parseRawFile(db.pool, config, await register(join3(head, r)));
  await load(rows.slice(0, 900));
  await load([...noGps, ...rows.slice(1300)]);
  expect(await count('flights')).toBe(2);
  await load(rows);
  expect(await count('flights')).toBe(1);
  expect(await count('samples')).toBe(rows.length);
  expect(await count('samples WHERE rpm IS NULL')).toBe(0);
});

describe('re-analysis after flights change', () => {
  it('reports a flight whose bounds moved', async () => {
    const [a] = powerCut();
    const res = await parseRawFile(db.pool, config, await register(join3(a!.head, a!.rows)));
    await db.pool.query(`UPDATE flights SET status = 'analyzed'`);
    await db.pool.query(`UPDATE log_sessions SET last_move_ts = last_move_ts - interval '60 seconds'`);
    const { changedFlightIds } = await withTransaction(db.pool, (c) =>
      reconcileFlights(c, config.aircraft, 1),
    );
    expect(changedFlightIds).toEqual([res.flightId]);
  });

  it('splits a flight in two, samples included, when the stitching limit is tightened', async () => {
    const files = powerCut();
    for (const f of files) await parseRawFile(db.pool, config, await register(join3(f.head, f.rows)));
    expect(await count('flights')).toBe(1);
    const strict = { ...config.aircraft, stitching: { ...config.aircraft.stitching, max_gap_s: 1 } };
    await withTransaction(db.pool, (c) => reconcileFlights(c, strict, 1));
    const per = await db.pool.query('SELECT count(*)::int AS n FROM samples GROUP BY flight_id ORDER BY min(ts)');
    expect(await count('flights')).toBe(2);
    expect(per.rows.map((r) => r.n)).toEqual(files.map((f) => f.rows.length));
  });
});
