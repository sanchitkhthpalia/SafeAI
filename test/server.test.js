'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('../server');
const { createApp } = require('../src/app');

const listen = (app) => new Promise((resolve) => {
  const server = app.listen(0, () => resolve(server));
});
const base = (server) => `http://127.0.0.1:${server.address().port}`;

// Regression: with Express 5 the listen callback also receives errors, and the
// old code printed "Dashboard running" even when the port was taken.
test('start() rejects when the port is already in use', async () => {
  const first = await start({ port: 0, data: { rows: [], issues: [] } });
  try {
    await assert.rejects(
      start({ port: first.address().port, data: { rows: [], issues: [] } }),
      (err) => err.code === 'EADDRINUSE',
    );
  } finally {
    first.close();
  }
});

test('an empty dataset does not crash any endpoint', async () => {
  const server = await listen(createApp({ rows: [], issues: [] }));
  try {
    for (const p of ['/api/services', '/api/summary', '/api/daily', '/api/by-service', '/api/alerts', '/api/issues']) {
      const res = await fetch(base(server) + p);
      assert.equal(res.status, 200, p);
      assert.match(res.headers.get('content-type'), /json/, p);
    }
    const alerts = await (await fetch(`${base(server)}/api/alerts`)).json();
    assert.deepEqual(alerts.alerts, []);
    assert.equal(alerts.as_of, null);
  } finally {
    server.close();
  }
});

test('an unexpected error in an API route returns JSON, not an HTML stack trace', async (t) => {
  t.mock.method(console, 'error', () => {}); // the handler logs; keep test output clean
  const row = { date: '2026-10-01', service: 'svc', region: 'x', errors: 0, p95_ms: 1, cost_usd: 1 };
  Object.defineProperty(row, 'requests', { enumerable: true, get() { throw new Error('boom'); } });
  const server = await listen(createApp({ rows: [row], issues: [] }));
  try {
    const res = await fetch(`${base(server)}/api/summary`);
    assert.equal(res.status, 500);
    assert.match(res.headers.get('content-type'), /json/);
    const body = await res.json();
    assert.ok(body.error);
    assert.doesNotMatch(body.error, /boom/, 'internal details stay in the server log');
    assert.equal(console.error.mock.callCount(), 1);
  } finally {
    server.close();
  }
});
