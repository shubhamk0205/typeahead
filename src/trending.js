'use strict';
const config = require('./config');
const db = require('./db');

// ---------------------------------------------------------------------------
// Trending = recency-aware ranking (the 20-mark feature).
//
// Three ideas, each a deliberate fix from the notebook:
//   1. LAZY EXPONENTIAL DECAY. One trend_score per query, decayed on touch:
//        score = score * 0.5^(Δt / half_life) + 1
//      A spike rockets up, then melts geometrically on its own — no cron job.
//      Below TREND_EPSILON we treat it as 0, so a one-day spike can't rank forever.
//   2. CANDIDATE POOL = top-100 by count ∪ top-100 by recency. The union is how a
//      brand-new surging query (tiny lifetime count) gets a seat at the table.
//   3. NORMALISE then BLEND. Raw count (millions) dwarfs raw recency (double digits),
//      so we scale each to [0,1] within the pool, then:
//        final = α·normCount + (1-α)·normRecency      (α = 0.5)
//      Now both signals have an equal voice.
//
// Fresh-state safety falls out for free: with no activity every recency is 0, so
// normRecency is 0 and final reduces to α·normCount — identical ordering to basic.
// ---------------------------------------------------------------------------

// Decay a stored trend score forward to `now`. Lazily — no background sweep.
function decayedRecency(row, now) {
  if (!row.last_updated || row.last_updated <= 0) return 0;
  const dt = Math.max(0, now - row.last_updated);
  const v = row.trend_score * Math.pow(0.5, dt / config.TREND_HALF_LIFE_MS);
  return v < config.TREND_EPSILON ? 0 : v; // melt below threshold => can't rank forever
}

// Normalise count + decayed recency within a row set, then blend.
function blend(rows, now) {
  if (!rows.length) return [];
  const a = config.TREND_ALPHA;
  const enriched = rows.map((r) => ({
    query: r.query,
    count: r.count,
    recency: decayedRecency(r, now),
  }));
  const maxCount = Math.max(1, ...enriched.map((e) => e.count));
  const maxRec = Math.max(0, ...enriched.map((e) => e.recency));
  for (const e of enriched) {
    const nc = e.count / maxCount;
    const nr = maxRec > 0 ? e.recency / maxRec : 0;
    e.normCount = nc;
    e.normRecency = nr;
    e.score = a * nc + (1 - a) * nr;
  }
  enriched.sort((x, y) => y.score - x.score || y.count - x.count);
  return enriched;
}

// Per-prefix trending ranking — used by /suggest?mode=trending.
function rankTrending(prefix, now = Date.now()) {
  const pool = db.getCandidatePool(prefix, config.CANDIDATE_POOL);
  return blend(pool, now)
    .slice(0, config.MAX_SUGGESTIONS)
    .map((e) => ({ query: e.query, count: e.count, score: Number(e.score.toFixed(4)) }));
}

// Global "what's hot right now" feed — used by the /trending panel.
// Ranked purely by decayed recency (velocity), falling back to top-by-count
// before any searches have happened.
function globalTrending(limit = 10, now = Date.now()) {
  const pool = db.getTrendingPool(config.CANDIDATE_POOL * 2);
  const hot = pool
    .map((r) => ({ query: r.query, count: r.count, score: decayedRecency(r, now) }))
    .filter((e) => e.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((e) => ({ query: e.query, count: e.count, score: Number(e.score.toFixed(3)) }));

  if (hot.length) return { mode: 'trending', trending: hot };
  return { mode: 'count', trending: db.getTopGlobal(limit) }; // no activity yet
}

module.exports = { decayedRecency, blend, rankTrending, globalTrending };
