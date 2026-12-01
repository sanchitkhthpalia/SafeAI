'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadAndClean } = require('../src/clean');
const { alerts } = require('../src/metrics');
const { createApp } = require('../src/app');

const data = loadAndClean();

test('real data: search is flagged on both error rate and p95', () => {
  const result = alerts(data.rows);
  assert.equal(result.as_of, '2026-10-30');
  assert.deepEqual(result.window, {
    current: { from: '2026-10-24', to: '2026-10-30' },
    previous: { from: '2026-10-17', to: '2026-10-23' },
  });
  const search = result.alerts.find((a) => a.service === 'search');
  assert.ok(search, 'search should be flagged');
  assert.deepEqual(search.reasons.map((r) => r.metric).sort(), ['error_rate_pct', 'p95_ms']);
  for (const r of search.reasons) assert.ok(r.change_pct > 50, `${r.metric} rose ${r.change_pct}%`);
});

test('real data: a stable service is not flagged', () => {
  const result = alerts(data.rows);
  assert.ok(!result.alerts.some((a) => a.service === 'ledger'));
  const ledger = result.checked.find((c) => c.service === 'ledger');
  assert.equal(ledger.flagged, false);
  assert.equal(ledger.days_compared, 7);
  // Search is the only service that got worse in the last week.
  assert.deepEqual(result.alerts.map((a) => a.service), ['search']);
});

// One service, 14 days starting on a Monday. Weekend p95 is 4x the weekday p95,
// but nothing actually changes week to week.
function weekendHeavyFixture() {
  const rows = [];
  for (let i = 0; i < 14; i++) {
    const date = new Date(Date.UTC(2026, 9, 5 + i)).toISOString().slice(0, 10); // 2026-10-05 is a Monday
    const weekend = [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay());
    rows.push({ date, service: 'svc', requests: weekend ? 6000 : 10000, errors: weekend ? 60 : 50, p95_ms: weekend ? 400 : 100, cost_usd: 1 });
  }
  return rows;
}

test('weekday-aware: missing weekdays in the current week do not raise a false alarm', () => {
  const rows = weekendHeavyFixture();
  // Drop four weekdays (Mon-Thu) from the current week. A plain average of the
  // remaining days would be mostly weekend: p95 300ms vs 186ms, about +61%.
  const dropped = new Set(['2026-10-12', '2026-10-13', '2026-10-14', '2026-10-15']);
  const result = alerts(rows.filter((r) => !dropped.has(r.date)), { minPairs: 3 });
  const svc = result.checked[0];
  assert.equal(svc.days_compared, 3);
  assert.equal(svc.flagged, false);
  for (const m of svc.metrics) assert.equal(m.change_pct, 0, m.metric);
});

test('flags a real >50% rise and ignores a rise below the threshold', () => {
  const bump = (factor) => weekendHeavyFixture().map((r) => (r.date >= '2026-10-12' ? { ...r, p95_ms: r.p95_ms * factor } : r));
  assert.equal(alerts(bump(1.6)).checked[0].flagged, true);
  assert.equal(alerts(bump(1.4)).checked[0].flagged, false);
});

test('too little history: nothing is flagged and it says so', () => {
  const result = alerts(data.rows, { asOf: '2026-10-10' });
  assert.deepEqual(result.alerts, []);
  assert.ok(result.checked.every((c) => c.enough_data === false));
});

test('GET /api/alerts returns the same result and honours ?to=', async () => {
  const server = createApp(data).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const latest = await (await fetch(`${base}/api/alerts`)).json();
    assert.deepEqual(latest.alerts.map((a) => a.service), ['search']);

    const earlier = await (await fetch(`${base}/api/alerts?to=2026-10-20`)).json();
    assert.equal(earlier.as_of, '2026-10-20');
    assert.deepEqual(earlier.alerts, []);

    assert.equal((await fetch(`${base}/api/alerts?to=bad`)).status, 400);
  } finally {
    server.close();
  }
});
