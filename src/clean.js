'use strict';

// Turns the raw usage file into rows the rest of the app can trust, and keeps a
// log of every change it made so the page and the README can be honest about it.
//
// clean(rawRows) is pure (no I/O) so tests can feed it small fixtures.
// loadAndClean(path) reads the file and calls clean().

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_PATH = path.join(__dirname, '..', 'data', 'service-usage.json');
const NUMERIC_FIELDS = ['requests', 'errors', 'cost_usd'];
const FIELDS = ['date', 'service', 'region', 'requests', 'errors', 'p95_ms', 'cost_usd'];

// How far outside a service's observed min..max a value may sit and still count
// as "normal" for that service. Weekend traffic is ~40% below weekdays, and the
// observed range already spans both, so 25% headroom is plenty.
const RANGE_TOLERANCE = 0.25;
// Fields used to tell services apart. Services differ by large factors on these
// (e.g. web-gateway ~600k req/day at ~45ms vs payments-api ~95k at ~180ms).
const PROFILE_FIELDS = ['requests', 'p95_ms', 'cost_usd'];

function clean(rawRows) {
  if (!Array.isArray(rawRows)) throw new TypeError('expected an array of rows');

  const issues = [];
  const log = (row, problem, action, extra = {}) =>
    issues.push({ date: row.date, service: row.service, problem, action, ...extra });

  // 1. Per-row checks: shape, service name, cost sign, missing p95.
  let rows = [];
  rawRows.forEach((raw, index) => {
    const row = { ...raw };

    const badField = invalidField(row);
    if (badField) {
      log(row, `invalid or missing ${badField}`, 'row dropped', { index });
      return;
    }

    const normalized = row.service.trim().toLowerCase();
    if (normalized !== row.service) {
      log(row, `service name "${row.service}" is not lowercase`, `renamed to "${normalized}"`, { index });
      row.service = normalized;
    }

    if (row.cost_usd < 0) {
      log(row, `negative cost_usd ${row.cost_usd}`, `replaced with ${Math.abs(row.cost_usd)}`, { index });
      row.cost_usd = Math.abs(row.cost_usd);
      row.flags = [...(row.flags || []), 'cost_sign_flipped'];
    }

    if (row.p95_ms === null || row.p95_ms === undefined) {
      log(row, 'p95_ms missing', 'kept as null; excluded from latency averages', { index });
      row.p95_ms = null;
    }

    if (row.errors > row.requests) {
      log(row, 'errors exceed requests', 'kept; flagged', { index });
      row.flags = [...(row.flags || []), 'errors_exceed_requests'];
    }

    row._index = index;
    rows.push(row);
  });

  // 2. Exact duplicates (all fields equal after name normalization): keep the first.
  const seen = new Set();
  rows = rows.filter((row) => {
    const key = JSON.stringify(FIELDS.map((f) => row[f]));
    if (seen.has(key)) {
      log(row, 'exact duplicate row', 'dropped', { index: row._index });
      return false;
    }
    seen.add(key);
    return true;
  });

  // 3. Two different rows claiming the same service on the same day.
  rows = resolveConflicts(rows, log);

  // 4. Report service/day gaps. We don't invent data to fill them.
  for (const gap of findGaps(rows)) {
    log(gap, 'no row for this service on this day', 'left missing');
  }

  rows.sort((a, b) => a.date.localeCompare(b.date) || a.service.localeCompare(b.service));
  rows.forEach((row) => delete row._index);
  return { rows, issues };
}

// Strict YYYY-MM-DD. Date.parse alone accepts 2026-02-30 (rolls over to Mar 2).
function isValidDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(value + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function invalidField(row) {
  if (row === null || typeof row !== 'object') return 'row';
  if (!isValidDate(row.date)) return 'date';
  if (typeof row.service !== 'string' || row.service.trim() === '') return 'service';
  for (const f of NUMERIC_FIELDS) {
    if (typeof row[f] !== 'number' || !Number.isFinite(row[f])) return f;
  }
  if (row.requests < 0) return 'requests';
  if (row.errors < 0) return 'errors';
  if (row.p95_ms !== null && row.p95_ms !== undefined && (typeof row.p95_ms !== 'number' || !(row.p95_ms >= 0))) return 'p95_ms';
  return null;
}

// When a service has two different rows on one day, one of them is mislabeled.
//
// The check, in the case that exists in the data: on 2026-10-19 there is a
// normal payments-api row (~95k requests, 183ms, $97) and a "Payments-API" row
// with 588,035 requests, 46ms p95 and $147.03. That second row is far outside
// payments-api's own range on every profile field (payments-api never goes above
// ~100k requests or below ~150ms). It is inside web-gateway's range on all three
// (web-gateway runs ~350k-650k requests, 40-50ms, $90-160), and web-gateway is
// the one service with no row that day. So it is web-gateway's row with the
// wrong label, and we relabel it. Lowercasing it alone would double-count
// payments-api for that day.
//
// For each date+service with more than one row, two steps:
//   1. Relabel: a row that is OUTSIDE its claimed service's normal range and
//      inside EXACTLY ONE service that has no row that day is moved there.
//   2. Keep one: if more than one row is still left, keep the one that fits the
//      service's normal range (or the first in the file if none or several
//      fit), flag it, and drop the others. The service never loses the day.
// Every move and drop is logged.
function resolveConflicts(rows, log) {
  const groups = [...groupBy(rows, (r) => `${r.date}|${r.service}`).values()].filter((g) => g.length > 1);
  if (groups.length === 0) return rows;

  // Normal ranges come only from rows that aren't in dispute.
  const conflicted = new Set(groups.flat());
  const ranges = profileRanges(rows.filter((r) => !conflicted.has(r)));
  const services = [...ranges.keys()];
  const present = new Set(rows.map((r) => `${r.date}|${r.service}`));
  const drop = new Set();

  for (const group of groups) {
    const claimed = group[0].service;

    // Step 1: relabel rows that clearly belong to a service missing that day.
    const remaining = group.filter((row) => {
      if (fits(row, ranges.get(claimed))) return true;
      const candidates = services.filter(
        (s) => s !== claimed && !present.has(`${row.date}|${s}`) && fits(row, ranges.get(s)),
      );
      if (candidates.length !== 1) return true;
      const target = candidates[0];
      log(row, `second "${claimed}" row on this day; its numbers are outside ${claimed}'s normal range and inside ${target}'s, which has no row that day`,
        `relabeled as "${target}"`, { index: row._index, evidence: evidence(row, ranges, claimed, target) });
      row.service = target;
      row.flags = [...(row.flags || []), 'service_relabeled'];
      present.add(`${row.date}|${target}`);
      return false;
    });

    // Step 2: still more than one row for this service and day: keep one.
    if (remaining.length > 1) {
      const fitting = remaining.filter((r) => fits(r, ranges.get(claimed)));
      const keep = fitting.length === 1 ? fitting[0] : remaining[0];
      const why = fitting.length === 1 ? 'the only one inside the normal range' : 'first in the file; could not tell which is right';
      keep.flags = [...(keep.flags || []), 'conflicting_rows'];
      for (const row of remaining) {
        if (row === keep) continue;
        log(row, `conflicting "${claimed}" row on this day (kept row ${keep._index}: ${why})`, 'dropped', { index: row._index });
        drop.add(row);
      }
    }
  }
  return rows.filter((r) => !drop.has(r));
}

function profileRanges(rows) {
  const ranges = new Map();
  for (const [service, group] of groupBy(rows, (r) => r.service)) {
    const range = {};
    for (const f of PROFILE_FIELDS) {
      const values = group.map((r) => r[f]).filter((v) => typeof v === 'number');
      if (values.length) range[f] = { min: Math.min(...values), max: Math.max(...values) };
    }
    ranges.set(service, range);
  }
  return ranges;
}

function fits(row, range) {
  if (!range) return false;
  let checked = 0;
  for (const f of PROFILE_FIELDS) {
    if (typeof row[f] !== 'number' || !range[f]) continue; // e.g. null p95: skip that field
    checked++;
    const { min, max } = range[f];
    if (row[f] < min * (1 - RANGE_TOLERANCE) || row[f] > max * (1 + RANGE_TOLERANCE)) return false;
  }
  return checked > 0;
}

function evidence(row, ranges, from, to) {
  const out = {};
  for (const f of PROFILE_FIELDS) {
    out[f] = { value: row[f], [`${from}_range`]: ranges.get(from)?.[f], [`${to}_range`]: ranges.get(to)?.[f] };
  }
  return out;
}

function findGaps(rows) {
  const dates = [...new Set(rows.map((r) => r.date))].sort();
  const services = [...new Set(rows.map((r) => r.service))].sort();
  const present = new Set(rows.map((r) => `${r.date}|${r.service}`));
  const gaps = [];
  for (const date of dates) for (const service of services) {
    if (!present.has(`${date}|${service}`)) gaps.push({ date, service });
  }
  return gaps;
}

function groupBy(items, keyFn) {
  const map = new Map();
  for (const item of items) {
    const key = keyFn(item);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  }
  return map;
}

function loadAndClean(filePath = DEFAULT_PATH) {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return clean(raw);
}

module.exports = { clean, loadAndClean, isValidDate, DEFAULT_PATH };
