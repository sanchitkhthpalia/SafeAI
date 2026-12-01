'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { toQueryString } = require('../public/query');

test('toQueryString builds a query and skips empty values', () => {
  assert.equal(toQueryString({ service: 'search', from: '2026-10-01', to: '' }), '?service=search&from=2026-10-01');
  assert.equal(toQueryString({ service: 'a b&c' }), '?service=a+b%26c');
  assert.equal(toQueryString({ service: '', from: undefined }), '');
  assert.equal(toQueryString({}), '');
});

// Regression guard: URLSearchParams.size is missing in older browsers, where
// relying on it silently dropped every filter.
test('page scripts do not rely on URLSearchParams.size', () => {
  for (const file of ['app.js', 'query.js']) {
    const code = fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8')
      .replace(/\/\/.*$/gm, ''); // ignore comments that mention it
    assert.doesNotMatch(code, /\.size\b/, file);
  }
});
