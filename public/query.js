'use strict';

// Builds "?a=1&b=2" from an object, skipping empty values; "" if nothing is left.
// Uses toString() rather than URLSearchParams.size, which older browsers
// (before Chrome 113 / Safari 17 / Firefox 112) don't have: there, `.size` is
// undefined and every filter was silently dropped.
// Loaded as a plain <script> in the page, and required by the Node tests.
function toQueryString(params) {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value) qs.set(key, value);
  }
  const s = qs.toString();
  return s ? `?${s}` : '';
}

if (typeof module !== 'undefined') module.exports = { toQueryString };
