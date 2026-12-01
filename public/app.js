'use strict';

const $ = (id) => document.getElementById(id);
const els = {
  form: $('filters'), service: $('service'), from: $('from'), to: $('to'), reset: $('reset'),
  presets: document.querySelectorAll('.presets button'),
  error: $('error'), tbody: document.querySelector('#services-table tbody'), search: $('search'),
};

const fmtInt = new Intl.NumberFormat('en-US');
const fmtUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const fmtUsd2 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = (v) => (v == null ? '–' : `${v.toFixed(2)}%`);
const ms = (v) => (v == null ? '–' : `${fmtInt.format(Math.round(v))} ms`);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// Colors for canvas/SVG drawing (mirrors style.css). One data color, because
// every chart here shows a single series; red/green are kept for "worse/better".
const COLORS = { accent: '#257de0', accentWash: 'rgba(37, 125, 224, 0.10)', muted: '#a3a9b1', grid: '#e7e7e7', axis: '#c2c2c2', tick: '#666666', shade: '#f1f4f8', surface: '#ffffff' };

// A change of this size or less (in %, rounded) reads as "about the same":
// normal week-to-week noise here is up to ~10%, and coloring it would pull
// attention away from real problems.
const FLAT_PCT = 10;

const FLAG_TEXT = {
  service_relabeled: 'a row was relabeled from another service',
  cost_sign_flipped: 'a negative cost was made positive',
  errors_exceed_requests: 'errors exceeded requests on a day',
  conflicting_rows: 'two different rows for one day; one was kept',
};

const METRIC_TEXT = {
  error_rate_pct: { name: 'error rate', fmt: pct },
  p95_ms: { name: 'p95', fmt: ms },
  cost_per_million_usd: { name: 'cost per 1M requests', fmt: (v) => (v == null ? '–' : fmtUsd2.format(v)) },
};

let dateRange = { from: '', to: '' };
let charts = { error: null, p95: null };
let tableState = null; // last table data, so the search box can re-render without refetching
let requestId = 0; // so a slow, older response can't overwrite a newer one

async function api(path, params = {}) {
  const res = await fetch(`/api/${path}${toQueryString(params)}`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

function addDays(isoDate, n) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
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

// Mark the preset button that matches the current dates, if any.
function syncPresets() {
  for (const btn of els.presets) {
    const days = btn.dataset.days;
    const from = days === 'all' ? dateRange.from : addDays(dateRange.to, -(Number(days) - 1));
    btn.setAttribute('aria-pressed', String(els.to.value === dateRange.to && els.from.value === from));
  }
}

function showError(message) {
  els.error.textContent = message;
  els.error.hidden = !message;
}

// On an error, blank everything rather than leave numbers from the last good filter.
function clearView() {
  $('alerts').hidden = true;
  for (const key of ['error', 'p95', 'cost']) {
    $(`kpi-${key}`).textContent = '–';
    for (const part of ['delta', 'sub']) $(`kpi-${key}-${part}`).textContent = '';
    $(`kpi-${key}-spark`).replaceChildren();
  }
  for (const id of ['kpi-footnote', 'chart-scope-error', 'chart-scope-p95', 'chart-note', 'search-status']) $(id).textContent = '';
  for (const chart of Object.values(charts)) {
    if (!chart) continue;
    chart.data.labels = [];
    chart.data.datasets[0].data = [];
    chart.options.plugins.shade = {};
    chart.update();
  }
  tableState = null;
  els.tbody.replaceChildren();
}

async function refresh() {
  const id = ++requestId;
  const f = currentFilters();
  syncUrl(f);
  syncPresets();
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
    renderKpis(summary, daily.days);
    renderCharts(daily.days, f.service, summary.week_over_week.window);
    tableState = { services: services.services, selected: f.service, alerts: alertData };
    renderTable();
  } catch (err) {
    if (id === requestId) {
      showError(err.message);
      clearView();
    }
  }
}

// ---------- Banner ----------

// Services whose error rate or p95 rose >50% week over week, as of the "To"
// date. Built with DOM nodes so names are never parsed as HTML.
function renderAlerts(a) {
  const box = $('alerts');
  const h2 = document.createElement('h2');
  const windowNote = document.createElement('p');
  windowNote.className = 'window';
  if (a.window) {
    windowNote.textContent = `Last 7 days (${a.window.current.from} to ${a.window.current.to}) vs the 7 days before, ` +
      `matching each day to the same weekday. Flagged when error rate or p95 rose more than ${a.threshold_pct}%.`;
  }

  box.classList.toggle('has-alerts', a.alerts.length > 0);
  if (a.alerts.length) {
    h2.textContent = `${plural(a.alerts.length, 'service')} getting worse`;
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

// ---------- Change (delta) text ----------

// For every metric here, up is worse. Returns { text, cls } with an arrow, so
// the meaning never depends on color alone.
function describeChange(m) {
  if (!m || m.change_pct == null) return { arrow: '', text: 'n/a', cls: 'delta-none' };
  const c = Math.round(m.change_pct); // classify on the shown number so text and color agree
  const text = c === 0 ? '0%' : `${c > 0 ? '+' : ''}${c}%`;
  if (Math.abs(c) <= FLAT_PCT) return { arrow: '→', text, cls: 'delta-flat' };
  return c > 0 ? { arrow: '▲', text, cls: 'delta-bad' } : { arrow: '▼', text, cls: 'delta-good' };
}

function setDelta(el, m, prefix = '') {
  if (!m) {
    el.className = 'kpi-delta delta-none';
    el.textContent = 'No week-over-week comparison';
    return;
  }
  const d = describeChange(m);
  const fmt = (METRIC_TEXT[m.metric] || { fmt: String }).fmt;
  const word = d.cls === 'delta-flat' ? 'about the same' : d.cls === 'delta-bad' ? 'worse' : 'better';
  el.className = `kpi-delta ${d.cls}`;
  el.textContent = `${d.arrow} ${d.text} vs previous 7 days`;
  el.title = `${prefix}${fmt(m.previous)} → ${fmt(m.current)} (${word})`;
}

// ---------- KPI tiles ----------

function renderKpis(s, days) {
  const wow = s.week_over_week;
  const metric = (name) => (wow.enough_data ? wow.metrics.find((m) => m.metric === name) : null);
  const highlightFrom = wow.window ? wow.window.current.from : null;
  const size = (id) => ({ width: $(id).clientWidth || 220, height: 36 });

  $('kpi-error').textContent = pct(s.error_rate_pct);
  setDelta($('kpi-error-delta'), metric('error_rate_pct'));
  $('kpi-error-sub').textContent = `${fmtInt.format(s.total_errors)} errors / ${fmtInt.format(s.total_requests)} requests`;
  $('kpi-error-spark').replaceChildren(sparkline(days, 'error_rate_pct', highlightFrom, 'Daily error rate', pct, size('kpi-error-spark')));

  $('kpi-p95').textContent = ms(s.avg_p95_ms);
  setDelta($('kpi-p95-delta'), metric('p95_ms'));
  $('kpi-p95-sub').textContent = `Mean of daily p95 over ${plural(s.days, 'day')}` +
    (s.p95_days_missing ? ` · ${plural(s.p95_days_missing, 'day')} with no p95 skipped` : '');
  $('kpi-p95-spark').replaceChildren(sparkline(days, 'avg_p95_ms', highlightFrom, 'Daily p95', ms, size('kpi-p95-spark')));

  $('kpi-cost').textContent = fmtUsd.format(s.total_cost_usd);
  setDelta($('kpi-cost-delta'), metric('cost_per_million_usd'), 'Cost per 1M requests: ');
  $('kpi-cost-sub').textContent = s.cost_per_million_usd == null
    ? 'No requests in range'
    : `${fmtUsd2.format(s.cost_per_million_usd)} per 1M requests (change is per 1M)`;
  $('kpi-cost-spark').replaceChildren(sparkline(days, 'cost_usd', highlightFrom, 'Daily cost', (v) => fmtUsd.format(v), size('kpi-cost-spark')));

  $('kpi-footnote').textContent = wow.enough_data
    ? `Big numbers cover the selected dates. Changes compare the last 7 days (${wow.window.current.from} to ${wow.window.current.to}) with the 7 before, the same windows as the banner; that week is drawn in blue in the small lines.`
    : 'Big numbers cover the selected dates. No week-over-week change: there is not enough history before the "To" date.';
}

// ---------- Sparklines (inline SVG) ----------

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(name, attrs) {
  const el = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

// A small line of one field over the days given. Days on or after
// `highlightFrom` are drawn in the accent color, earlier days in gray. Null
// values leave a gap. Each sparkline has its own y-scale: it shows shape.
function sparkline(days, field, highlightFrom, label, fmt, { width = 220, height = 36 } = {}) {
  width = Math.max(80, Math.round(width));
  const pad = 4;
  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img' });
  const values = days.map((d) => d[field]);
  const present = values.filter((v) => typeof v === 'number');
  const first = present[0];
  const last = present.at(-1);
  svg.setAttribute('aria-label', present.length
    ? `${label}, ${days[0].date} to ${days.at(-1).date}: from ${fmt(first)} to ${fmt(last)}`
    : `${label}: no data`);
  const title = svgEl('title', {});
  title.textContent = svg.getAttribute('aria-label');
  svg.append(title);
  if (present.length < 2) return svg;

  // Zero-based, so day-to-day noise on a low, steady value doesn't look like
  // a big swing next to a real rise.
  const min = Math.min(0, ...present);
  const max = Math.max(...present);
  const x = (i) => pad + (i * (width - 2 * pad)) / Math.max(1, days.length - 1);
  const y = (v) => (max === min ? height / 2 : height - pad - ((v - min) / (max - min)) * (height - 2 * pad));

  // Split into runs of consecutive non-null points with the same color. An
  // accent run starts at the previous point so the line stays connected.
  const runs = [];
  let run = null;
  values.forEach((v, i) => {
    if (typeof v !== 'number') { run = null; return; }
    const hot = highlightFrom != null && days[i].date >= highlightFrom;
    const point = `${x(i).toFixed(1)},${y(v).toFixed(1)}`;
    if (!run || run.hot !== hot) {
      const startWith = run ? [run.points.at(-1)] : [];
      run = { hot, points: [...startWith, point] };
      runs.push(run);
    } else {
      run.points.push(point);
    }
  });
  for (const r of runs) {
    if (r.points.length < 2) continue;
    svg.append(svgEl('polyline', {
      points: r.points.join(' '), fill: 'none', stroke: r.hot ? COLORS.accent : COLORS.muted,
      'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round',
    }));
  }
  const lastIdx = values.findLastIndex((v) => typeof v === 'number');
  svg.append(svgEl('circle', {
    cx: x(lastIdx), cy: y(values[lastIdx]), r: 3.5,
    fill: highlightFrom != null && days[lastIdx].date >= highlightFrom ? COLORS.accent : COLORS.muted,
    stroke: COLORS.surface, 'stroke-width': 2,
  }));
  return svg;
}

// ---------- Charts (Chart.js) ----------

// Shades the 7-day window the banner compares, behind the line.
const shadePlugin = {
  id: 'shade',
  beforeDatasetsDraw(chart, args, opts) {
    if (opts.from == null || opts.to == null) return;
    const { ctx, chartArea, scales: { x } } = chart;
    const step = chart.data.labels.length > 1 ? (x.getPixelForValue(1) - x.getPixelForValue(0)) / 2 : 0;
    const left = Math.max(chartArea.left, x.getPixelForValue(opts.from) - step);
    const right = Math.min(chartArea.right, x.getPixelForValue(opts.to) + step);
    ctx.save();
    ctx.fillStyle = COLORS.shade;
    ctx.fillRect(left, chartArea.top, right - left, chartArea.bottom - chartArea.top);
    ctx.fillStyle = COLORS.tick;
    ctx.font = '11px system-ui, -apple-system, "Segoe UI", sans-serif';
    ctx.textBaseline = 'top';
    ctx.fillText('last 7 days', left + 4, chartArea.top + 4);
    ctx.restore();
  },
};

// A thin vertical line at the hovered day.
const crosshairPlugin = {
  id: 'crosshair',
  afterDatasetsDraw(chart) {
    const active = chart.tooltip && chart.tooltip.getActiveElements();
    if (!active || !active.length) return;
    const { ctx, chartArea } = chart;
    const xPos = active[0].element.x;
    ctx.save();
    ctx.strokeStyle = COLORS.axis;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(xPos, chartArea.top);
    ctx.lineTo(xPos, chartArea.bottom);
    ctx.stroke();
    ctx.restore();
  },
};

function makeChart(canvas, fmtValue, tickFmt) {
  return new Chart(canvas, {
    type: 'line',
    data: { labels: [], datasets: [{ data: [] }] },
    plugins: [shadePlugin, crosshairPlugin],
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: 'index', intersect: false },
      elements: {
        line: { borderColor: COLORS.accent, borderWidth: 2, backgroundColor: COLORS.accentWash, fill: 'origin', tension: 0, borderJoinStyle: 'round', borderCapStyle: 'round' },
        point: {
          // Only the latest day gets a dot; every day shows one on hover.
          radius: (ctx) => (ctx.dataIndex === ctx.dataset.data.length - 1 ? 4 : 0),
          hoverRadius: 5, hitRadius: 12,
          backgroundColor: COLORS.accent, borderColor: COLORS.surface, borderWidth: 2, hoverBorderWidth: 2,
        },
      },
      spanGaps: false,
      plugins: {
        legend: { display: false }, // one series per chart: the title names it
        shade: {},
        tooltip: {
          displayColors: false,
          callbacks: {
            title: (items) => items[0].label,
            label: (ctx) => (ctx.parsed.y == null ? 'no data' : fmtValue(ctx.parsed.y)),
          },
        },
      },
      scales: {
        x: {
          grid: { display: false },
          border: { color: COLORS.axis },
          ticks: {
            color: COLORS.tick, maxRotation: 0, autoSkip: true, maxTicksLimit: 8,
            callback(value) { return this.getLabelForValue(value).slice(5); }, // MM-DD
          },
        },
        y: {
          beginAtZero: true,
          grid: { color: COLORS.grid },
          border: { display: false },
          ticks: { color: COLORS.tick, maxTicksLimit: 5, callback: tickFmt },
        },
      },
    },
  });
}

function renderCharts(days, service, window) {
  const scope = service ? `· ${service}` : '· all services';
  $('chart-scope-error').textContent = scope;
  $('chart-scope-p95').textContent = scope;

  const notes = [];
  if (!service) notes.push('With all services selected, p95 is the average of each service\'s daily p95, so slow services (e.g. reports) pull it up. Pick a service for its real latency.');
  if (days.some((d) => d.avg_p95_ms == null)) notes.push('Gaps in the p95 line are days where the source data had no p95 value.');

  if (typeof Chart === 'undefined') {
    notes.unshift('Charts unavailable: the chart library did not load (offline?). The numbers and table above and below still work.');
    $('chart-note').textContent = notes.join(' ');
    return;
  }

  // Shade the compared week if it falls inside the dates shown.
  let shade = {};
  if (window) {
    const from = days.findIndex((d) => d.date >= window.current.from);
    const to = days.findLastIndex((d) => d.date <= window.current.to);
    if (from !== -1 && to !== -1 && from <= to) {
      shade = { from, to };
      notes.push('The shaded week is the one compared in the banner.');
    }
  }
  $('chart-note').textContent = notes.join(' ');

  if (!charts.error) charts.error = makeChart($('chart-error'), pct, (v) => `${v}%`);
  if (!charts.p95) charts.p95 = makeChart($('chart-p95'), ms, (v) => fmtInt.format(v));

  const labels = days.map((d) => d.date);
  for (const [chart, field] of [[charts.error, 'error_rate_pct'], [charts.p95, 'avg_p95_ms']]) {
    chart.data.labels = labels;
    chart.data.datasets[0].data = days.map((d) => d[field]);
    chart.options.plugins.shade = shade;
    chart.update();
  }
}

// ---------- Services table ----------

function changeCell(m, flagged) {
  const td = document.createElement('td');
  td.className = 'num change';
  const d = describeChange(m);
  td.classList.add(d.cls);
  td.textContent = d.arrow ? `${d.arrow} ${d.text}` : d.text;
  if (m && m.change_pct != null) {
    const fmt = METRIC_TEXT[m.metric].fmt;
    td.title = `${fmt(m.previous)} → ${fmt(m.current)}${flagged ? ' (flagged: rose more than 50%)' : ''}`;
  }
  return td;
}

function textCell(text, cls) {
  const td = document.createElement('td');
  td.textContent = text;
  if (cls) td.className = cls;
  return td;
}

// Service name with the search match highlighted (DOM nodes, never innerHTML).
function nameCell(name, query) {
  const td = document.createElement('td');
  td.className = 'service';
  const at = query ? name.toLowerCase().indexOf(query) : -1;
  if (at === -1) {
    td.textContent = name;
  } else {
    const mark = document.createElement('mark');
    mark.textContent = name.slice(at, at + query.length);
    td.append(name.slice(0, at), mark, name.slice(at + query.length));
  }
  return td;
}

function renderTable() {
  if (!tableState) return;
  const { services, selected, alerts } = tableState;
  const query = els.search.value.trim().toLowerCase();
  const checked = new Map(alerts.checked.map((c) => [c.service, c]));
  const highlightFrom = alerts.window ? alerts.window.current.from : null;
  const shown = services.filter((s) => !query || s.service.toLowerCase().includes(query));

  els.tbody.replaceChildren(...shown.map((s) => {
    const c = checked.get(s.service);
    const metric = (name) => (c && c.enough_data ? c.metrics.find((m) => m.metric === name) : null);
    const errM = metric('error_rate_pct');
    const p95M = metric('p95_ms');

    const tr = document.createElement('tr');
    tr.tabIndex = 0;
    tr.dataset.service = s.service;
    if (s.service === selected) tr.classList.add('selected');
    if (c && c.flagged) tr.classList.add('flagged');

    const sparkTd = document.createElement('td');
    sparkTd.className = 'spark';
    sparkTd.append(sparkline(s.trend, 'error_rate_pct', highlightFrom, `${s.service} daily error rate`, pct, { width: 110, height: 26 }));

    tr.append(
      nameCell(s.service, query),
      textCell(pct(s.error_rate_pct), 'num'),
      changeCell(errM, errM && errM.flagged),
      sparkTd,
      textCell(ms(s.avg_p95_ms), 'num'),
      changeCell(p95M, p95M && p95M.flagged),
      textCell(fmtInt.format(s.total_requests), 'num'),
      textCell(fmtUsd.format(s.total_cost_usd), 'num'),
      textCell(s.cost_per_million_usd == null ? '–' : fmtUsd2.format(s.cost_per_million_usd), 'num'),
      textCell(noteFor(s), 'notes'),
    );
    return tr;
  }));

  $('search-status').textContent = !query
    ? ''
    : shown.length
      ? `Showing ${shown.length} of ${plural(services.length, 'service')} matching "${els.search.value.trim()}".`
      : `No services match "${els.search.value.trim()}".`;
}

function noteFor(s) {
  const notes = s.flags.map((f) => FLAG_TEXT[f] || f);
  if (s.p95_days_missing) notes.push(`${plural(s.p95_days_missing, 'day')} missing p95`);
  return notes.join('; ');
}

function selectService(service) {
  els.service.value = els.service.value === service ? '' : service; // clicking the selected row clears it
  refresh();
}

// ---------- Issues list ----------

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

// ---------- Start ----------

async function init() {
  try {
    const { services, date_range } = await api('services');
    dateRange = date_range;
    $('data-note').textContent = date_range.from
      ? `${plural(services.length, 'service')} · ${date_range.from} to ${date_range.to}`
      : 'No data loaded';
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
    els.search.value = '';
    refresh();
  });
  for (const btn of els.presets) {
    btn.addEventListener('click', () => {
      const days = btn.dataset.days;
      els.to.value = dateRange.to;
      els.from.value = days === 'all' ? dateRange.from : addDays(dateRange.to, -(Number(days) - 1));
      refresh();
    });
  }
  els.search.addEventListener('input', renderTable);
  els.search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { els.search.value = ''; renderTable(); }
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
