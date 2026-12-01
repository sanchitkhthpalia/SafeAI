'use strict';

const $ = (id) => document.getElementById(id);
const els = {
  form: $('filters'), service: $('service'), from: $('from'), to: $('to'), reset: $('reset'),
  error: $('error'), tbody: document.querySelector('#services-table tbody'),
};

const fmtInt = new Intl.NumberFormat('en-US');
const fmtUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const fmtUsd2 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = (v) => (v == null ? '–' : `${v.toFixed(2)}%`);
const ms = (v) => (v == null ? '–' : `${fmtInt.format(Math.round(v))} ms`);

const FLAG_TEXT = {
  service_relabeled: 'a row was relabeled from another service',
  cost_sign_flipped: 'a negative cost was made positive',
  errors_exceed_requests: 'errors exceeded requests on a day',
  conflicting_rows: 'two different rows for one day; one was kept',
};

let dateRange = { from: '', to: '' };
let chart = null;
let requestId = 0; // so a slow, older response can't overwrite a newer one

async function api(path, params = {}) {
  const res = await fetch(`/api/${path}${toQueryString(params)}`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

function currentFilters() {
  return { service: els.service.value, from: els.from.value, to: els.to.value };
}

// Keep the URL in step with the filters so a view can be bookmarked or shared.
function syncUrl(f) {
  const qs = toQueryString({
    service: f.service,
    from: f.from !== dateRange.from ? f.from : '',
    to: f.to !== dateRange.to ? f.to : '',
  });
  history.replaceState(null, '', qs || location.pathname);
}

function showError(message) {
  els.error.textContent = message;
  els.error.hidden = !message;
}

// On an error, blank everything rather than leave numbers from the last good filter.
function clearView() {
  $('alerts').hidden = true;
  for (const id of ['kpi-error', 'kpi-p95', 'kpi-cost']) $(id).textContent = '–';
  for (const id of ['kpi-error-sub', 'kpi-p95-sub', 'kpi-cost-sub', 'chart-scope', 'chart-note']) $(id).textContent = '';
  els.tbody.replaceChildren();
  if (chart) {
    chart.data.labels = [];
    chart.data.datasets.forEach((d) => { d.data = []; });
    chart.update();
  }
}

async function refresh() {
  const id = ++requestId;
  const f = currentFilters();
  syncUrl(f);
  if (f.from && f.to && f.from > f.to) {
    showError('"From" must be on or before "To".');
    clearView();
    return;
  }
  try {
    const [summary, daily, services, alertData] = await Promise.all([
      api('summary', f),
      api('daily', f),
      api('by-service', { from: f.from, to: f.to }),
      api('alerts', { to: f.to }),
    ]);
    if (id !== requestId) return;
    showError('');
    renderAlerts(alertData);
    renderKpis(summary);
    renderChart(daily.days, f.service);
    renderTable(services.services, f.service);
  } catch (err) {
    if (id === requestId) {
      showError(err.message);
      clearView();
    }
  }
}

const METRIC_TEXT = {
  error_rate_pct: { name: 'error rate', fmt: pct },
  p95_ms: { name: 'p95', fmt: ms },
};

// Banner at the top: services whose error rate or p95 rose >50% week over week,
// as of the "To" date. Built with DOM nodes so names are never parsed as HTML.
function renderAlerts(a) {
  const box = $('alerts');
  const h2 = document.createElement('h2');
  const windowNote = document.createElement('p');
  windowNote.className = 'window';
  if (a.window) {
    windowNote.textContent = `Last 7 days (${a.window.current.from} to ${a.window.current.to}) vs the 7 days before, ` +
      `matching each day to the same weekday. Flagged when a metric rose more than ${a.threshold_pct}%.`;
  }

  box.classList.toggle('has-alerts', a.alerts.length > 0);
  if (a.alerts.length) {
    h2.textContent = `${a.alerts.length} service${a.alerts.length === 1 ? '' : 's'} getting worse`;
    const ul = document.createElement('ul');
    for (const alert of a.alerts) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'link-button';
      btn.textContent = alert.service;
      btn.title = `Show ${alert.service}`;
      btn.addEventListener('click', () => {
        els.service.value = alert.service;
        refresh();
      });
      const detail = alert.reasons.map((r) => {
        const m = METRIC_TEXT[r.metric] || { name: r.metric, fmt: String };
        return `${m.name} up ${Math.round(r.change_pct)}% (${m.fmt(r.previous)} → ${m.fmt(r.current)})`;
      }).join(', ');
      li.append(btn, `: ${detail}`);
      ul.append(li);
    }
    box.replaceChildren(h2, ul, windowNote);
  } else if (a.checked.every((c) => !c.enough_data)) {
    h2.textContent = 'Not enough history to compare weeks';
    const p = document.createElement('p');
    p.textContent = a.as_of
      ? `Week-over-week checks need about two weeks of data ending on the "To" date (${a.as_of}). Pick a later date.`
      : 'There is no data to compare.';
    box.replaceChildren(h2, p);
  } else {
    h2.textContent = 'No service got worse this week';
    box.replaceChildren(h2, windowNote);
  }
  box.hidden = false;
}

function renderKpis(s) {
  $('kpi-error').textContent = pct(s.error_rate_pct);
  $('kpi-error-sub').textContent = `${fmtInt.format(s.total_errors)} errors / ${fmtInt.format(s.total_requests)} requests`;

  $('kpi-p95').textContent = ms(s.avg_p95_ms);
  $('kpi-p95-sub').textContent = `Mean of daily p95 over ${s.days} day${s.days === 1 ? '' : 's'}` +
    (s.p95_days_missing ? ` · ${s.p95_days_missing} day${s.p95_days_missing === 1 ? '' : 's'} with no p95 skipped` : '');

  $('kpi-cost').textContent = fmtUsd.format(s.total_cost_usd);
  $('kpi-cost-sub').textContent = s.total_requests > 0
    ? `${fmtUsd2.format((s.total_cost_usd / s.total_requests) * 1e6)} per 1M requests`
    : 'No requests in range';
}

function renderChart(days, service) {
  $('chart-scope').textContent = service ? `· ${service}` : '· all services';
  $('chart-note').textContent = service
    ? 'Gaps in the p95 line are days where the source data had no p95 value.'
    : 'With all services selected, p95 is the average of each service\'s daily p95, so slow services (e.g. reports) pull it up. Pick a service for its real latency.';

  if (typeof Chart === 'undefined') {
    showError('Chart library failed to load (no internet?). Numbers and table still work.');
    return;
  }
  const data = {
    labels: days.map((d) => d.date.slice(5)), // MM-DD is enough within one range
    datasets: [
      {
        label: 'Error rate (%)', data: days.map((d) => d.error_rate_pct), yAxisID: 'yErr',
        borderColor: '#b3261e', backgroundColor: '#b3261e', borderWidth: 2, pointRadius: 2, tension: 0.2,
      },
      {
        label: 'p95 latency (ms)', data: days.map((d) => d.avg_p95_ms), yAxisID: 'yP95',
        borderColor: '#2b5fab', backgroundColor: '#2b5fab', borderWidth: 2, pointRadius: 2, tension: 0.2,
        spanGaps: false,
      },
    ],
  };
  if (chart) {
    chart.data = data;
    chart.update();
    return;
  }
  chart = new Chart($('chart'), {
    type: 'line',
    data,
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { position: 'bottom' },
        tooltip: {
          callbacks: {
            label: (ctx) => ctx.dataset.yAxisID === 'yErr'
              ? ` Error rate: ${pct(ctx.parsed.y)}`
              : ` p95: ${ctx.parsed.y == null ? 'no data' : ms(ctx.parsed.y)}`,
          },
        },
      },
      scales: {
        yErr: { position: 'left', beginAtZero: true, title: { display: true, text: 'Error rate %' }, ticks: { callback: (v) => `${v}%` } },
        yP95: { position: 'right', beginAtZero: true, title: { display: true, text: 'p95 ms' }, grid: { drawOnChartArea: false } },
      },
    },
  });
}

function renderTable(services, selected) {
  els.tbody.replaceChildren(...services.map((s) => {
    const tr = document.createElement('tr');
    tr.tabIndex = 0;
    tr.dataset.service = s.service;
    if (s.service === selected) tr.classList.add('selected');
    const cells = [
      [s.service, ''],
      [pct(s.error_rate_pct), 'num'],
      [ms(s.avg_p95_ms), 'num'],
      [fmtInt.format(s.total_requests), 'num'],
      [fmtUsd.format(s.total_cost_usd), 'num'],
      [s.cost_per_million_usd == null ? '–' : fmtUsd2.format(s.cost_per_million_usd), 'num'],
      [noteFor(s), 'notes'],
    ];
    for (const [text, cls] of cells) {
      const td = document.createElement('td');
      td.textContent = text;
      if (cls) td.className = cls;
      tr.append(td);
    }
    return tr;
  }));
}

function noteFor(s) {
  const notes = s.flags.map((f) => FLAG_TEXT[f] || f);
  if (s.p95_days_missing) notes.push(`${s.p95_days_missing} day${s.p95_days_missing === 1 ? '' : 's'} missing p95`);
  return notes.join('; ');
}

function selectService(service) {
  els.service.value = els.service.value === service ? '' : service; // clicking the selected row clears it
  refresh();
}

async function loadIssues() {
  try {
    const { count, issues } = await api('issues');
    $('issues-count').textContent = count;
    $('issues-list').replaceChildren(...issues.map((i) => {
      const li = document.createElement('li');
      li.textContent = `${i.date} · ${i.service}: ${i.problem} → ${i.action}`;
      return li;
    }));
  } catch {
    $('issues-count').textContent = 'unavailable';
  }
}

async function init() {
  try {
    const { services, date_range } = await api('services');
    dateRange = date_range;
    for (const s of services) els.service.append(new Option(s, s));
    for (const input of [els.from, els.to]) {
      input.min = date_range.from;
      input.max = date_range.to;
    }
    // Start from the URL if it has filters, else the full range.
    const qs = new URLSearchParams(location.search);
    els.service.value = services.includes(qs.get('service')) ? qs.get('service') : '';
    els.from.value = qs.get('from') || date_range.from;
    els.to.value = qs.get('to') || date_range.to;
  } catch (err) {
    showError(`Could not load services: ${err.message}`);
    return;
  }

  els.form.addEventListener('change', refresh);
  els.form.addEventListener('submit', (e) => e.preventDefault());
  els.reset.addEventListener('click', () => {
    els.service.value = '';
    els.from.value = dateRange.from;
    els.to.value = dateRange.to;
    refresh();
  });
  els.tbody.addEventListener('click', (e) => {
    const tr = e.target.closest('tr');
    if (tr) selectService(tr.dataset.service);
  });
  els.tbody.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('tr')) {
      e.preventDefault();
      selectService(e.target.dataset.service);
    }
  });

  loadIssues();
  refresh();
}

init();
