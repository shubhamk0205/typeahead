'use strict';
const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Consistent-hash ring (Ketama-style), implemented in the APP layer.
//
// Why not Redis Cluster? Cluster partitions keys into 16384 fixed slots via
// CRC16 — that's static slot assignment, not consistent hashing. The brief asks
// us to implement consistent hashing, so we hash nodes AND keys onto the same
// 0..2^32 circle and let a key be owned by the first node clockwise from it.
//
// Each physical node is scattered as ~150 VIRTUAL nodes so the arcs even out
// (3 raw points => lumpy load; 450 points => ~even). Adding/removing a node
// then only moves the keys in the affected arcs — about 1/N of keys, not all.
// ---------------------------------------------------------------------------

// Map any string to a point on the 32-bit ring (first 4 bytes of an MD5 digest).
function hash32(str) {
  return crypto.createHash('md5').update(String(str)).digest().readUInt32BE(0);
}

class HashRing {
  constructor(nodeIds = [], vnodes = 150) {
    this.vnodes = vnodes;
    this.ring = []; // sorted array of { h, id }
    this.nodes = new Set();
    for (const id of nodeIds) this.addNode(id);
  }

  addNode(id) {
    if (this.nodes.has(id)) return;
    this.nodes.add(id);
    for (let i = 0; i < this.vnodes; i++) {
      this.ring.push({ h: hash32(`${id}#${i}`), id });
    }
    this.ring.sort((a, b) => a.h - b.h);
  }

  removeNode(id) {
    if (!this.nodes.has(id)) return;
    this.nodes.delete(id);
    this.ring = this.ring.filter((e) => e.id !== id); // filter keeps sort order
  }

  // First vnode clockwise from hash(key); wrap to the start past the last point.
  getNode(key) {
    if (this.ring.length === 0) return null;
    const kh = hash32(key);
    if (kh > this.ring[this.ring.length - 1].h) return this.ring[0].id; // wrap-around
    let lo = 0;
    let hi = this.ring.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.ring[mid].h >= kh) {
        ans = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return this.ring[ans].id;
  }

  // {nodeId: keyCount} — used by the ring demo to show load balance.
  distribution(keys) {
    const counts = {};
    for (const id of this.nodes) counts[id] = 0;
    for (const k of keys) counts[this.getNode(k)]++;
    return counts;
  }

  // {nodeId: vnodeCount} — used by /cache/stats.
  vnodeCounts() {
    const c = {};
    for (const e of this.ring) c[e.id] = (c[e.id] || 0) + 1;
    return c;
  }
}

module.exports = { HashRing, hash32 };
