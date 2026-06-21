'use strict';
const Redis = require('ioredis');
const config = require('./config');
const { HashRing } = require('./ring');

// ---------------------------------------------------------------------------
// The cache layer: three independent Redis nodes behind the app-layer hash ring.
//
// Key design points (all defended in the notebook):
//   * The cache stores  prefix -> top-10 suggestions  (the "augmented trie" idea
//     collapsed into a plain key-value map). Key = suggest:<mode>:<prefix>.
//   * NODE OWNERSHIP hashes the PREFIX only, so both ranking modes of one prefix
//     live on the same node and a single invalidation clears them together.
//   * GRACEFUL DEGRADATION: any Redis error (node down, timeout) is treated as a
//     cache miss / no-op. The system gets slower, never broken.
//   * Freshness = TTL (safety net) + explicit invalidation (precision).
// ---------------------------------------------------------------------------

const clients = new Map(); // id -> { client, host, port }
const nodeIds = [];

config.REDIS_NODES.forEach((n, i) => {
  const id = String(i);
  nodeIds.push(id);
  const client = new Redis({
    host: n.host,
    port: n.port,
    connectTimeout: 1000,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false, // when a node is down, commands reject fast -> we fall through to DB
    retryStrategy: (times) => Math.min(times * 200, 2000),
  });
  client.on('error', () => {}); // swallow: we degrade gracefully, never crash on a cache error
  clients.set(id, { client, host: n.host, port: n.port });
});

const ring = new HashRing(nodeIds, config.VNODES_PER_NODE);

const stats = {};
for (const id of nodeIds) stats[id] = { hits: 0, misses: 0 };

const keyFor = (mode, prefix) => `suggest:${mode}:${prefix}`;
const ownerId = (prefix) => ring.getNode(prefix);

function ownerInfo(prefix) {
  const id = ownerId(prefix);
  const c = clients.get(id);
  return { id, host: c.host, port: c.port };
}

async function get(mode, prefix) {
  const id = ownerId(prefix);
  const { client } = clients.get(id);
  try {
    const raw = await client.get(keyFor(mode, prefix));
    if (raw == null) {
      stats[id].misses++;
      return null;
    }
    stats[id].hits++;
    return JSON.parse(raw);
  } catch (e) {
    stats[id].misses++; // node down/timeout => behave like a miss; DB will serve
    return null;
  }
}

async function set(mode, prefix, suggestions) {
  const { client } = clients.get(ownerId(prefix));
  try {
    await client.set(
      keyFor(mode, prefix),
      JSON.stringify(suggestions),
      'EX',
      config.CACHE_TTL_SECONDS
    );
  } catch (e) {
    /* best-effort cache fill; ignore on failure */
  }
}

// Delete the cache entries for the given prefixes (both modes), grouped by node.
async function invalidate(prefixes, modes = ['basic', 'trending']) {
  const byNode = new Map();
  for (const p of prefixes) {
    const id = ownerId(p);
    if (!byNode.has(id)) byNode.set(id, []);
    for (const m of modes) byNode.get(id).push(keyFor(m, p));
  }
  await Promise.all(
    [...byNode.entries()].map(async ([id, keys]) => {
      try {
        if (keys.length) await clients.get(id).client.del(keys);
      } catch (e) {
        /* ignore: TTL is the backstop */
      }
    })
  );
}

// /cache/debug: which node owns a prefix, and is it currently a hit or a miss?
async function debug(prefix, modes = ['basic', 'trending']) {
  const id = ownerId(prefix);
  const { client, host, port } = clients.get(id);
  const out = { prefix, owner: { id: Number(id), host, port }, state: {} };
  for (const m of modes) {
    try {
      out.state[m] = (await client.exists(keyFor(m, prefix))) ? 'hit' : 'miss';
    } catch (e) {
      out.state[m] = 'node-down';
    }
  }
  return out;
}

function getStats() {
  let hits = 0;
  let misses = 0;
  const perNode = {};
  const ringDist = ring.vnodeCounts();
  for (const id of nodeIds) {
    const s = stats[id];
    hits += s.hits;
    misses += s.misses;
    const c = clients.get(id);
    perNode[id] = {
      host: c.host,
      port: c.port,
      status: c.client.status,
      hits: s.hits,
      misses: s.misses,
      vnodes: ringDist[id] || 0,
    };
  }
  const total = hits + misses;
  return {
    hitRate: total ? Number((hits / total).toFixed(4)) : 0,
    hits,
    misses,
    total,
    vnodesPerNode: config.VNODES_PER_NODE,
    perNode,
  };
}

async function ping() {
  const res = {};
  await Promise.all(
    nodeIds.map(async (id) => {
      try {
        await clients.get(id).client.ping();
        res[id] = 'up';
      } catch (e) {
        res[id] = 'down';
      }
    })
  );
  return res;
}

async function quit() {
  await Promise.all(nodeIds.map((id) => clients.get(id).client.quit().catch(() => {})));
}

module.exports = { ring, get, set, invalidate, debug, ownerInfo, getStats, ping, quit, keyFor };
