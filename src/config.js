'use strict';
const path = require('path');

// Single source of truth for every tunable knob in the system.
// Each value maps to a decision defended in the design notebook.
module.exports = {
  PORT: Number(process.env.PORT) || 3000,

  // SQLite — durable source of truth (full ~428k-row dataset).
  DB_PATH: process.env.DB_PATH || path.join(__dirname, '..', 'data', 'typeahead.db'),

  // Three independent Redis nodes (consistent hashing done in the app layer).
  REDIS_NODES: [
    { host: '127.0.0.1', port: 6379 },
    { host: '127.0.0.1', port: 6380 },
    { host: '127.0.0.1', port: 6381 },
  ],

  // Caching
  CACHE_TTL_SECONDS: 300, // safety-net expiry; invalidation is the precise mechanism

  // Consistent-hash ring
  VNODES_PER_NODE: 150, // ~150 virtual nodes per physical node => even load

  // Suggestions / ranking
  MAX_SUGGESTIONS: 10, // brief: at most 10
  CANDIDATE_POOL: 100, // trending: top-100 by count UNION top-100 by recency
  TREND_HALF_LIFE_MS: 60 * 60 * 1000, // 1 hour — how fast a spike cools
  TREND_ALPHA: 0.5, // score = a*normCount + (1-a)*normRecency
  TREND_EPSILON: 0.01, // decayed recency below this is treated as 0 (a spike can't rank forever)

  // Batch writes
  BATCH_SIZE: 500, // flush when buffer reaches this many distinct queries
  FLUSH_INTERVAL_MS: 2000, // ...or every 2s, whichever comes first

  // Data loading
  COUNT_SCALE: 1000, // scale raw web counts by floor(raw/1000) so a live +1 is visible
  TOP_BIGRAMS: 100000, // top-N two-word phrases to combine with the unigrams
};
