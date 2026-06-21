'use strict';
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const config = require('./config');

// ---------------------------------------------------------------------------
// SQLite = the durable SOURCE OF TRUTH.
//   query        : normalised text (primary key)  -> also the prefix-scan index
//   count        : all-time popularity (scaled)
//   trend_score  : lazily-decayed recency score (Phase 3)
//   last_updated : epoch ms of the last touch     (Phase 3 decay + recency pool)
// The Redis cache is an OPTIMISATION layered on top of this; the DB can always
// rebuild any cache entry on a miss.
// ---------------------------------------------------------------------------

fs.mkdirSync(path.dirname(config.DB_PATH), { recursive: true });
const db = new Database(config.DB_PATH);

db.pragma('journal_mode = WAL'); // concurrent reads while a write commits
db.pragma('synchronous = NORMAL'); // fast + safe enough for a tolerant counter store

db.exec(`
  CREATE TABLE IF NOT EXISTS queries (
    query        TEXT    PRIMARY KEY,
    count        INTEGER NOT NULL DEFAULT 0,
    trend_score  REAL    NOT NULL DEFAULT 0,
    last_updated INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_count        ON queries(count DESC);
  CREATE INDEX IF NOT EXISTS idx_last_updated ON queries(last_updated DESC);
`);

// Exclusive upper bound so a prefix range scan rides the primary-key index.
// Anything starting with `prefix` is >= prefix and < prefix + '￿'.
function prefixUpper(prefix) {
  return prefix + '￿';
}

// --- prepared statements ----------------------------------------------------
const stmts = {
  countRows: db.prepare('SELECT COUNT(*) AS n FROM queries'),

  byPrefixCount: db.prepare(`
    SELECT query, count
    FROM queries
    WHERE query >= @lo AND query < @hi
    ORDER BY count DESC
    LIMIT @limit
  `),

  // Candidate pools for trending (Phase 3): hottest by count, freshest by recency.
  byPrefixTopCount: db.prepare(`
    SELECT query, count, trend_score, last_updated
    FROM queries
    WHERE query >= @lo AND query < @hi
    ORDER BY count DESC
    LIMIT @limit
  `),
  byPrefixTopRecent: db.prepare(`
    SELECT query, count, trend_score, last_updated
    FROM queries
    WHERE query >= @lo AND query < @hi
    ORDER BY last_updated DESC, trend_score DESC
    LIMIT @limit
  `),

  getOne: db.prepare('SELECT query, count, trend_score, last_updated FROM queries WHERE query = ?'),

  // Global top-N by count — placeholder for the trending panel until the
  // recency-aware version lands in Phase 3.
  topGlobalCount: db.prepare('SELECT query, count FROM queries ORDER BY count DESC LIMIT @limit'),
  // Globally most-recently-searched (Phase 3 recency pool / live activity feed).
  topGlobalRecent: db.prepare(`
    SELECT query, count, trend_score, last_updated
    FROM queries WHERE last_updated > 0
    ORDER BY last_updated DESC LIMIT @limit
  `),

  // Direct single-search increment (Phase 1 write path). Leaves trend_score
  // untouched; the batch flush (Phase 4) is what computes the decayed trend.
  incr: db.prepare(`
    INSERT INTO queries (query, count, last_updated)
    VALUES (@query, 1, @ts)
    ON CONFLICT(query) DO UPDATE SET
      count        = count + 1,
      last_updated = @ts
  `),

  // Single-search upsert that also maintains the decaying trend score.
  // The caller computes @newTrend = decayed(old) + 1 in JS (SQLite has no pow
  // guaranteed). A brand-new row starts at trend_score = 1.
  upsertTrend: db.prepare(`
    INSERT INTO queries (query, count, trend_score, last_updated)
    VALUES (@query, 1, 1, @ts)
    ON CONFLICT(query) DO UPDATE SET
      count        = count + 1,
      trend_score  = @newTrend,
      last_updated = @ts
  `),

  // Upsert used by the batch flush (Phase 4): add delta to count, set recency.
  upsert: db.prepare(`
    INSERT INTO queries (query, count, trend_score, last_updated)
    VALUES (@query, @delta, @trend, @ts)
    ON CONFLICT(query) DO UPDATE SET
      count        = count + @delta,
      trend_score  = @trend,
      last_updated = @ts
  `),

  // Globally hottest by raw (pre-decay) trend score — pool for the /trending panel.
  topByTrend: db.prepare(`
    SELECT query, count, trend_score, last_updated
    FROM queries WHERE last_updated > 0
    ORDER BY trend_score DESC LIMIT @limit
  `),

  // Idempotent bulk load (insert-or-replace) used by the data loader (Phase 0).
  load: db.prepare(`
    INSERT INTO queries (query, count, trend_score, last_updated)
    VALUES (@query, @count, 0, 0)
    ON CONFLICT(query) DO UPDATE SET
      count = MAX(count, excluded.count)
  `),
};

// --- public API -------------------------------------------------------------
function rowCount() {
  return stmts.countRows.get().n;
}

function getSuggestionsByCount(prefix, limit = config.MAX_SUGGESTIONS) {
  return stmts.byPrefixCount.all({ lo: prefix, hi: prefixUpper(prefix), limit });
}

function getCandidatePool(prefix, poolSize = config.CANDIDATE_POOL) {
  const args = { lo: prefix, hi: prefixUpper(prefix), limit: poolSize };
  const byCount = stmts.byPrefixTopCount.all(args);
  const byRecent = stmts.byPrefixTopRecent.all(args);
  const merged = new Map();
  for (const r of byCount) merged.set(r.query, r);
  for (const r of byRecent) merged.set(r.query, r);
  return [...merged.values()];
}

function getOne(query) {
  return stmts.getOne.get(query);
}

function getTopGlobal(limit = 10) {
  return stmts.topGlobalCount.all({ limit });
}

function getRecentlySearched(limit = 10) {
  return stmts.topGlobalRecent.all({ limit });
}

function incrementOne(query, ts) {
  stmts.incr.run({ query, ts });
}

// Record one search with lazy decay: read the old score, decay it by the time
// elapsed since its last touch, add 1, write it back — all in one transaction.
const recordHit = db.transaction((query, ts, halfLifeMs) => {
  const row = stmts.getOne.get(query);
  let newTrend = 1;
  if (row) {
    const dt = Math.max(0, ts - row.last_updated);
    newTrend = row.trend_score * Math.pow(0.5, dt / halfLifeMs) + 1;
  }
  stmts.upsertTrend.run({ query, ts, newTrend });
  return newTrend;
});

// Flush a whole batch in ONE transaction (Phase 4). For each coalesced
// (query, delta): decay the old trend score forward to flushTs, then add the
// batched delta once (a bounded approximation of adding 1 delta-times — the
// batch window is seconds, the half-life is an hour+, so the error is noise).
const flushBatch = db.transaction((entries, flushTs, halfLifeMs) => {
  let upserts = 0;
  for (const [query, delta] of entries) {
    const row = stmts.getOne.get(query);
    const decayed = row
      ? row.trend_score * Math.pow(0.5, Math.max(0, flushTs - row.last_updated) / halfLifeMs)
      : 0;
    stmts.upsert.run({ query, delta, trend: decayed + delta, ts: flushTs });
    upserts++;
  }
  return upserts;
});

// Pool of currently-active queries for the global trending panel:
// union of hottest-by-trend and most-recent.
function getTrendingPool(limit = 200) {
  const merged = new Map();
  for (const r of stmts.topByTrend.all({ limit })) merged.set(r.query, r);
  for (const r of stmts.topGlobalRecent.all({ limit })) merged.set(r.query, r);
  return [...merged.values()];
}

// Bulk insert-or-replace inside one transaction (Phase 0 loader).
const loadMany = db.transaction((rows) => {
  for (const r of rows) stmts.load.run(r);
});

module.exports = {
  db,
  stmts,
  prefixUpper,
  rowCount,
  getSuggestionsByCount,
  getCandidatePool,
  getOne,
  getTopGlobal,
  getRecentlySearched,
  getTrendingPool,
  incrementOne,
  recordHit,
  flushBatch,
  loadMany,
};
