'use strict';

const path = require('node:path');
const express = require('express');
const { filterRows, summarize, daily, byService, alerts, weekOverWeekSummary } = require('./metrics');
const { isValidDate } = require('./clean');

// Takes already-cleaned data so tests can pass in fixtures.
function createApp({ rows, issues }) {
  const app = express();
  const services = [...new Set(rows.map((r) => r.service))].sort();
  const dates = rows.map((r) => r.date).sort();
  const sortedIssues = [...issues].sort((a, b) =>
    (a.date || '').localeCompare(b.date || '') || (a.service || '').localeCompare(b.service || ''));

  // Checks ?service=&from=&to=. Responds 400 and returns null if any is bad.
  function readFilters(req, res) {
    const { service, from, to } = req.query;
    const fail = (message) => (res.status(400).json({ error: message }), null);
    for (const [name, value] of Object.entries({ service, from, to })) {
      if (value !== undefined && typeof value !== 'string') return fail(`${name} must be given once`);
    }
    if (service && !services.includes(service.toLowerCase())) {
      return fail(`unknown service "${service}"; expected one of: ${services.join(', ')}`);
    }
    for (const [name, value] of [['from', from], ['to', to]]) {
      if (value && !isValidDate(value)) {
        return fail(`${name} must be a date in YYYY-MM-DD format`);
      }
    }
    if (from && to && from > to) return fail('from must not be after to');
    return { service: service ? service.toLowerCase() : undefined, from: from || undefined, to: to || undefined };
  }

  app.get('/api/services', (req, res) => {
    res.json({ services, date_range: { from: dates[0] ?? null, to: dates.at(-1) ?? null } });
  });

  app.get('/api/summary', (req, res) => {
    const filters = readFilters(req, res);
    if (!filters) return;
    res.json({
      filters,
      ...summarize(filterRows(rows, filters)),
      // Last 7 days vs the 7 before, as of `to` (same windows as /api/alerts).
      week_over_week: weekOverWeekSummary(filterRows(rows, { service: filters.service }), { asOf: filters.to }),
    });
  });

  app.get('/api/daily', (req, res) => {
    const filters = readFilters(req, res);
    if (!filters) return;
    res.json({ filters, days: daily(filterRows(rows, filters)) });
  });

  // Every service for the date range (a service filter, if given, is ignored).
  app.get('/api/by-service', (req, res) => {
    const filters = readFilters(req, res);
    if (!filters) return;
    const { from, to } = filters;
    res.json({ filters: { from, to }, services: byService(filterRows(rows, { from, to })) });
  });

  // Week-over-week check for every service, as of `to` (default: last day in
  // the data). `service` and `from` are accepted but don't change the result.
  app.get('/api/alerts', (req, res) => {
    const filters = readFilters(req, res);
    if (!filters) return;
    res.json(alerts(rows, { asOf: filters.to }));
  });

  app.get('/api/issues', (req, res) => {
    res.json({ count: sortedIssues.length, issues: sortedIssues });
  });

  app.use('/api', (req, res) => res.status(404).json({ error: 'not found' }));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // Anything unexpected: log it, and keep API responses JSON so the page can
  // show the message (Express's default is an HTML page with a stack trace).
  app.use((err, req, res, next) => {
    console.error(err);
    if (res.headersSent) return next(err);
    if (req.path.startsWith('/api/')) return res.status(500).json({ error: 'Internal error; see server log.' });
    return next(err);
  });

  return app;
}

module.exports = { createApp };
