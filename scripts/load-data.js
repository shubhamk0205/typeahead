'use strict';
const fs = require('fs');
const path = require('path');
const { normalize } = require('../src/normalize');
const config = require('../src/config');
const dbApi = require('../src/db');

// ---------------------------------------------------------------------------
// Data loader (Phase 0 / Milestone 1).
//
// Source: Peter Norvig's n-gram frequency lists (Google Web Trillion Word Corpus)
//   - count_1w.txt : ~333k single words
//   - count_2w.txt : ~286k two-word phrases  (we keep the top 100k by count)
// Combined + de-duplicated -> ~428k rows of `query -> count`, well above the
// brief's 100k minimum, following a real power-law popularity distribution.
//
// On ingest we:
//   * normalise (lowercase + trim) with the SAME util the read/write paths use,
//   * scale counts by floor(raw / 1000) so a live +1 search is visible in rankings,
//   * insert-or-replace so re-running is idempotent (never duplicates rows),
//   * fall back to 150k synthetic power-law rows if the files can't be fetched.
// ---------------------------------------------------------------------------

const RAW_DIR = path.join(__dirname, '..', 'data', 'raw');
const FILES = {
  unigrams: {
    file: path.join(RAW_DIR, 'count_1w.txt'),
    url: 'https://norvig.com/ngrams/count_1w.txt',
  },
  bigrams: {
    file: path.join(RAW_DIR, 'count_2w.txt'),
    url: 'https://norvig.com/ngrams/count_2w.txt',
  },
};

function scale(raw) {
  return Math.max(1, Math.floor(raw / config.COUNT_SCALE));
}

async function ensureFile(spec) {
  if (fs.existsSync(spec.file) && fs.statSync(spec.file).size > 0) {
    return true;
  }
  process.stdout.write(`  downloading ${path.basename(spec.file)} ... `);
  const res = await fetch(spec.url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${spec.url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(RAW_DIR, { recursive: true });
  fs.writeFileSync(spec.file, buf);
  console.log(`${(buf.length / 1e6).toFixed(1)} MB`);
  return true;
}

// Parse "text<TAB>count" lines. Bigrams keep the space in the query.
function parseLines(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const query = normalize(line.slice(0, tab));
    const raw = Number(line.slice(tab + 1).trim());
    if (!query || !Number.isFinite(raw) || raw <= 0) continue;
    out.push({ query, raw });
  }
  return out;
}

function syntheticRows(n = 150000) {
  // Zipf-like fallback over a small syllable vocabulary so prefixes are varied.
  const syll = ['ar', 'be', 'ca', 'do', 'en', 'fi', 'go', 'ha', 'in', 'jo',
    'ke', 'la', 'mo', 'na', 'op', 'pi', 'qu', 're', 'so', 'ti', 'un', 've', 'wo', 'xy', 'yo', 'ze'];
  const map = new Map();
  let i = 0;
  while (map.size < n) {
    i++;
    const len = 2 + (i % 3);
    let w = '';
    let k = i;
    for (let j = 0; j < len; j++) {
      w += syll[k % syll.length];
      k = Math.floor(k / syll.length) + 1;
    }
    const raw = Math.floor(1e9 / i); // power-law: rank-1 is huge, tail is tiny
    map.set(w, Math.max(map.get(w) || 0, scale(raw)));
  }
  return [...map].map(([query, count]) => ({ query, count }));
}

async function main() {
  const t0 = Date.now();
  console.log('Search Typeahead — data loader\n');

  // Combine both sources into one map, keeping the larger count on collision
  // (this is the de-dup step; lowercasing can collide e.g. "The" -> "the").
  const merged = new Map();
  const add = (query, count) => {
    const prev = merged.get(query);
    if (prev === undefined || count > prev) merged.set(query, count);
  };

  let usedSynthetic = false;
  try {
    await ensureFile(FILES.unigrams);
    await ensureFile(FILES.bigrams);

    console.log('  parsing unigrams ...');
    const uni = parseLines(fs.readFileSync(FILES.unigrams.file, 'utf8'));
    for (const { query, raw } of uni) add(query, scale(raw));
    console.log(`    ${uni.length.toLocaleString()} unigrams parsed`);

    console.log('  parsing bigrams (keeping top 100k by count) ...');
    const bi = parseLines(fs.readFileSync(FILES.bigrams.file, 'utf8'));
    bi.sort((a, b) => b.raw - a.raw);
    const topBi = bi.slice(0, config.TOP_BIGRAMS);
    for (const { query, raw } of topBi) add(query, scale(raw));
    console.log(`    ${topBi.length.toLocaleString()} bigrams kept (of ${bi.length.toLocaleString()})`);
  } catch (err) {
    console.warn(`\n  ! could not load Norvig files (${err.message})`);
    console.warn('  ! falling back to 150k synthetic power-law rows\n');
    merged.clear();
    usedSynthetic = true;
    for (const { query, count } of syntheticRows(150000)) add(query, count);
  }

  const rows = [...merged].map(([query, count]) => ({ query, count }));
  console.log(`\n  loading ${rows.length.toLocaleString()} de-duplicated rows into SQLite ...`);
  dbApi.loadMany(rows);

  const total = dbApi.rowCount();
  console.log(`\n✓ done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(`  source : ${usedSynthetic ? 'synthetic fallback' : 'Norvig n-grams (real)'}`);
  console.log(`  rows   : ${total.toLocaleString()} (brief minimum: 100,000)`);
  console.log(`  db     : ${config.DB_PATH}`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('load-data failed:', err);
    process.exit(1);
  });
