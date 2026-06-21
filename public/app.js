'use strict';

const $q = document.getElementById('q');
const $go = document.getElementById('go');
const $drop = document.getElementById('dropdown');
const $status = document.getElementById('status');
const $result = document.getElementById('result');
const $trending = document.getElementById('trending');
const $stats = document.getElementById('stats');
const $modes = document.querySelectorAll('.mode');

const DEBOUNCE_MS = 180;
const MIN_PREFIX_LENGTH = 3; // don't query the backend until the prefix is this long
let mode = 'trending';
let debounceTimer = null;
let latestReq = 0; // monotonic id => stale-response guard
let suggestions = [];
let activeIndex = -1;

// ---- helpers ---------------------------------------------------------------
function escapeHtml(s) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
// bold the matched prefix
function highlight(text, prefix) {
  const safe = escapeHtml(text);
  if (prefix && safe.toLowerCase().startsWith(prefix.toLowerCase())) {
    return `<b>${safe.slice(0, prefix.length)}</b>${safe.slice(prefix.length)}`;
  }
  return safe;
}
function fmt(n) { return Number(n).toLocaleString(); }

// ---- dropdown rendering ----------------------------------------------------
function closeDropdown() {
  $drop.hidden = true;
  $drop.innerHTML = '';
  $q.setAttribute('aria-expanded', 'false');
  activeIndex = -1;
}
function showMessage(cls, text) {
  $drop.hidden = false;
  $drop.innerHTML = `<li class="${cls}">${text}</li>`;
  $q.setAttribute('aria-expanded', 'true');
}
function renderDropdown(items, prefix) {
  suggestions = items;
  activeIndex = -1;
  if (!items.length) { showMessage('empty', 'No matches'); return; }
  $drop.hidden = false;
  $q.setAttribute('aria-expanded', 'true');
  $drop.innerHTML = items
    .map(
      (s, i) =>
        `<li role="option" data-i="${i}"><span class="q">${highlight(s.query, prefix)}</span><span class="c">${fmt(s.count)}</span></li>`
    )
    .join('');
  [...$drop.children].forEach((li) => {
    li.addEventListener('mouseenter', () => setActive(Number(li.dataset.i)));
    li.addEventListener('click', () => choose(Number(li.dataset.i)));
  });
}
function setActive(i) {
  activeIndex = i;
  [...$drop.children].forEach((li, idx) => li.classList.toggle('active', idx === i));
}

// ---- status pill -----------------------------------------------------------
function setStatus(data, ms) {
  if (!data) { $status.innerHTML = ''; return; }
  if (data.error) {
    $status.innerHTML = `<span class="tag err">error</span> ${escapeHtml(data.error)}`;
    return;
  }
  const tag = data.cache === 'hit'
    ? `<span class="tag hit">⚡ cache HIT</span>`
    : `<span class="tag miss">DB miss → cached</span>`;
  const node = data.node ? `node :${data.node.port}` : '';
  $status.innerHTML = `${tag} <span>${node}</span> <span>${ms.toFixed(1)} ms</span> <span>${data.count} results</span>`;
}

// ---- the READ path (debounced + stale-guarded) -----------------------------
function onInput() {
  clearTimeout(debounceTimer);
  const trimmed = $q.value.trim();
  // Min-length gate: skip the backend call entirely until we have >= 3 chars.
  // Bumping latestReq invalidates any in-flight response so a late one can't
  // re-open the dropdown after the user has deleted back below the threshold.
  if (trimmed.length < MIN_PREFIX_LENGTH) {
    latestReq++;
    closeDropdown();
    $status.innerHTML = trimmed.length
      ? `<span class="muted">type at least ${MIN_PREFIX_LENGTH} characters…</span>`
      : '';
    return;
  }
  debounceTimer = setTimeout(() => fetchSuggest($q.value), DEBOUNCE_MS);
}

async function fetchSuggest(value) {
  const myReq = ++latestReq;
  showMessage('loading', 'searching…');
  const t0 = performance.now();
  try {
    const res = await fetch(`/suggest?q=${encodeURIComponent(value)}&mode=${mode}`);
    const data = await res.json();
    if (myReq !== latestReq) return; // a newer keystroke already won — drop this stale response
    const ms = performance.now() - t0;
    renderDropdown(data.suggestions || [], data.query);
    setStatus(data, ms);
  } catch (e) {
    if (myReq !== latestReq) return;
    showMessage('empty', 'Could not reach the server');
    setStatus({ error: 'network error' });
  }
}

// ---- keyboard navigation ---------------------------------------------------
$q.addEventListener('keydown', (e) => {
  const n = suggestions.length;
  if (e.key === 'ArrowDown' && !$drop.hidden && n) {
    e.preventDefault(); setActive((activeIndex + 1) % n);
  } else if (e.key === 'ArrowUp' && !$drop.hidden && n) {
    e.preventDefault(); setActive((activeIndex - 1 + n) % n);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    if (activeIndex >= 0 && suggestions[activeIndex]) choose(activeIndex);
    else submitSearch($q.value);
  } else if (e.key === 'Escape') {
    closeDropdown();
  }
});

// pick a suggestion: fill the box and submit it as a search
function choose(i) {
  const s = suggestions[i];
  if (!s) return;
  $q.value = s.query;
  closeDropdown();
  submitSearch(s.query);
}

// ---- the WRITE path --------------------------------------------------------
async function submitSearch(value) {
  const query = value.trim();
  if (!query) return;
  closeDropdown();
  try {
    const res = await fetch('/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    });
    const data = await res.json();
    $result.hidden = false;
    $result.innerHTML = `Server says: <b>"${escapeHtml(data.message)}"</b> — recorded <b>${escapeHtml(data.query)}</b>. The write is <i>batched</i>; trending/suggestions update within ~2s (eventual consistency).`;
    // The write is batched (flushes on size or a 2s timer), so refresh just after
    // a likely flush to show the update landing — this demonstrates eventual consistency.
    loadStats();
    setTimeout(() => { loadTrending(); loadStats(); }, 2300);
  } catch (e) {
    $result.hidden = false;
    $result.innerHTML = `<span style="color:var(--down)">Search failed — is the server running?</span>`;
  }
}

$go.addEventListener('click', () => submitSearch($q.value));
$q.addEventListener('input', onInput);
document.addEventListener('click', (e) => { if (!e.target.closest('.searchbox')) closeDropdown(); });

// ---- mode toggle -----------------------------------------------------------
$modes.forEach((btn) => {
  btn.addEventListener('click', () => {
    $modes.forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    mode = btn.dataset.mode;
    if ($q.value.trim()) fetchSuggest($q.value); // re-query in the new mode
  });
});

// ---- trending panel --------------------------------------------------------
async function loadTrending() {
  try {
    const data = await (await fetch('/trending?limit=10')).json();
    const items = data.trending || [];
    $trending.innerHTML = items.length
      ? items.map((s) => `<li data-q="${escapeHtml(s.query)}"><span class="t">${escapeHtml(s.query)}</span> <span class="c">${fmt(s.count)}</span></li>`).join('')
      : '<li class="muted">no data</li>';
    [...$trending.children].forEach((li) => {
      if (!li.dataset.q) return;
      li.addEventListener('click', () => { $q.value = li.dataset.q; submitSearch(li.dataset.q); });
    });
  } catch (e) {
    $trending.innerHTML = '<li class="muted">server offline</li>';
  }
}

// ---- live stats panel ------------------------------------------------------
async function loadStats() {
  try {
    const d = await (await fetch('/stats')).json();
    const redis = Object.entries(d.redis)
      .map(([id, st]) => `<span class="dot ${st === 'up' ? 'up' : 'down'}"></span>n${id}`)
      .join(' ');
    $stats.innerHTML = `
      <dt>DB rows</dt><dd>${fmt(d.dbRows)}</dd>
      <dt>Cache hit rate</dt><dd>${(d.cache.hitRate * 100).toFixed(1)}%</dd>
      <dt>Hits / misses</dt><dd>${fmt(d.cache.hits)} / ${fmt(d.cache.misses)}</dd>
      <dt>Redis nodes</dt><dd>${redis}</dd>`;
  } catch (e) {
    $stats.innerHTML = '<dd class="muted">server offline</dd>';
  }
}

// ---- boot ------------------------------------------------------------------
loadTrending();
loadStats();
setInterval(loadStats, 5000);
$q.focus();
