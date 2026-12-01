# Service usage dashboard

The page an operations lead opens first each morning: 30 days of usage for 8 services, with the one thing that needs attention at the top.

![Dashboard](docs/dashboard.png)

## Run it

Needs Node.js 20 or later (developed and tested on Node 22).

```sh
npm install   # one dependency: express
npm start     # http://localhost:3000  (PORT=4000 npm start for another port)
npm test      # 36 tests, node:test, no extra packages
```

The charts load Chart.js from a CDN. Offline, everything else still works and the page says the charts couldn't load.

## What the page shows, and why

The ops lead has ten minutes, so the page goes from "what needs me" to detail:

1. **Banner: services getting worse.** Compares the last 7 days with the 7 before and flags any service whose error rate or p95 latency rose more than 50%. On this data it flags **search**: error rate 0.84% → 2.69%, p95 331 → 1,059 ms. Nothing else moved more than 11%.
2. **Three numbers for the current filter,** each with its week-over-week change (same windows as the banner) and a small daily line:
   - **Error rate** (errors ÷ requests). Rates, not counts, because weekend traffic is ~40% lower and raw error counts dip with it.
   - **Average p95 latency.** The mean of daily p95s, skipping days with no value.
   - **Total cost, with cost per 1M requests.** Total cost mostly follows traffic, so the change shown is cost per 1M requests: did the same work get more expensive?
3. **Two daily charts, error rate and p95,** with the compared week shaded. They're separate charts rather than one chart with two y-axes, which is hard to read.
4. **Services table, worst error rate first,** with "vs last week" changes and a small daily error-rate line per service. A search box filters it. Click a row to filter the whole page to that service.
5. **Data issues handled while loading.** The full cleaning log, so nothing is hidden.

Filters are a service dropdown, a from/to date range, and presets (last 7 days, last 14, all). They're kept in the URL, so a view can be bookmarked.

Changes are shown with an arrow as well as color: ▲ red is worse, ▼ green is better, → gray is within ±10%. Normal week-to-week noise here is up to about 10%, and coloring it would pull attention away from real problems.

## The data: what was wrong and what I did

241 rows, where 8 services × 30 days = 240 are expected. All handling is in [`src/clean.js`](src/clean.js), and every change is logged and served at `/api/issues`.

| Issue | Where | What I did |
|---|---|---|
| Exact duplicate row | payments-api, 10-12 | Dropped the second copy |
| `"Payments-API"` row | 10-19 | **Relabeled as web-gateway** (see below) |
| Missing day | web-gateway, 10-19 | Fixed by the relabel. Any other gap would be reported, not filled in |
| `p95_ms: null` | media-resize 10-05, auth-api 10-15 | Kept the row (its other numbers are fine). p95 stays null, is skipped in averages, and shows as a gap in the chart |
| Negative cost (−130.28) | search, 10-09 | Took the absolute value and flagged it. The amount matches search's usual $120–137/day, so it looks like a sign error |

**The "Payments-API" row is the interesting one.** The obvious fix, lowercasing the name, is wrong. payments-api already has its own row that day (95,398 requests, 183 ms). Merging would make that day's payments-api traffic about 7× too high. This row has 588,035 requests, 46 ms p95 and $147, which is far outside payments-api's normal range and inside web-gateway's. And web-gateway is the only service with no row on 10-19. So it's web-gateway's row with the wrong name.

The code doesn't hard-code that date. When two different rows claim the same service and day, it:

1. relabels a row only if it's outside its claimed service's normal range (min–max of that service's other days, ±25%) and inside exactly one service that is missing that day;
2. keeps exactly one of whatever is left, preferring the row that fits the normal range, so a service never loses a day.

Each relabel is logged with the ranges it was checked against.

Things I checked that were fine: field types (apart from the nulls), date format, errors never above requests, and each service always reporting the same region. The search spike in the last week is a real incident, not bad data, so it isn't filtered out.

## How "getting worse" works

In [`src/metrics.js`](src/metrics.js), `alerts()`:

- **Windows:** the 7 days ending on the "To" date versus the 7 days before.
- **Weekday matching:** each day is paired with the same weekday a week earlier, and a pair counts only if both days have data. With complete data this is a plain week-over-week comparison. It matters when days are missing: a week that lost some weekday rows would otherwise lean towards weekend numbers. A test shows a false +61% that this matching prevents.
- **Threshold:** a service is flagged if either metric rose more than 50%. It needs at least 5 matched days; otherwise it says there isn't enough history.

## API

| Endpoint | Returns |
|---|---|
| `GET /api/services` | Service names and the data's date range |
| `GET /api/summary?service=&from=&to=` | Totals, error rate, average p95, cost, and the week-over-week change as of `to` |
| `GET /api/daily?service=&from=&to=` | One point per day |
| `GET /api/by-service?from=&to=` | One row per service, worst error rate first, with its daily trend |
| `GET /api/alerts?to=` | The week-over-week check, with the numbers for every service |
| `GET /api/issues` | The cleaning log |

Bad input (unknown service, impossible date such as 2026-02-30, from after to) gets a 400 with a message. Unexpected errors get a JSON 500.

## Layout

```
server.js           loads and cleans the data once, starts the server
src/clean.js        raw rows → { rows, issues }  (pure, no I/O except loadAndClean)
src/metrics.js      filtering, totals, per-service stats, week-over-week, alerts  (pure)
src/app.js          Express routes and input checks
public/             index.html, app.js, query.js, style.css  (no framework, no build)
test/               clean, alerts, api, server, query tests
data/               service-usage.json, unchanged
```

## How I checked my work

- **Tests (36).** Each cleaning rule with small hand-made rows, plus an end-to-end test on the real file: 240 rows, 30 per service, the relabel, the cost fix. Also the alert logic (search flagged, ledger not, weekday matching, threshold edges), that the KPI changes match the banner's numbers, every endpoint, bad input, and the failure cases below.
- **Manual checks.** Started it with `npm start`, called each endpoint with curl, and checked the page in a headless browser in several states: all services, search only, a p95 gap, a reversed date range, and each banner state. After the UI changes, I drove the page through a script (search, no-match search, Escape, presets, row click on and off, reversed dates, Reset, the banner link) and checked each result and that the page logged no errors. That script isn't in the repo because it depends on a local browser path.
- **A self-review pass at the end** found four bugs, now fixed, each with a regression test:
  1. A busy port printed "Dashboard running" and then exited silently. Express 5 passes listen errors to the callback. It now fails with a clear message and exit code 1.
  2. Two different but plausible rows for one service and day (such as a corrected re-send) were **both** dropped, losing the day. Now one is kept and flagged.
  3. The page used `URLSearchParams.size`, which older browsers don't have, so filters were silently dropped there.
  4. `/api/alerts` crashed on an empty dataset, and unexpected errors returned an HTML stack trace instead of JSON.

  Along the way, tests also caught a loose date check: JavaScript's `Date.parse` accepts 2026-02-30.

## Known limitations

- **The relabel is a heuristic.** The ±25% band is a judgement call, and a service in an incident has a wider range, so it could wrongly "fit" a stray row.
- **A misspelled service name that doesn't clash** with a real one (say `serach`) becomes a new service. Its gaps are logged, but it isn't merged.
- **The 50% threshold is relative only.** A service at 0.10% errors going to 0.16% would be flagged.
- **The all-services p95 is an average of each service's p95,** not a true p95. The page says so under the chart.
- **The banner follows the "To" date but ignores "From".**
- **No automated tests for the page itself,** only for the query helper. The page was checked in a headless browser, by hand and with a one-off script.
- **The table's trend lines are scaled per row** (from zero to that service's own maximum). They show shape, not comparable heights; the numbers beside them carry the comparison.
- **A malformed data file stops startup** with a raw JSON parse error.
- **Search covers service names only,** not the data notes or the issues list.
- **Tests that use the real file** check facts about this dataset on purpose, so they'll need updating if the data changes.

## One thing I'd change

**Stop the dashboard from guessing.** Relabeling the "Payments-API" row is right for this file, but in a real system a dashboard quietly deciding which service a row belongs to is risky: the next guess could be wrong and nobody would notice. I'd move the check to where the data comes in. Reject rows whose service name isn't on a known list, or that clash with an existing row. Put them in a "needs review" queue that the page shows. And fix the producer that mislabeled the row. The dashboard should show bad data clearly, not repair it.

## How I built it

Built with **Claude Code** rather than Codex, using the workflow the brief describes. I asked for a plan first, then pushed back on it and directed each step: the stack, how each data issue should be handled (I chose to flip the negative cost's sign rather than drop it), weekday-aware alerts, and a final review of fragile and untested parts before fixing the worst four.

Time spent: 30 minutes
