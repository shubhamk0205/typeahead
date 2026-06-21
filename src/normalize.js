'use strict';

// One normalisation rule, shared by the loader, the read path, and the write path.
// This is the invariant that guarantees a written query is always findable by a
// prefix read: lowercase + trim, nothing else.
function normalize(s) {
  if (typeof s !== 'string') return '';
  return s.toLowerCase().trim();
}

module.exports = { normalize };
