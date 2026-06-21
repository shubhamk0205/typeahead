'use strict';
const { HashRing, hash32 } = require('../src/ring');
const config = require('../src/config');

// ---------------------------------------------------------------------------
// Proof that consistent hashing works (brief asks for logs of this behaviour):
//   1. With 3 nodes, load sits near 33% each (vnodes => even arcs).
//   2. Adding a 4th node remaps only ~1/4 of keys (the affected arcs).
//   3. For contrast, naive hash(key) % N remaps almost EVERYTHING when N changes.
// ---------------------------------------------------------------------------

const VN = config.VNODES_PER_NODE;
const N_KEYS = 100000;

// Deterministic pseudo-random prefix-like keys (no Math.random, so it's repeatable).
function makeKeys(n) {
  const alpha = 'abcdefghijklmnopqrstuvwxyz';
  const keys = [];
  for (let i = 1; i <= n; i++) {
    let x = (i * 2654435761) >>> 0;
    const len = 2 + (i % 6);
    let k = '';
    for (let j = 0; j < len; j++) {
      k += alpha[x % 26];
      x = ((x * 1103515245 + 12345) >>> 0) + j;
    }
    keys.push(k);
  }
  return keys;
}

const keys = makeKeys(N_KEYS);
console.log(`Consistent-hashing demo — ${N_KEYS.toLocaleString()} keys, ${VN} vnodes/node\n`);

// --- 1. distribution across 3 nodes ---
const ring3 = new HashRing(['node-0', 'node-1', 'node-2'], VN);
console.log('Distribution across 3 nodes:');
for (const [id, c] of Object.entries(ring3.distribution(keys))) {
  console.log(`  ${id}: ${c.toLocaleString().padStart(7)} keys  (${((100 * c) / N_KEYS).toFixed(2)}%)`);
}

// remember where each key lived with 3 nodes
const owner3 = new Map(keys.map((k) => [k, ring3.getNode(k)]));

// --- 2. add a 4th node, count how many keys moved ---
const ring4 = new HashRing(['node-0', 'node-1', 'node-2'], VN);
ring4.addNode('node-3');
let moved = 0;
for (const k of keys) if (ring4.getNode(k) !== owner3.get(k)) moved++;
console.log(`\nAdd a 4th node:`);
console.log(`  remapped : ${moved.toLocaleString()} keys (${((100 * moved) / N_KEYS).toFixed(2)}%)  — ideal ~25%`);

// --- 3. contrast with modulo hashing ---
let modMoved = 0;
for (const k of keys) if (hash32(k) % 4 !== hash32(k) % 3) modMoved++;
console.log(`\nNaive hash(key) % N, going 3 -> 4 nodes:`);
console.log(`  remapped : ${modMoved.toLocaleString()} keys (${((100 * modMoved) / N_KEYS).toFixed(2)}%)  — a near-total cache wipe`);

console.log('\nConclusion: consistent hashing moves ~1/N of keys; modulo moves ~all of them.');
