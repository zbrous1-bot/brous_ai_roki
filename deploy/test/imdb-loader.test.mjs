import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DEPLOY } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { buildSql } = require(path.join(DEPLOY, 'scripts/load-imdb-ratings.js'));

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch (_) { /* older Node: skip below */ }
const sqliteTest = DatabaseSync ? test : test.skip;

const TSV = 'tconst\taverageRating\tnumVotes\ntt0000001\t8.1\t500\ntt0000002\t5.0\t10\ntt0000003\t7.2\t90\nbad\t1\t1\n';

async function buildFile() {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'imdb-')), 'ratings.sql');
  const stats = await buildSql(TSV, out);
  return { sql: fs.readFileSync(out, 'utf8'), stats };
}

function liveDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE imdb_ratings (tconst TEXT PRIMARY KEY, rating REAL NOT NULL, votes INTEGER NOT NULL)');
  db.exec("INSERT INTO imdb_ratings VALUES ('ttOLD', 9.9, 99999)");
  db.exec('CREATE TABLE play_jobs (id TEXT PRIMARY KEY)');
  db.exec("INSERT INTO play_jobs VALUES ('keep-me')");
  return db;
}
const rows = (db, table) => db.prepare(`SELECT tconst FROM ${table} ORDER BY tconst`).all().map(r => r.tconst);

test('loader SQL: keeps rows at or above the vote floor and skips junk', async () => {
  const { stats } = await buildFile();
  assert.deepEqual([stats.kept, stats.skipped], [2, 2]);
});

sqliteTest('loader SQL: a full run replaces the table and leaves other tables alone', async () => {
  const { sql } = await buildFile();
  const db = liveDb();
  db.exec(sql);
  assert.deepEqual(rows(db, 'imdb_ratings'), ['tt0000001', 'tt0000003']);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'imdb_ratings_new'").all().length, 0, 'no side table left behind');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM play_jobs').get().n, 1, 'Play queue table untouched');
});

sqliteTest('loader SQL: a run that dies before the swap leaves the live table untouched', async () => {
  const { sql } = await buildFile();
  const statements = sql.split(';\n').filter(Boolean);
  const beforeSwap = statements.slice(0, -2); // everything except DROP imdb_ratings and the RENAME
  assert.match(statements.at(-2), /DROP TABLE IF EXISTS imdb_ratings$/);
  assert.match(statements.at(-1), /RENAME TO imdb_ratings$/);
  const db = liveDb();
  for (const s of beforeSwap) db.exec(s + ';');
  assert.deepEqual(rows(db, 'imdb_ratings'), ['ttOLD'], 'live table still has the old data');
  // and a rerun from scratch recovers cleanly even with the half-built side table present
  db.exec(sql);
  assert.deepEqual(rows(db, 'imdb_ratings'), ['tt0000001', 'tt0000003']);
});
