'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadAndClean } = require('../src/clean');
const { createApp } = require('../src/app');

let server;
let base;

test.before(async () => {
  server = createApp(loadAndClean()).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const get = async (path) => {
  const res = await fetch(base + path);
  return { status: res.status, body: await res.json() };
};

test('GET /api/services lists the 8 cleaned services and the date range', async () => {
  const { status, body } = await get('/api/services');
  assert.equal(status, 200);
  assert.equal(body.services.length, 8);
  assert.ok(!body.services.includes('Payments-API'));
  assert.deepEqual(body.date_range, { from: '2026-10-01', to: '2026-10-30' });
});

test('GET /api/summary for one service and day matches the cleaned row', async () => {
  // The relabeled row: web-gateway on 10-19.
  const { body } = await get('/api/summary?service=web-gateway&from=2026-10-19&to=2026-10-19');
  assert.equal(body.total_requests, 588035);
  assert.equal(body.total_errors, 737);
  assert.equal(body.error_rate_pct, Math.round((737 / 588035) * 100 * 1000) / 1000);
  assert.equal(body.avg_p95_ms, 46);
  assert.equal(body.total_cost_usd, 147.03);
});

test('GET /api/summary averages p95 without the null days', async () => {
  const { body } = await get('/api/summary?service=auth-api');
  assert.equal(body.rows, 30);
  assert.equal(body.p95_days_missing, 1);
  assert.ok(body.avg_p95_ms > 50 && body.avg_p95_ms < 150, `avg p95 ${body.avg_p95_ms} should not be dragged down by a null-as-zero`);
});

test('GET /api/summary with no filters totals all services', async () => {
  const { body } = await get('/api/summary');
  assert.equal(body.rows, 240);
  assert.equal(body.days, 30);
  assert.ok(body.total_cost_usd > 0);
});

test('GET /api/daily returns one point per day in the range, in order', async () => {
  const { body } = await get('/api/daily?service=search&from=2026-10-26&to=2026-10-30');
  assert.deepEqual(body.days.map((d) => d.date), ['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30']);
  assert.equal(body.days[4].avg_p95_ms, 1389);
});

test('GET /api/by-service lists every service, worst error rate first', async () => {
  const { status, body } = await get('/api/by-service?from=2026-10-24&to=2026-10-30');
  assert.equal(status, 200);
  assert.equal(body.services.length, 8);
  assert.equal(body.services[0].service, 'search');
  const rates = body.services.map((s) => s.error_rate_pct);
  assert.deepEqual(rates, [...rates].sort((a, b) => b - a));
  assert.ok(body.services.every((s) => s.days === 7));
});

test('GET /api/summary includes week-over-week, matching the alert numbers', async () => {
  const { body } = await get('/api/summary?service=search');
  const wow = body.week_over_week;
  assert.equal(wow.as_of, '2026-10-30');
  assert.equal(wow.days_compared, 7);
  const byMetric = Object.fromEntries(wow.metrics.map((m) => [m.metric, m]));
  assert.deepEqual([byMetric.error_rate_pct.previous, byMetric.error_rate_pct.current], [0.841, 2.695]);
  assert.ok(byMetric.p95_ms.change_pct > 200);
  assert.equal(byMetric.cost_per_million_usd.flagged, false, 'cost is reported, never flagged');

  const alerts = await get('/api/alerts');
  const searchAlert = alerts.body.alerts.find((a) => a.service === 'search');
  assert.equal(searchAlert.reasons.find((r) => r.metric === 'error_rate_pct').change_pct, byMetric.error_rate_pct.change_pct);
});

test('GET /api/summary week-over-week follows ?to= and says when history is too short', async () => {
  const { body } = await get('/api/summary?to=2026-10-10');
  assert.equal(body.week_over_week.as_of, '2026-10-10');
  assert.equal(body.week_over_week.enough_data, false);
  assert.deepEqual(body.week_over_week.metrics, []);
});

test('summary and by-service report cost per 1M requests the same way', async () => {
  const one = (await get('/api/summary?service=ledger')).body;
  const all = (await get('/api/by-service')).body.services.find((s) => s.service === 'ledger');
  assert.equal(one.cost_per_million_usd, all.cost_per_million_usd);
  assert.equal(one.cost_per_million_usd, Math.round((one.total_cost_usd / one.total_requests) * 1e8) / 100);
});

test('GET /api/by-service includes a daily trend per service for the date range', async () => {
  const { body } = await get('/api/by-service?from=2026-10-24&to=2026-10-30');
  const search = body.services.find((s) => s.service === 'search');
  assert.equal(search.trend.length, 7);
  assert.deepEqual(search.trend.at(-1), { date: '2026-10-30', error_rate_pct: 3.585, avg_p95_ms: 1389 });
});

test('GET /api/issues returns the cleaning log, sorted by date', async () => {
  const { body } = await get('/api/issues');
  assert.equal(body.count, body.issues.length);
  assert.ok(body.issues.some((i) => i.action === 'relabeled as "web-gateway"'));
  const dates = body.issues.map((i) => i.date);
  assert.deepEqual(dates, [...dates].sort());
});

test('bad filters get a 400 with a message', async () => {
  for (const q of ['service=nope', 'from=2026-13-45', 'from=yesterday', 'to=2026-02-30', 'from=2026-10-20&to=2026-10-01', 'service=search&service=ledger']) {
    const { status, body } = await get(`/api/summary?${q}`);
    assert.equal(status, 400, q);
    assert.ok(body.error, q);
  }
});

test('unknown /api route is a JSON 404; / serves the page', async () => {
  assert.equal((await get('/api/nope')).status, 404);
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /html/);
});
