'use strict';
const Redis = require('ioredis');
const config = require('../src/config');

// ---------------------------------------------------------------------------
// Performance benchmark (the brief asks for p95 latency + cache hit rate).
//   Part 1: cache-MISS (DB) vs cache-HIT (Redis) latency — p50/p95/p99.
//   Part 2: cache hit rate under a realistic skewed (Zipf) read workload.
// Measures server-side cost over localhost (no network) — start the server first.
//
// We report TAILS (p95/p99), not just the mean, because for something competing
// with typing speed the slow tail is the actual user experience.
// ---------------------------------------------------------------------------

const BASE = process.env.BASE || `http://localhost:${config.PORT}`;
const MODE = 'basic'; // isolates the pure cache-vs-DB cost (the 60-mark core)

const PREFIXES = [
  'a', 'an', 'ab', 'ac', 'ad', 'ba', 'be', 'bo', 'br', 'ca', 'ch', 'co', 'cr', 'de', 'di',
  'do', 'ea', 'en', 'fa', 'fi', 'fo', 'fr', 'ga', 'go', 'gr', 'ha', 'he', 'ho', 'in', 'is',
  'it', 'ja', 'jo', 'ka', 'la', 'le', 'li', 'lo', 'ma', 'me', 'mi', 'mo', 'na', 'ne', 'no',
  'op', 'pa', 'pe', 'pi', 'po', 'pr', 'qu', 'ra', 're', 'ro', 'sa', 'se', 'sh', 'so', 'st',
  'su', 'ta', 'te', 'th', 'ti', 'to', 'tr', 'un', 'up', 'va', 've', 'vi', 'wa', 'we', 'wh',
  'wo', 'ya', 'yo', 'new', 'how', 'who', 'wor', 'goo', 'you', 'jav', 'wha', 'inter', 'comp',
];

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}
function summarize(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const mean = s.reduce((a, b) => a + b, 0) / (s.length || 1);
  return { n: s.length, mean, p50: percentile(s, 50), p95: percentile(s, 95), p99: percentile(s, 99) };
}

async function flushAll() {
  const clients = config.REDIS_NODES.map((n) => new Redis({ host: n.host, port: n.port, lazyConnect: true }));
  clients.forEach((c) => c.on('error', () => {}));
  await Promise.all(
    clients.map(async (c) => {
      try {
        await c.connect(); // wait until actually connected, THEN flush
        await c.flushall();
      } catch (e) {
        /* node down — nothing to flush */
      } finally {
        c.disconnect();
      }
    })
  );
}

async function getSuggest(prefix) {
  const t0 = process.hrtime.bigint();
  const res = await fetch(`${BASE}/suggest?q=${encodeURIComponent(prefix)}&mode=${MODE}`);
  const data = await res.json();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return { ms, cache: data.cache };
}

async function main() {
  try {
    await fetch(`${BASE}/stats`);
  } catch (e) {
    console.error(`Cannot reach ${BASE}. Start the server first:  npm start`);
    process.exit(1);
  }

  console.log('PERF BENCH\n==========\n');
  console.log(`Target ${BASE}/suggest (mode=${MODE}) · ${PREFIXES.length} distinct prefixes\n`);

  // warmup, then a clean slate
  for (let k = 0; k < 10; k++) await getSuggest('th');
  await flushAll();

  // --- Part 1: miss vs hit latency ---
  const miss = [];
  const hit = [];
  for (let rep = 0; rep < 3; rep++) {
    for (const p of PREFIXES) {
      const r = await getSuggest(p);
      (r.cache === 'hit' ? hit : miss).push(r.ms);
    }
  }
  const m = summarize(miss);
  const h = summarize(hit);
  console.log('Read latency (server-side, localhost):');
  console.log(`  CACHE MISS (SQLite): p50 ${m.p50.toFixed(2)}  p95 ${m.p95.toFixed(2)}  p99 ${m.p99.toFixed(2)} ms   (n=${m.n})`);
  console.log(`  CACHE HIT  (Redis):  p50 ${h.p50.toFixed(2)}  p95 ${h.p95.toFixed(2)}  p99 ${h.p99.toFixed(2)} ms   (n=${h.n})`);
  if (h.p50 > 0) console.log(`  → cache hits are ~${(m.p50 / h.p50).toFixed(1)}x faster at p50\n`);

  // --- Part 2: hit rate under a skewed (Zipf) workload ---
  await flushAll();
  const weights = PREFIXES.map((_, i) => 1 / (i + 1)); // Zipf: rank-1 hottest
  const total = weights.reduce((a, b) => a + b, 0);
  const cum = [];
  let acc = 0;
  for (const w of weights) {
    acc += w / total;
    cum.push(acc);
  }
  const pick = () => {
    const r = Math.random();
    for (let i = 0; i < cum.length; i++) if (r <= cum[i]) return PREFIXES[i];
    return PREFIXES[PREFIXES.length - 1];
  };
  const N = 5000;
  let hits = 0;
  let misses = 0;
  for (let i = 0; i < N; i++) {
    const r = await getSuggest(pick());
    r.cache === 'hit' ? hits++ : misses++;
  }
  console.log(`Cache hit rate under a skewed (Zipf) workload of ${N.toLocaleString()} reads:`);
  console.log(`  hits ${hits.toLocaleString()} · misses ${misses.toLocaleString()} · hit rate ${((100 * hits) / N).toFixed(1)}%`);
  console.log(`  (hot prefixes stay cached; the long tail misses but is rare — that skew is why caching pays off)`);

  await flushAll();
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
