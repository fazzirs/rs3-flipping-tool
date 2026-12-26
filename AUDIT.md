# RS3 Flipping Tool — Technical Audit & Status

Audited against the current implementation (not past assumptions). Much of the
"accuracy overhaul" was already built this cycle; this maps the assignment's 8
stages to what exists, what's partial, and what's a genuine gap, with severity.

## Architecture (as-is)
- **`index.html`** — single-page app, all UI + app logic inline. Runs from
  `file://` and on Vercel. Views: Best Flips, Flip Finder, Backtesting,
  Portfolio, My Trades, Alerts, High Alch, Decanting, Recipes, Dump/Pump Alerts,
  Stock Up, Market Overview, Market Activity, Top Items, Item detail.
- **`calc.js`** — pure, tested calculation core (classic script, Node-requireable).
- **`chartadv.js`** — Lightweight Charts v5 controller + IndexedDB history cache.
- **`vendor/lightweight-charts…`** — vendored charting lib (offline + Vercel, no build).
- **`api/ts.js`, `api/icon.js`** — Vercel edge-cached proxies.
- **`worker/`** — Cloudflare watcher: dumps/pumps, 24h change, market index, heating, news.
- **`tests/`** — 67 Node tests (`node --test`).

## Stage-by-stage status

| Stage | Area | Status | Notes |
|---|---|---|---|
| 1 | Repo audit | ✅ | this document |
| 2 | Price & profit accuracy | ✅ | verified RS3 tax (2% ≥50gp, **uncapped** — not OSRS's 5M); validation gate (inverted/missing/negative/future); independent per-side freshness + dots; theoretical vs conservative profit |
| 3 | Fill estimation + confidence | ⚠️ **partial** | quiet-side sizing + single liquidity factor done; **GAP: Conservative/Normal/Aggressive profiles**; confidence score done but factor set differs from spec |
| 4 | Best Flips | ✅ | quiet-side qty, slot allocation, anomaly filter (stale-outlier + inflated-sell), sorts/filters, High Volume preset, per-item explain |
| 5 | Historical charting | ⚠️ **partial** | Lightweight Charts: lines + candles (genuine OHLC only) + volume + crosshair + zoom/scroll + deep history to 2008 + IndexedDB cache done; **GAP: SMA/EMA/RSI/MACD indicators, custom date picker** |
| 6 | Backtesting | ✅ (lean) | look-ahead-safe spread + execution-aware sim, drawdown, win rate, per-item; **minor gap: explicit partial-fills / capital-locked modelling** |
| 7 | Refresh & reliability | ⚠️ **partial** | 6s latest loop + 2-min short-interval + edge/IndexedDB caches done; **GAP: visibility-aware polling, overlapping-request guard, timeouts+backoff on the main loops** |
| 8 | Security & testing | ✅ (mostly) | no secrets in frontend; 67 tests; cache-busting fixed; **minor: audit innerHTML sinks for untrusted strings (item names are from the Wiki, low risk)** |

## Confirmed-fixed this cycle (not re-introducing)
- Uncapped-tax correctness; inverted/stale junk excluded from the model.
- `openDetail` crash on items not in the live list.
- Stale-side over-filtering (staleness alone is normal; only flag stale **+** off-average).
- Row-divider misalignment (name cell was `display:flex`, forced back to `table-cell`).
- Stale asset caching on deploy (`vercel.json` revalidation).

## Genuine gaps, prioritised by the "accuracy first" mandate
1. **Fill-estimation profiles (Conservative / Normal / Aggressive)** — Stage 3, flagged "one of the most important". Adjust liquidity capture + a realistic-price haircut so *expected* profit ≠ *theoretical* profit. **(implementing first)**
2. **Refresh reliability** — Stage 7: guard overlapping refreshes, pause polling when the tab is hidden, add timeouts + backoff on API failure. Low-risk, high-reliability.
3. **Chart indicators** — Stage 5: SMA 20/50/200, EMA, RSI, MACD as optional overlays, computed from loaded history, gap-aware.
4. **Confidence factor alignment** — Stage 6: surface "margin reliability" and "historical consistency" explicitly (the backtest stability already exists per-item).
5. **Backtest partial-fills / capital-locked** — Stage 9 refinements.

## Known limitations (data, not code)
- Wiki timeseries caps ~154 days; deep history (Weird Gloop `/all`) is **daily single price** back to 2008 — no instabuy/instasell split or intraday beyond ~5 months. Charts label this.
- No live order book exists; all "fill" figures are estimates from recorded averages, never guarantees.
- Market activity week/month/day-of-week trends accrue over time (the API only exposes a trailing window).
