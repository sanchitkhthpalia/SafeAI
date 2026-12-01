'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { clean, loadAndClean } = require('../src/clean');

// A few days of two services with clearly different profiles, like the real data.
function day(date, overrides = {}) {
  return [
    { date, service: 'payments-api', region: 'ap-south-1', requests: 95000, errors: 400, p95_ms: 180, cost_usd: 95, ...overrides.payments },
    { date, service: 'web-gateway', region: 'ap-south-1', requests: 600000, errors: 600, p95_ms: 45, cost_usd: 148, ...overrides.gateway },
  ];
}
const fixture = (...days) => days.flat();
const problems = (issues) => issues.map((i) => i.problem);

test('lowercases service names and logs it', () => {
  const rows = fixture(day('2026-10-01'), [{ date: '2026-10-02', service: 'Web-Gateway', region: 'ap-south-1', requests: 610000, errors: 500, p95_ms: 44, cost_usd: 150 }],
    [{ date: '2026-10-02', service: 'payments-api', region: 'ap-south-1', requests: 95000, errors: 400, p95_ms: 180, cost_usd: 95 }]);
  const out = clean(rows);
  assert.ok(out.rows.every((r) => r.service === r.service.toLowerCase()));
  assert.equal(out.rows.filter((r) => r.service === 'web-gateway').length, 2);
  assert.ok(out.issues.some((i) => i.problem.includes('"Web-Gateway" is not lowercase')));
});

test('relabels a second row whose numbers belong to a service missing that day', () => {
  const rows = fixture(
    day('2026-10-01'), day('2026-10-02'), day('2026-10-03'),
    // 10-04: the real payments-api row, plus a "Payments-API" row that is web-gateway's.
    [
      { date: '2026-10-04', service: 'payments-api', region: 'ap-south-1', requests: 96000, errors: 410, p95_ms: 182, cost_usd: 97 },
      { date: '2026-10-04', service: 'Payments-API', region: 'ap-south-1', requests: 588035, errors: 737, p95_ms: 46, cost_usd: 147.03 },
    ],
  );
  const out = clean(rows);
  const oct4 = out.rows.filter((r) => r.date === '2026-10-04');
  assert.deepEqual(oct4.map((r) => [r.service, r.requests]), [['payments-api', 96000], ['web-gateway', 588035]]);
  assert.deepEqual(oct4[1].flags, ['service_relabeled']);
  const relabel = out.issues.find((i) => i.action === 'relabeled as "web-gateway"');
  assert.ok(relabel, 'relabel is logged');
  assert.ok(relabel.evidence.requests, 'log carries the range evidence');
  assert.ok(!problems(out.issues).includes('no row for this service on this day'), 'no gap left behind');
});

test('does not relabel when the conflicting row fits no missing service', () => {
  const rows = fixture(
    day('2026-10-01'), day('2026-10-02'),
    [
      { date: '2026-10-03', service: 'payments-api', region: 'ap-south-1', requests: 95000, errors: 400, p95_ms: 180, cost_usd: 95 },
      { date: '2026-10-03', service: 'web-gateway', region: 'ap-south-1', requests: 600000, errors: 600, p95_ms: 45, cost_usd: 148 },
      // Huge, unlike anything; web-gateway is present that day anyway.
      { date: '2026-10-03', service: 'Payments-API', region: 'ap-south-1', requests: 9e6, errors: 1, p95_ms: 5, cost_usd: 1 },
    ],
  );
  const out = clean(rows);
  const oct3 = out.rows.filter((r) => r.date === '2026-10-03');
  assert.equal(oct3.length, 2);
  assert.equal(oct3.find((r) => r.service === 'payments-api').requests, 95000, 'keeps the row that fits');
  assert.ok(out.issues.some((i) => i.action === 'dropped' && i.problem.startsWith('conflicting')));
  assert.ok(!out.issues.some((i) => i.action.startsWith('relabeled')));
});

// Regression: this used to drop BOTH rows, so the service lost the whole day.
test('two plausible rows for one service and day: keeps one, never loses the day', () => {
  const resend = { date: '2026-10-03', service: 'payments-api', region: 'ap-south-1', requests: 95000, errors: 400, p95_ms: 180, cost_usd: 95 };
  const rows = fixture(day('2026-10-01'), day('2026-10-02'), [
    resend,
    { ...resend, errors: 410 }, // a corrected re-send: differs a little, both look normal
    day('2026-10-03')[1],
  ]);
  const out = clean(rows);
  const kept = out.rows.filter((r) => r.date === '2026-10-03' && r.service === 'payments-api');
  assert.equal(kept.length, 1);
  assert.equal(kept[0].errors, 400, 'first in the file wins when it is a tie');
  assert.deepEqual(kept[0].flags, ['conflicting_rows']);
  assert.equal(out.issues.filter((i) => i.action === 'dropped').length, 1);
  assert.ok(!problems(out.issues).includes('no row for this service on this day'));
});

test('two implausible rows for one service and day: still keeps one', () => {
  const odd = { date: '2026-10-03', service: 'payments-api', region: 'ap-south-1', requests: 5e6, errors: 1, p95_ms: 5, cost_usd: 1 };
  const out = clean(fixture(day('2026-10-01'), day('2026-10-02'), [odd, { ...odd, errors: 2 }, day('2026-10-03')[1]]));
  assert.equal(out.rows.filter((r) => r.date === '2026-10-03' && r.service === 'payments-api').length, 1);
});

test('drops exact duplicate rows, keeping one', () => {
  const rows = fixture(day('2026-10-01'), day('2026-10-02'), [day('2026-10-02')[0]]);
  const out = clean(rows);
  assert.equal(out.rows.length, 4);
  assert.equal(out.issues.filter((i) => i.problem === 'exact duplicate row').length, 1);
});

test('negative cost becomes its absolute value and is flagged', () => {
  const out = clean(fixture(day('2026-10-01', { payments: { cost_usd: -130.28 } })));
  const row = out.rows.find((r) => r.service === 'payments-api');
  assert.equal(row.cost_usd, 130.28);
  assert.deepEqual(row.flags, ['cost_sign_flipped']);
  assert.ok(out.issues.some((i) => i.problem === 'negative cost_usd -130.28'));
});

test('null p95 stays null and is logged; the row is kept', () => {
  const out = clean(fixture(day('2026-10-01', { gateway: { p95_ms: null } })));
  const row = out.rows.find((r) => r.service === 'web-gateway');
  assert.equal(row.p95_ms, null);
  assert.equal(row.requests, 600000);
  assert.ok(problems(out.issues).includes('p95_ms missing'));
});

test('sorts by date, then service', () => {
  const rows = fixture(day('2026-10-02').reverse(), day('2026-10-01').reverse());
  const out = clean(rows);
  assert.deepEqual(out.rows.map((r) => `${r.date} ${r.service}`), [
    '2026-10-01 payments-api', '2026-10-01 web-gateway', '2026-10-02 payments-api', '2026-10-02 web-gateway',
  ]);
});

test('reports a missing service/day without inventing a row', () => {
  const out = clean(fixture(day('2026-10-01'), [day('2026-10-02')[0]]));
  assert.equal(out.rows.length, 3);
  assert.ok(out.issues.some((i) => i.problem === 'no row for this service on this day' && i.service === 'web-gateway' && i.date === '2026-10-02'));
});

test('drops rows with unusable numbers and does not mutate the input', () => {
  const rows = fixture(day('2026-10-01', { payments: { requests: '95000' } }));
  const before = JSON.stringify(rows);
  const out = clean(rows);
  assert.equal(out.rows.length, 1);
  assert.ok(problems(out.issues).includes('invalid or missing requests'));
  assert.equal(JSON.stringify(rows), before);
});

// End-to-end against the real file: the known issues are all handled.
test('real data: 8 services x 30 days, every issue handled', () => {
  const { rows, issues } = loadAndClean();
  assert.equal(rows.length, 240);
  const byService = {};
  for (const r of rows) byService[r.service] = (byService[r.service] || 0) + 1;
  assert.deepEqual(Object.keys(byService).sort(), ['auth-api', 'ledger', 'media-resize', 'notifications', 'payments-api', 'reports', 'search', 'web-gateway']);
  assert.ok(Object.values(byService).every((n) => n === 30), JSON.stringify(byService));

  const gw = rows.find((r) => r.date === '2026-10-19' && r.service === 'web-gateway');
  assert.equal(gw.requests, 588035);
  const pay = rows.find((r) => r.date === '2026-10-19' && r.service === 'payments-api');
  assert.equal(pay.requests, 95398);

  assert.equal(rows.find((r) => r.date === '2026-10-09' && r.service === 'search').cost_usd, 130.28);
  assert.equal(rows.filter((r) => r.p95_ms === null).length, 2);
  assert.ok(rows.every((r) => r.cost_usd >= 0));

  const actions = issues.map((i) => i.action);
  assert.equal(actions.filter((a) => a === 'relabeled as "web-gateway"').length, 1);
  assert.equal(issues.filter((i) => i.problem === 'exact duplicate row').length, 1);
  assert.ok(!issues.some((i) => i.problem === 'no row for this service on this day'));
  assert.ok(!issues.some((i) => i.action === 'row dropped' || i.action === 'dropped' && i.problem.startsWith('conflicting')));
});
