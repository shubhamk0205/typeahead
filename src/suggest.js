'use strict';
const { normalize } = require('./normalize');
const config = require('./config');
const db = require('./db');
const cache = require('./cache');
const trending = require('./trending');

// ---------------------------------------------------------------------------
// The READ path. A keystroke takes exactly this route:
//   1. normalise the prefix
//   2. ask the owning Redis node (cache HIT  -> ~1ms, done)
//   3. on MISS, compute from SQLite, then back-fill the cache for next time
// A dead cache node simply behaves like a miss (handled in cache.js).
// ---------------------------------------------------------------------------

// BASIC ranking: top-10 prefix matches sorted by all-time count.
function rankBasic(prefix) {
  return db
    .getSuggestionsByCount(prefix, config.MAX_SUGGESTIONS)
    .map((r) => ({ query: r.query, count: r.count }));
}

// TRENDING ranking: candidate pool + normalise-then-blend (see trending.js).
function rankTrending(prefix) {
  return trending.rankTrending(prefix);
}

async function suggest(rawPrefix, mode = 'trending') {
  const prefix = normalize(rawPrefix);
  // Default is trending; basic is opt-in. Both are served by this one endpoint.
  const m = mode === 'basic' ? 'basic' : 'trending';

  // Graceful on empty / missing input.
  if (!prefix) {
    return { query: '', mode: m, cache: 'skip', count: 0, suggestions: [] };
  }

  const node = cache.ownerInfo(prefix); // which Redis node owns this prefix (ring lookup)

  const cached = await cache.get(m, prefix);
  if (cached) {
    return { query: prefix, mode: m, cache: 'hit', node, count: cached.length, suggestions: cached };
  }

  const suggestions = m === 'trending' ? rankTrending(prefix) : rankBasic(prefix);
  await cache.set(m, prefix, suggestions);
  return { query: prefix, mode: m, cache: 'miss', node, count: suggestions.length, suggestions };
}

module.exports = { suggest, rankBasic, rankTrending };
