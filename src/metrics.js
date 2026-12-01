'use strict';

// Pure functions over cleaned rows. No Express here, so they're easy to test.

function filterRows(rows, { service, from, to } = {}) {
  return rows.filter((r) =>
    (!service || r.service === service) &&
    (!from || r.date >= from) &&
    (!to || r.date <= to));
}

function summarize(rows) {
  const requests = sum(rows, 'requests');
  const errors = sum(rows, 'errors');
  const p95s = rows.map((r) => r.p95_ms).filter((v) => typeof v === 'number');
  return {
    days: new Set(rows.map((r) => r.date)).size,
    rows: rows.length,
    total_requests: requests,
    total_errors: errors,
    // Errors over requests, not an average of daily rates, so busy days weigh more.
    error_rate_pct: requests > 0 ? round((errors / requests) * 100, 3) : null,
    // Mean of the daily p95 values, skipping nulls. This is not a true p95 over
    // the period (that needs raw latencies), but it's fine for spotting trends.
    avg_p95_ms: p95s.length ? round(p95s.reduce((a, b) => a + b, 0) / p95s.length, 1) : null,
    p95_days_missing: rows.length - p95s.length,
    total_cost_usd: round(sum(rows, 'cost_usd'), 2),
  };
}

// One point per date. With no service filter, values are summed across
// services; avg_p95_ms is then the mean of that day's non-null p95s.
function daily(rows) {
  const byDate = new Map();
  for (const r of rows) {
    if (!byDate.has(r.date)) byDate.set(r.date, []);
    byDate.get(r.date).push(r);
  }
  return [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, group]) => {
      const s = summarize(group);
      return {
        date,
        requests: s.total_requests,
        errors: s.total_errors,
        error_rate_pct: s.error_rate_pct,
        avg_p95_ms: s.avg_p95_ms,
        cost_usd: s.total_cost_usd,
        services: group.length,
        flags: [...new Set(group.flatMap((r) => r.flags || []))],
      };
    });
}

// One summary per service, worst error rate first.
function byService(rows) {
  const groups = new Map();
  for (const r of rows) {
    if (!groups.has(r.service)) groups.set(r.service, []);
    groups.get(r.service).push(r);
  }
  return [...groups.entries()]
    .map(([service, group]) => {
      const s = summarize(group);
      return {
        service,
        ...s,
        cost_per_million_usd: s.total_requests > 0 ? round((s.total_cost_usd / s.total_requests) * 1e6, 2) : null,
        flags: [...new Set(group.flatMap((r) => r.flags || []))],
      };
    })
    .sort((a, b) => (b.error_rate_pct ?? -1) - (a.error_rate_pct ?? -1) || a.service.localeCompare(b.service));
}

// "Is a service getting worse?" Compares the 7 days ending on `asOf` with the
// 7 days before that, per service.
//
// Weekday-aware: traffic is ~40% lower at weekends, so a window with a missing
// weekday (or a missing p95) would be skewed toward weekend numbers. To avoid
// that, each day is paired with the same weekday one week earlier, and a pair
// is used only if both days have data. Error rate is total errors / total
// requests over the kept pairs; p95 is the mean over pairs where both days
// have a p95. With complete data this equals a plain week-over-week compare.
//
// A service is flagged when a metric rose by more than `threshold` (0.5 = 50%).
function alerts(rows, { asOf, threshold = 0.5, windowDays = 7, minPairs = 5 } = {}) {
  const lastDate = rows.reduce((max, r) => (r.date > max ? r.date : max), '');
  const end = asOf || lastDate;
  if (!end) {
    // No data and no date given: nothing to compare.
    return { as_of: null, window: null, threshold_pct: threshold * 100, alerts: [], checked: [] };
  }
  const window = {
    current: { from: addDays(end, -(windowDays - 1)), to: end },
    previous: { from: addDays(end, -(2 * windowDays - 1)), to: addDays(end, -windowDays) },
  };
  const byKey = new Map(rows.map((r) => [`${r.date}|${r.service}`, r]));
  const services = [...new Set(rows.map((r) => r.service))].sort();

  const checked = services.map((service) => {
    const pairs = [];
    for (let i = 0; i < windowDays; i++) {
      const cur = byKey.get(`${addDays(end, -i)}|${service}`);
      const prev = byKey.get(`${addDays(end, -i - windowDays)}|${service}`);
      if (cur && prev) pairs.push([prev, cur]);
    }
    const p95Pairs = pairs.filter(([p, c]) => typeof p.p95_ms === 'number' && typeof c.p95_ms === 'number');

    const metrics = [];
    if (pairs.length >= minPairs) {
      const rate = (side) => {
        const req = pairs.reduce((a, pr) => a + pr[side].requests, 0);
        return req > 0 ? (pairs.reduce((a, pr) => a + pr[side].errors, 0) / req) * 100 : null;
      };
      metrics.push(compare('error_rate_pct', rate(0), rate(1), 3, threshold));
    }
    if (p95Pairs.length >= minPairs) {
      const mean = (side) => p95Pairs.reduce((a, pr) => a + pr[side].p95_ms, 0) / p95Pairs.length;
      metrics.push(compare('p95_ms', mean(0), mean(1), 1, threshold));
    }
    return {
      service,
      days_compared: pairs.length,
      enough_data: pairs.length >= minPairs,
      metrics,
      flagged: metrics.some((m) => m.flagged),
    };
  });

  return {
    as_of: end,
    window,
    threshold_pct: threshold * 100,
    alerts: checked
      .filter((c) => c.flagged)
      .map((c) => ({ service: c.service, reasons: c.metrics.filter((m) => m.flagged) }))
      .sort((a, b) => Math.max(...b.reasons.map((r) => r.change_pct)) - Math.max(...a.reasons.map((r) => r.change_pct))),
    checked,
  };
}

function compare(metric, previous, current, dp, threshold) {
  const change = previous > 0 && current != null ? (current - previous) / previous : null;
  return {
    metric,
    previous: previous == null ? null : round(previous, dp),
    current: current == null ? null : round(current, dp),
    change_pct: change == null ? null : round(change * 100, 1),
    flagged: change != null && change > threshold,
  };
}

function addDays(isoDate, n) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const sum = (rows, field) => rows.reduce((acc, r) => acc + r[field], 0);
const round = (n, dp) => Math.round(n * 10 ** dp) / 10 ** dp;

module.exports = { filterRows, summarize, daily, byService, alerts };
