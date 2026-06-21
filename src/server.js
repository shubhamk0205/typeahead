'use strict';
const path = require('path');
const express = require('express');
const config = require('./config');
const { normalize } = require('./normalize');
const db = require('./db');
const cache = require('./cache');
const { suggest } = require('./suggest');
const { recordSearch } = require('./search');
const trending = require('./trending');
const batch = require('./batch');

const app = express();
app.use(express.json());
// Same-origin: the UI is served by the same Express app, so there is no CORS.
app.use(express.static(path.join(__dirname, '..', 'public')));

// READ: GET /suggest?q=<prefix>&mode=basic|trending
app.get('/suggest', async (req, res) => {
  const q = req.query.q ?? '';
  const mode = req.query.mode === 'basic' ? 'basic' : 'trending'; // default: trending
  try {
    res.json(await suggest(q, mode));
  } catch (e) {
    res.status(500).json({ error: 'suggest_failed', message: e.message });
  }
});

// WRITE: POST /search  { "query": "..." }  -> dummy response + record the query
app.post('/search', async (req, res) => {
  const q = (req.body && req.body.query) ?? req.query.q ?? '';
  try {
    const r = await recordSearch(q);
    res.json({ message: 'Searched', query: r.query || normalize(q), recorded: !!r.recorded });
  } catch (e) {
    res.status(500).json({ error: 'search_failed', message: e.message });
  }
});

// TRENDING: GET /trending  -> global "what's hot now" feed, ranked by decayed
// recency (falls back to top-by-count before any searches have happened).
app.get('/trending', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 10, 50);
  res.json(trending.globalTrending(limit));
});

// DEBUG: GET /cache/debug?prefix=...  -> which node owns it + hit/miss
app.get('/cache/debug', async (req, res) => {
  const prefix = normalize(req.query.prefix ?? req.query.q ?? '');
  if (!prefix) return res.status(400).json({ error: 'missing prefix' });
  try {
    res.json(await cache.debug(prefix));
  } catch (e) {
    res.status(500).json({ error: 'debug_failed', message: e.message });
  }
});

// STATS: cache hit rate, per-node split, ring distribution
app.get('/cache/stats', (req, res) => res.json(cache.getStats()));

// BATCH: write-reduction effectiveness + pending buffer size
app.get('/batch/stats', (req, res) => res.json(batch.getStats()));

// Overall health/stats
app.get('/stats', async (req, res) => {
  res.json({
    dbRows: db.rowCount(),
    redis: await cache.ping(),
    cache: cache.getStats(),
    batch: batch.getStats(),
  });
});

const server = app.listen(config.PORT, () => {
  console.log(`Typeahead server -> http://localhost:${config.PORT}`);
  console.log(`  DB rows : ${db.rowCount().toLocaleString()}`);
  console.log(`  Redis   : ${config.REDIS_NODES.map((n) => n.port).join(', ')} (${config.VNODES_PER_NODE} vnodes/node)`);
});

// Graceful shutdown: FLUSH the batch buffer first, so a clean stop loses nothing.
// (Only a hard crash, kill -9, loses the un-flushed window.)
async function shutdown(sig) {
  console.log(`\n${sig} received — flushing batch buffer (${batch.getStats().pendingSearches} searches pending) + shutting down...`);
  try {
    await batch.flush('shutdown');
  } catch (e) {
    console.error('flush on shutdown failed:', e.message);
  }
  batch.stop();
  server.close();
  await cache.quit();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

module.exports = app;
