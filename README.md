# Search Typeahead

A distributed, low-latency **search typeahead** system — the dropdown of popular past
searches that grows as you type. Built for the HLD case study.

**Stack:** Node · Express · SQLite (`better-sqlite3`) · 3× Redis (app-layer **consistent hashing**) · vanilla JS UI.

> The system is **read-heavy** (one read per keystroke) and **loss-tolerant** (nobody
> memorises exact search counts). Every design choice flows from those two facts:
> absorb reads in a cache, shard it with consistent hashing so scaling doesn't stampede,
> keep the DB as a write-tuned source of truth, rank by all-time count blended with a
> self-decaying recency signal, and reduce write pressure by batching (not sampling).

---

## 1. Quick start

**Prerequisites:** Node ≥ 18 and Docker (for the 3 Redis nodes).

```bash
cd typeahead
npm install              # installs express, better-sqlite3, ioredis
npm run redis:up         # starts 3 Redis nodes via Docker (ports 6379/6380/6381)
npm run load-data        # downloads the dataset & loads ~424k rows into SQLite (~2s)
npm start                # server on http://localhost:3000
```

Open **http://localhost:3000** and start typing (`how`, `new y`, `java`). Use ↑/↓/Enter,
and toggle **Basic ↔ Trending**. (Suggestions appear once you've typed **3+ characters**.)

**Reproduce the evidence:**
```bash
npm run ring-demo        # consistent-hashing balance + remap %
npm run trending-demo    # recency ranking flip + decay
npm run batch-demo       # write-reduction measurement
npm run perf-bench       # p50/p95/p99 latency + cache hit rate (server must be running)
```

To stop: `Ctrl-C` (flushes the batch buffer first — zero loss), then `npm run redis:down`.

---

## 2. Architecture

```
                                              app-layer hash ring (150 vnodes/node)
                                              ┌───────────────────────────────────┐
  Browser UI            Express (Node)        │   ┌─────────┐                      │
  ───────────  /suggest ───────────────▶ cache-first ──────▶│ Redis-1 │ :6379      │
  debounce      (read)        │         │   ├─────────┤                      │
  keyboard nav                │  HIT ~0.6ms   │   │ Redis-2 │ :6380   (owns a prefix)
  stale-guard   /search ──┐   │               │   ├─────────┤                      │
  trending      (write)   │   │ MISS          │   │ Redis-3 │ :6381                │
                          │   │               └───┴────┬────┴──────────────────────┘
        same-origin       │   │                        │ miss → read DB, back-fill cache
        (no CORS)         ▼   ▼                         ▼
                  in-memory BATCH buffer   ─ flush (1 txn) ─▶  SQLite  (source of truth)
                  Map<query,delta>            on size/timer      ~424k rows
                  coalesces repeats           then invalidate    query → count, trend_score
```

- **Reads** go cache-first through the ring to the owning Redis node; a miss falls back
  to SQLite and back-fills the cache.
- **Writes** are buffered in memory, coalesced, flushed to SQLite in one transaction,
  and the affected prefixes are invalidated **after** the commit.
- A dead Redis node is treated as a cache miss — the system degrades to the DB, never breaks.

---

## 3. Data model (SQLite — source of truth)

| column | meaning |
|---|---|
| `query` (PK) | normalised text (lowercase+trim); the PK index also serves prefix range scans |
| `count` | all-time popularity (scaled) |
| `trend_score` | lazily-decayed recency score |
| `last_updated` | epoch ms of last touch (for decay + the recency candidate pool) |

The Redis cache stores `suggest:<mode>:<prefix> → JSON top-10`. This is the
**augmented-trie idea collapsed into a key-value map**: a trie node is identified by the
prefix that reaches it, and the useful thing at that node is its pre-computed top-k —
so `prefix → top-10` is all we need, and any KV store can shard it by key.

---

## 4. Dataset ("existing data")

- **Source:** [Peter Norvig's n-gram frequency lists](https://norvig.com/ngrams/)
  (`count_1w.txt`, `count_2w.txt`) — derived from Google's Web Trillion Word Corpus.
- **Loader** (`npm run load-data`): all ~333k unigrams + the **top 100k bigrams by count**,
  combined and de-duplicated → **424,183 rows** (well above the 100k minimum). Bigrams give
  multi-word completion (`new y…` → `new york`).
- **Normalisation:** lowercase + trim on ingest, using the *same* util the read/write paths
  use, so a written query is always findable by a prefix read.
- **Count scaling:** `max(1, floor(raw / 1000))` — raw web counts are in the billions;
  scaling preserves ordering while making a live `+1` search visible during the demo.
- **Idempotent:** insert-or-replace on the `query` primary key — re-running never duplicates.
- **Offline fallback:** if the files can't be fetched, it generates 150k synthetic
  power-law rows so the build never breaks.

> **Honest caveat:** these are web word/phrase frequencies, not literally logged search
> queries. The brief permits exactly this ("keywords, product names, page titles, or
> similar text entries" with a count). The architecture is identical whether the counts
> come from web frequency or from real search logs.

---

## 5. API

| Method & path | Purpose | Notes |
|---|---|---|
| `GET /suggest?q=<prefix>&mode=basic\|trending` | Top-10 suggestions | default `trending`; graceful on empty/missing/mixed-case/no-match |
| `POST /search` `{ "query": "..." }` | Record a search | returns `{ "message": "Searched", ... }`; increment is **batched** |
| `GET /trending?limit=N` | Global "hot now" feed | ranked by decayed recency |
| `GET /cache/debug?prefix=...` | Which Redis node owns a prefix + hit/miss | |
| `GET /cache/stats` | Hit rate, per-node split, ring distribution | |
| `GET /batch/stats` | Write-reduction effectiveness + pending buffer | |
| `GET /stats` | Everything: DB rows, Redis health, cache + batch stats | |

Example:
```bash
curl 'http://localhost:3000/suggest?q=new%20y&mode=basic'
# {"query":"new y","mode":"basic","cache":"miss","node":{"id":1,"port":6380},
#  "count":3,"suggestions":[{"query":"new york","count":6000}, ...]}
```

---

## 6. How each graded feature works

### Caching + graceful degradation (60-mark core)
Cache-first reads (`src/cache.js`, `src/suggest.js`). Freshness = **TTL (300s) + explicit
invalidation** — TTL is the safety net (nothing stays wrong forever), invalidation is the
precision tool (delete exactly the affected prefixes on a write). Any Redis error is a
cache miss → the read falls through to SQLite and still returns `200`.

### Consistent hashing (`src/ring.js`)
Three **independent** Redis nodes (not Redis Cluster — Cluster uses fixed CRC16 slots,
which isn't consistent hashing). Nodes and keys hash onto a 0…2³² ring; a key is owned by
the first node clockwise. Each physical node is scattered as **~150 virtual nodes** so the
arcs even out. Ownership hashes the **prefix** (so both ranking modes of a prefix live on
one node and clear together).

### Trending (`src/trending.js`, 20 marks)
One `trend_score` per query with **lazy exponential decay**: `score = score·0.5^(Δt/half_life) + 1`,
applied on touch — no cron. Candidate pool = **top-100 by count ∪ top-100 by recency** (so a
brand-new surge can surface). Both signals normalised to [0,1], then blended:
`final = α·normCount + (1−α)·normRecency` (α=0.5). Below a tiny threshold the decayed score
is treated as 0, so a one-day spike can't rank forever.

### Batch writes (`src/batch.js`, 20 marks)
Searches land in an in-memory `Map<query, delta>` that **coalesces repeats**. A flush fires
on **size (≥500 searches)** or a **2s timer**, writing the whole batch in **one transaction**.
**Snapshot-then-write** swaps the buffer for a fresh map first (mid-flush searches land in the
next batch — no loss/double-count). Invalidation happens **after** commit (invalidating at
enqueue would re-cache stale data). A clean shutdown flushes first (zero loss); only a hard
`kill -9` loses the un-flushed window (≤ 500 searches or < 2s of traffic).

---

## 7. Performance report (measured on this machine)

**Read latency** (`npm run perf-bench`, server-side over localhost):

| | p50 | p95 | p99 |
|---|---|---|---|
| **Cache HIT** (Redis) | 0.58 ms | 0.87 ms | 1.31 ms |
| **Cache MISS** (SQLite) | 2.49 ms | 5.19 ms | 18.34 ms |

Cache hits are **~4× faster at p50** and **~14× faster at p99** — the tail is the real UX.

**Cache hit rate:** **98.2%** under a skewed (Zipf) workload of 5,000 reads (one miss per
distinct prefix, then hits) — real query traffic is power-law, so the hot set stays cached.

**Consistent hashing** (`npm run ring-demo`, 100k keys):

| | result |
|---|---|
| Distribution across 3 nodes | 32.4% / 35.1% / 32.5% (≈ even) |
| Keys remapped when adding a 4th node | **24.6%** (ideal ¼) |
| Keys remapped with naive `hash % N` | **75.2%** (near-total wipe) |

**Batch writes** (`npm run batch-demo`, 5,000 searches / 50 distinct queries):

| | naive | batched |
|---|---|---|
| Row upserts | 5,000 | **500** (10× fewer) |
| DB transactions | 5,000 | **10** (500× fewer) |

> *Caveat:* localhost removes the network round-trip on purpose — these measure the
> server-side cost (cache lookup vs DB query + Express), which is the part we designed.
> Real end-user latency adds geo-distance, which is out of scope.

---

## 8. Trade-off ledger

| Decision | Chosen | Over | Because / cost accepted |
|---|---|---|---|
| Consistency | Eventual | Strong | counts are loss-tolerant; buys speed + cheap writes |
| Suggestion model | KV cache `prefix→top-10` | Augmented trie | O(1) lookup, any KV store, shards by key; no custom DB |
| Source of truth | SQLite | Prod LSM store | zero-setup, real transactions; swap for Cassandra at scale |
| Hot reads | Cache-first Redis | DB reads | sub-ms reads; cost: staleness within TTL |
| Freshness | TTL + invalidation | Either alone | precise + bounded-wrong; small double mechanism |
| Cache failure | Degrade to DB | Hard dependency | slower not broken; cache is optional |
| Sharding | Consistent hash + vnodes | `hash % N` | ~¼ remap vs ~all; cost: ring complexity |
| Cache infra | 3 nodes + app ring | Redis Cluster | Cluster = fixed slots, not consistent hashing |
| Trending | Lazy exp. decay | Window buckets | no cron, self-cooling; one score + timestamp |
| Blending | Normalise→blend (α) | Additive weight | equal voice for unequal scales |
| Candidate pool | top-count ∪ top-recent | top-count only | lets a new surge surface |
| Write pressure | Batching | Sampling | delays, never loses; sampling drops data |
| Flush ordering | Invalidate after commit | At enqueue | prevents re-caching stale DB reads |
| Durability | Flush on clean exit | Best-effort | graceful = 0 loss; hard crash = 1 batch window |

---

## 9. Project layout

```
typeahead/
├── docker-compose.yml      # 3 independent Redis nodes
├── src/
│   ├── config.js           # every tunable knob
│   ├── normalize.js        # lowercase+trim (shared)
│   ├── db.js               # SQLite schema, prepared statements, batch flush
│   ├── ring.js             # consistent-hash ring (vnodes)
│   ├── cache.js            # ring-aware Redis layer + graceful degradation
│   ├── suggest.js          # read path (cache-first → DB → back-fill)
│   ├── trending.js         # decay + candidate pool + normalise-then-blend
│   ├── batch.js            # in-memory buffer, snapshot-then-write, flush
│   ├── search.js           # write path (enqueue)
│   └── server.js           # Express wiring + graceful shutdown
├── scripts/
│   ├── load-data.js        # dataset download + ingest
│   ├── ring-demo.js        # consistent-hashing evidence
│   ├── trending-demo.js    # ranking flip + decay evidence
│   ├── batch-demo.js       # write-reduction evidence
│   └── perf-bench.js       # latency + hit-rate evidence
├── public/                 # index.html, style.css, app.js (the UI)
└── docs/                   # screenshots
```

---

## 10. Screenshots

| Live cache status & dummy search | Trending ranking |
|---|---|
| ![search](docs/ui-search.png) | ![trending](docs/ui-trending.png) |

The status pill (`⚡ cache HIT · node :6380 · 0.6 ms`) makes the caching and consistent
hashing visible in real time. In Trending mode a low-count query that's spiking now can sit
above an evergreen giant.

> **Read-path UI optimisations (fewer backend calls):** the client (1) **debounces** ~180ms,
> (2) only queries once the prefix is **≥ 3 characters**, and (3) guards against **stale
> responses** so a slow older reply can never overwrite a newer one. The server still handles
> short prefixes gracefully if hit directly — the gate is purely a client optimisation.

---

## 11. One-line viva defence

> *"Read-heavy and loss-tolerant. So: absorb reads in a cache modelled as prefix→top-10,
> shard it with consistent hashing so scaling doesn't stampede, keep the DB as a write-tuned
> source of truth, rank by all-time count blended with a self-decaying recency signal, and
> reduce write pressure by batching instead of sampling so I delay counts without losing them.
> Every other detail defends one of those sentences."*
