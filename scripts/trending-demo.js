'use strict';
const config = require('../src/config');
const db = require('../src/db');
const trending = require('../src/trending');

// ---------------------------------------------------------------------------
// Demonstrates the two things the brief asks us to prove about trending:
//   (A) the RANKING DIFFERENCE — a low-count query that's spiking now out-ranks
//       an evergreen high-count query under the SAME prefix in trending mode,
//       while basic mode still ranks by all-time count.
//   (B) the DECAY — that spike's score halves every half-life and eventually
//       melts below the threshold, so it cannot rank forever (no cron needed).
// Run with the server stopped (it talks to SQLite directly).
// ---------------------------------------------------------------------------

const PREFIX = 'ja';
const SPIKE = 'javadoc'; // low all-time count under "ja"
const SPIKE_HITS = 40;
const HL = config.TREND_HALF_LIFE_MS;

function table(rows) {
  return rows
    .map((r, i) => `   ${String(i + 1).padStart(2)}. ${r.query.padEnd(16)} count=${String(r.count).padStart(7)}  score=${r.score ?? ''}`)
    .join('\n');
}

console.log('TRENDING DEMO\n=============\n');

// --- baseline ---
console.log(`Baseline — prefix "${PREFIX}":`);
console.log(' BASIC (by count):');
console.log(table(db.getSuggestionsByCount(PREFIX, 5).map((r) => ({ ...r, score: '' }))));

// --- (A) create a spike on a low-count query ---
console.log(`\nNow simulating a spike: ${SPIKE_HITS} searches for "${SPIKE}" ...`);
const now = Date.now();
for (let i = 0; i < SPIKE_HITS; i++) db.recordHit(SPIKE, now, HL);

const spikeRow = db.getOne(SPIKE);
console.log(`  "${SPIKE}" now: count=${spikeRow.count}, trend_score=${spikeRow.trend_score.toFixed(2)}`);

console.log(`\nAfter the spike — prefix "${PREFIX}":`);
console.log(' BASIC (by count)  — evergreen "java" still wins:');
console.log(table(db.getSuggestionsByCount(PREFIX, 5).map((r) => ({ ...r, score: '' }))));
console.log('\n TRENDING (count ⊕ recency) — the spike jumps the line:');
console.log(table(trending.rankTrending(PREFIX, now)));

// --- (B) show the decay over time ---
console.log(`\nDecay of "${SPIKE}" recency over time (half-life = ${HL / 3600000} h):`);
console.log('   Δt(half-lives)   decayed recency   trending #1 for "ja"');
for (const k of [0, 1, 2, 3, 6, 9, 12]) {
  const future = now + k * HL;
  const rec = trending.decayedRecency(spikeRow, future);
  const top = trending.rankTrending(PREFIX, future)[0];
  console.log(
    `   ${String(k).padStart(2)}            ${rec.toFixed(4).padStart(12)}      ${top ? top.query : '-'}`
  );
}

console.log(`\nReading it: the spike's recency halves each half-life; once it falls below`);
console.log(`TREND_EPSILON=${config.TREND_EPSILON} it is treated as 0, so "java" reclaims #1.`);
console.log(`That is why a one-day spike cannot rank forever — and no cron job did it.`);

process.exit(0);
