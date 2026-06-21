'use strict';
const path = require('path');
const fs = require('fs');

// Use an ISOLATED demo database so the measurement is clean and repeatable and
// never touches the real dataset. Must be set BEFORE requiring db/batch.
process.env.DB_PATH = path.join(__dirname, '..', 'data', 'batch-demo.db');
for (const ext of ['', '-shm', '-wal']) {
  try { fs.unlinkSync(process.env.DB_PATH + ext); } catch (e) { /* fresh */ }
}

const config = require('../src/config');
const batch = require('../src/batch');

// ---------------------------------------------------------------------------
// Proves batching cuts WRITES, not just delays them. We fire many searches over
// a small set of distinct queries (a realistic skew) and count three things:
//   searches enqueued   vs   distinct row upserts   vs   transactions committed.
// ---------------------------------------------------------------------------

const TOTAL = 5000;
const DISTINCT = 50;
const queries = Array.from({ length: DISTINCT }, (_, i) => `demo query ${i}`);

// Deterministic skew (no Math.random): bias toward low indices => repeats coalesce.
function pick(i) {
  const r = (i * 2654435761) >>> 0;
  const skewed = Math.floor((r / 4294967296) ** 2 * DISTINCT); // square => front-loaded
  return queries[Math.min(DISTINCT - 1, skewed)];
}

(async () => {
  console.log('BATCH WRITE DEMO\n================\n');
  console.log(`Firing ${TOTAL.toLocaleString()} searches over ${DISTINCT} distinct queries`);
  console.log(`BATCH_SIZE=${config.BATCH_SIZE}, FLUSH_INTERVAL=${config.FLUSH_INTERVAL_MS}ms\n`);

  for (let i = 0; i < TOTAL; i++) {
    batch.enqueue(pick(i));
    // yield to the event loop occasionally so async flushes settle mid-run
    if (i % 1000 === 999) await new Promise((r) => setImmediate(r));
  }
  await batch.flush('final'); // flush the remainder

  const s = batch.getStats();
  console.log('Results:');
  console.log(`  searches enqueued    : ${s.enqueued.toLocaleString()}`);
  console.log(`  row upserts written  : ${s.rowsUpserted.toLocaleString()}`);
  console.log(`  transactions (flushes): ${s.flushes.toLocaleString()}`);
  console.log(`  prefixes invalidated : ${s.prefixesInvalidated.toLocaleString()}\n`);
  console.log(`  → ${s.writeReduction}x fewer writes  (${s.enqueued} searches → ${s.rowsUpserted} upserts)`);
  console.log(`  → ${s.txnReduction}x fewer transactions  (${s.enqueued} searches → ${s.flushes} txns)\n`);

  console.log('Naive path would be ' + TOTAL.toLocaleString() + ' upserts across ' + TOTAL.toLocaleString() + ' transactions.');
  console.log('Batching keeps every count (coalesced, never dropped) and only delays when it lands.');

  batch.stop();
  process.exit(0);
})();
