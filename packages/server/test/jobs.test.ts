import pino from 'pino';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { startJobs } from '../src/pipeline/jobs.js';
import { createTestDb, type TestDb } from './helpers/testdb.js';

let db: TestDb;
beforeEach(async () => {
  db = await createTestDb();
});
afterEach(async () => {
  await db.teardown();
});

it('starts on a database pg-boss 10 has used, and analyzes the flights still waiting', async () => {
  await db.pool.query('CREATE SCHEMA pgboss');
  await db.pool.query('CREATE TABLE pgboss.version (version int PRIMARY KEY)');
  await db.pool.query('INSERT INTO pgboss.version VALUES (24)');
  await db.pool.query(
    `INSERT INTO flights (start_ts, end_ts, parser_version, status)
     VALUES (now(), now(), 1, 'parsed'), (now(), now(), 1, 'analyzed')`,
  );
  const analyzed: number[] = [];
  const jobs = await startJobs({
    pool: db.pool,
    databaseUrl: db.url,
    config: loadConfig(),
    log: pino({ level: 'silent' }),
    analyzeFlight: async (id) => void analyzed.push(id),
  });
  try {
    await vi.waitFor(() => expect(analyzed).toEqual([1]), { timeout: 10_000 });
  } finally {
    await jobs.stop();
  }
}, 20_000);
