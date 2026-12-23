import type pg from 'pg';
import { haversineNm, type AircraftConfig, type Sample } from '@foqa/shared';

/**
 * Flight assembly: group log sessions (power cycles) into flights and
 * reconcile the flights table. Runs as a global idempotent pass — the result
 * is independent of file arrival order, which makes reprocessing and
 * out-of-order ingest trivial.
 */

/** gs above this = definitely not taxiing (used as the "airborne" stitch hint). */
const AIRBORNE_GS_KT = 40;
/** Session ended airborne if the last airborne sample is within this of the end. */
const ENDED_AIRBORNE_SLOP_S = 15;

export interface SessionStats {
  startTs: Date;
  endTs: Date;
  sampleCount: number;
  firstMoveTs: Date | null;
  lastMoveTs: Date | null;
  firstAirborneTs: Date | null;
  lastAirborneTs: Date | null;
  startLat: number | null;
  startLon: number | null;
  endLat: number | null;
  endLon: number | null;
}

/** Movement = gs > threshold sustained for `sustainS` consecutive seconds. */
export function computeSessionStats(samples: Sample[], aircraft: AircraftConfig): SessionStats {
  if (samples.length === 0) throw new Error('empty session');
  const gsAt = (i: number) => samples[i]!.values.gs_kt ?? 0;
  const { moving_gs_kt, moving_sustain_s } = aircraft.phases;

  let firstMove: Date | null = null;
  let lastMove: Date | null = null;
  let run = 0;
  for (let i = 0; i < samples.length; i++) {
    if (gsAt(i) > moving_gs_kt) {
      run++;
      if (run >= moving_sustain_s && firstMove === null) firstMove = samples[i - run + 1]!.ts;
      if (run >= moving_sustain_s) lastMove = samples[i]!.ts;
    } else {
      run = 0;
    }
  }
  let firstAirborne: Date | null = null;
  let lastAirborne: Date | null = null;
  for (const s of samples) {
    if ((s.values.gs_kt ?? 0) > AIRBORNE_GS_KT) {
      firstAirborne ??= s.ts;
      lastAirborne = s.ts;
    }
  }
  const first = samples[0]!;
  const last = samples.at(-1)!;
  // The row a power cut tore, and the first rows after it, may have no position; stitching
  // needs the nearest one that is there.
  const hasPosition = (s: Sample) => s.values.lat != null && s.values.lon != null;
  const firstPos = samples.find(hasPosition);
  const lastPos = samples.findLast(hasPosition);
  return {
    startTs: first.ts,
    endTs: last.ts,
    sampleCount: samples.length,
    firstMoveTs: firstMove,
    lastMoveTs: lastMove,
    firstAirborneTs: firstAirborne,
    lastAirborneTs: lastAirborne,
    startLat: firstPos?.values.lat ?? null,
    startLon: firstPos?.values.lon ?? null,
    endLat: lastPos?.values.lat ?? null,
    endLon: lastPos?.values.lon ?? null,
  };
}

export interface SessionRow {
  id: number;
  raw_file_id: number;
  start_ts: Date;
  end_ts: Date;
  sample_count: number;
  first_move_ts: Date | null;
  last_move_ts: Date | null;
  first_airborne: Date | null;
  last_airborne: Date | null;
  start_lat: number | null;
  start_lon: number | null;
  end_lat: number | null;
  end_lon: number | null;
  flight_id: number | null;
}

function endedAirborne(s: SessionRow): boolean {
  return (
    s.last_airborne !== null &&
    s.end_ts.getTime() - s.last_airborne.getTime() < ENDED_AIRBORNE_SLOP_S * 1000
  );
}

/**
 * The aircraft moved during both sessions at the same time, so both describe one flight (a
 * partial and a full copy of a log). Overlapping start and end times alone do not prove that:
 * until the unit has a GPS fix its clock can be minutes, or years, off, and then a session
 * seems to span flights it has nothing to do with. Movement needs GPS, so its times are right.
 */
function movedTogether(a: SessionRow, b: SessionRow): boolean {
  return (
    a.first_move_ts !== null &&
    a.last_move_ts !== null &&
    b.first_move_ts !== null &&
    b.last_move_ts !== null &&
    a.first_move_ts <= b.last_move_ts &&
    b.first_move_ts <= a.last_move_ts
  );
}

/**
 * The power was cut in the air and came back nearby soon after. The gap may be negative: the
 * unit can restart with its clock slow.
 */
function resumedAfterCut(prev: SessionRow, s: SessionRow, aircraft: AircraftConfig): boolean {
  return (
    endedAirborne(prev) &&
    Math.abs(s.start_ts.getTime() - prev.end_ts.getTime()) < aircraft.stitching.max_gap_s * 1000 &&
    prev.end_lat !== null &&
    prev.end_lon !== null &&
    s.start_lat !== null &&
    s.start_lon !== null &&
    haversineNm(prev.end_lat, prev.end_lon, s.start_lat, s.start_lon) <
      aircraft.stitching.max_dist_nm
  );
}

/** Pure grouping: sessions sorted by start_ts → stitched groups. */
export function groupSessions(sessions: SessionRow[], aircraft: AircraftConfig): SessionRow[][] {
  const sorted = [...sessions].sort((a, b) => a.start_ts.getTime() - b.start_ts.getTime());
  const groups: SessionRow[][] = [];
  let current: { group: SessionRow[]; last: SessionRow } | undefined; // last = ends last
  for (const s of sorted) {
    const same = groups.find((g) => g.some((o) => movedTogether(o, s)));
    if (same) {
      same.push(s);
      if (current?.group === same && s.end_ts > current.last.end_ts) current.last = s;
    } else if (current && resumedAfterCut(current.last, s, aircraft)) {
      current.group.push(s);
      if (s.end_ts > current.last.end_ts) current.last = s;
    } else {
      const group = [s];
      groups.push(group);
      // Avionics switched on without moving, inside a longer session, must not end that one.
      if (!current || s.first_move_ts !== null || s.end_ts > current.last.end_ts) {
        current = { group, last: s };
      }
    }
  }
  return groups;
}

export interface ReconcileResult {
  /** Flights whose composition or bounds changed (need [re]analysis). */
  changedFlightIds: number[];
  /**
   * Raw files whose session had no flight until now. Samples are only stored with a flight,
   * so theirs still have to be loaded.
   */
  attachedRawFileIds: number[];
}

function edge(times: (Date | null)[], pick: 'min' | 'max'): Date | null {
  const ms = times.filter((t): t is Date => t !== null).map((t) => t.getTime());
  return ms.length === 0 ? null : new Date(Math[pick](...ms));
}

/**
 * Move samples from one flight to another, all or those of one session. A timestamp the target
 * already has stays as it is there: the clocks of two sessions can overlap.
 */
async function moveSamples(
  client: pg.PoolClient,
  from: number,
  to: number,
  session?: SessionRow,
): Promise<void> {
  const args = [to, from, session?.start_ts ?? '-infinity', session?.end_ts ?? 'infinity'];
  for (const table of ['samples', 'samples_derived']) {
    await client.query(
      `UPDATE ${table} s SET flight_id = $1
       WHERE s.flight_id = $2 AND s.ts BETWEEN $3 AND $4
         AND NOT EXISTS (SELECT 1 FROM ${table} t WHERE t.flight_id = $1 AND t.ts = s.ts)`,
      args,
    );
  }
}

/**
 * Reconcile the flights table with the current session grouping, inside the
 * caller's transaction. Creates flights for new groups, merges flights when a
 * late-arriving file joins two, updates bounds, deletes orphaned flights.
 */
export async function reconcileFlights(
  client: pg.PoolClient,
  aircraft: AircraftConfig,
  parserVersion: number,
): Promise<ReconcileResult> {
  const res = await client.query('SELECT * FROM log_sessions ORDER BY start_ts');
  const sessions = res.rows as SessionRow[];
  const groups = groupSessions(sessions, aircraft);
  const changed = new Set<number>();
  const keptFlightIds = new Set<number>();
  const attached = new Set<number>();

  for (const group of groups) {
    const withMovement = group.filter((s) => s.first_move_ts !== null);
    if (withMovement.length === 0) continue; // engine-run only, no flight

    const startTs = edge(withMovement.map((s) => s.first_move_ts), 'min')!;
    const endTs = edge(withMovement.map((s) => s.last_move_ts), 'max')!;
    const takeoffTs = edge(group.map((s) => s.first_airborne), 'min');
    const landingTs = edge(group.map((s) => s.last_airborne), 'max');
    const stitched = group.length > 1;

    // A flight an earlier group already kept is being split: this group needs its own.
    const existingIds = [
      ...new Set(
        group
          .map((s) => s.flight_id)
          .filter((v): v is number => v !== null && !keptFlightIds.has(v)),
      ),
    ];
    let flightId: number;
    if (existingIds.length === 0) {
      const ins = await client.query(
        `INSERT INTO flights (start_ts, end_ts, takeoff_ts, landing_ts, stitched, parser_version, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'parsed') RETURNING id`,
        [startTs, endTs, takeoffTs, landingTs, stitched, parserVersion],
      );
      flightId = ins.rows[0].id as number;
      changed.add(flightId);
    } else {
      flightId = Math.min(...existingIds);
      for (const merge of existingIds.filter((id) => id !== flightId)) {
        await moveSamples(client, merge, flightId);
        await client.query('UPDATE log_sessions SET flight_id = $1 WHERE flight_id = $2', [flightId, merge]);
        await client.query('DELETE FROM flights WHERE id = $1', [merge]);
        for (const s of sessions) if (s.flight_id === merge) s.flight_id = flightId;
        changed.add(flightId);
      }
      const before = (
        await client.query('SELECT start_ts, end_ts FROM flights WHERE id = $1', [flightId])
      ).rows[0] as { start_ts: Date; end_ts: Date };
      const boundsChanged =
        before.start_ts.getTime() !== startTs.getTime() ||
        before.end_ts.getTime() !== endTs.getTime();
      await client.query(
        `UPDATE flights
           SET start_ts = $2, end_ts = $3, takeoff_ts = $4, landing_ts = $5, stitched = $6,
               parser_version = $7,
               status = CASE WHEN $8 THEN 'parsed' ELSE status END
         WHERE id = $1`,
        [flightId, startTs, endTs, takeoffTs, landingTs, stitched, parserVersion, boundsChanged],
      );
      if (boundsChanged) changed.add(flightId);
    }
    keptFlightIds.add(flightId);
    for (const s of group) {
      if (s.flight_id !== flightId) {
        if (s.flight_id === null) {
          attached.add(s.raw_file_id);
        } else {
          await moveSamples(client, s.flight_id, flightId, s);
        }
        await client.query('UPDATE log_sessions SET flight_id = $1 WHERE id = $2', [flightId, s.id]);
        changed.add(flightId);
      }
    }
  }

  // Remove flights that no longer own any session (cascades samples/derived/phases/events).
  const orphan = await client.query(
    `DELETE FROM flights WHERE id NOT IN (SELECT DISTINCT flight_id FROM log_sessions WHERE flight_id IS NOT NULL)
     RETURNING id`,
  );
  for (const row of orphan.rows) changed.delete(row.id as number);

  return { changedFlightIds: [...changed], attachedRawFileIds: [...attached] };
}
