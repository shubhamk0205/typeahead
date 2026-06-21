'use strict';
const { normalize } = require('./normalize');
const batch = require('./batch');

// ---------------------------------------------------------------------------
// The WRITE path (Phase 4). The route is unchanged from Phase 1 — only the
// implementation behind it. Instead of writing to SQLite synchronously per
// search, we ENQUEUE the increment into the in-memory batch buffer (see
// batch.js). The buffer coalesces repeats and flushes in one transaction on
// size or timer, then invalidates the affected prefixes AFTER the commit.
// ---------------------------------------------------------------------------
async function recordSearch(rawQuery) {
  const query = normalize(rawQuery);
  if (!query) return { recorded: false, query: '' };
  batch.enqueue(query); // returns immediately; the user never waits on the DB
  return { recorded: true, query };
}

module.exports = { recordSearch };
