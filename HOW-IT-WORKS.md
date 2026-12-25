# RS3 Flipping Tool: How the data and charts work

A plain, complete explanation of where every number comes from, what "instabuy" and "instasell" really mean, and how the price graph is drawn so it shows the correct data.

## 1. Where the data comes from

The tool uses three free, public sources. No account, no API key.

| Source | What it provides | Who calls it |
|---|---|---|
| `prices.runescape.wiki` (official Wiki Real-time Prices API) | Live prices, daily volume, buy limits, item names/icons, and price history | the page directly, or via the Vercel cache proxy |
| `api.weirdgloop.org` (Weird Gloop exchange) | Longer price history for the small expand-row chart | the page directly |
| Your Cloudflare worker (`marcosfazzi.workers.dev`) | 24h change, the market heating/index numbers, and Dump Alerts | the page directly |

### Load sequence

On first load the page makes two one-time calls to build the catalog:

- `GET /mapping` gives every tradeable item: name, icon, buy limit, high-alch value.
- `GET /volumes` gives daily trade volume per item.

Then it repeatedly calls `GET /latest`, the current price of every item. **This is the heartbeat and it refreshes every 6 seconds** (the ring countdown in the header).

`API = "https://prices.runescape.wiki/api/v2/rs"` in the code.

## 2. Instabuy vs instasell

The Wiki `/latest` endpoint returns two raw numbers per item: `high` and `low`. The tool relabels them to what they mean for you as a trader:

- **`high` = Instabuy.** The price the item most recently *sold to a buyer* for. It is what **you pay if you want the item right now**. It is the higher of the two.
- **`low` = Instasell.** The price the item most recently *got bought from a seller* for. It is what **you receive if you want to sell right now**. It is the lower of the two.

To flip profitably you do the patient opposite on both ends:

- **Buy** near the `low` (instasell) by placing a buy offer and waiting.
- **Sell** near the `high` (instabuy) by placing a sell offer and waiting.

The gap between them is your profit before tax.

## 3. The table math

Straight from the code (around line 1019 of `index.html`):

```
Margin  = high - low                         (raw gap, before tax)
Tax     = floor(high * 0.02) if high >= 50   (2% seller tax; sub-50gp items and bonds exempt)
Profit  = Margin - Tax                       (what you actually keep per item)
ROI     = Profit / low * 100                 (return on the gold you tie up)
```

Derived columns:

- **Potential profit** = Profit x buy limit (max profit in one 4-hour buy-limit window).
- **High alch profit** = item high-alch value - instasell price.
- **24h change** = taken from the worker when available, otherwise estimated from the last price the page saw.

### Trust signals

- **Tick flash:** when `high`, `low`, or profit changes between two 6-second refreshes, the cell flashes green or red so you see it move live. The previous values are kept in `PX_PREV`.
- **Low-confidence flag (warning icon):** shown when `volume < buy limit`, or `ROI > 60%`, or the last trade was over an hour ago (stale). A fat margin on a thin, stale item is usually a mirage, and this is the warning.

## 4. How the price graph shows the correct data

The big chart on an item's page is drawn by `buildChart()`. It does not use the live `/latest` numbers; it uses a separate **timeseries** feed so each point is a real historical average, not a single snapshot.

### Where the chart data comes from

- Endpoint: `prices.runescape.wiki/api/v2/rs/timeseries?id=<id>&lookback=<window>`.
- When the site is deployed it goes through `/api/ts` (a Vercel function in `api/ts.js`) which **caches each (id, window) pair at the edge for 5 minutes** (serving stale up to 30 min while it revalidates). Locally it hits the Wiki directly. This means repeat chart views are instant and the Wiki is not hammered once per browser.

### Each timeseries point carries four honest fields

```
avgHighPrice     -> the chart's Instabuy line (green)
avgLowPrice      -> the chart's Instasell line (red)
highPriceVolume  -> how many instabuys happened in that interval  (buy pressure)
lowPriceVolume   -> how many instasells happened in that interval (sell pressure)
```

The page maps them to `{t, high, low, bvol, svol, vol}` per point, where `vol = bvol + svol`.

### The range buttons

Each range button selects a Wiki `lookback` window, so the chart always requests the right resolution for the span you asked for:

| Button | lookback requested |
|---|---|
| 1W | `7d` |
| 1M | `30d` |
| 6M | `6m` |
| 1Y | `1y` |
| All | `1y` |

Each window is fetched once and cached in memory (`DET.series`), so switching back and forth is instant and does not refetch.

### Why the lines are correct and not misleading

`buildChart()` takes deliberate steps so the picture matches reality:

1. **Two separate lines, not one price.** Instabuy (green) and instasell (red) are drawn independently, so the real spread is visible at every point in time, the same spread you flip against.
2. **Correct vertical scale.** The y-axis min/max is computed from *both* lines combined (`highs.concat(lows)`), so neither line is clipped and both share one honest scale.
3. **Correct horizontal scale by real time.** X position is `(t - t0) / (t1 - t0)`, i.e. spaced by actual timestamps, not by index. Gaps in trading show as real gaps in time, not evenly-spread fake points.
4. **Carry-forward for empty intervals.** If an interval had no instabuy (or no instasell) trades, that field is `null`. Instead of dropping to zero (which would draw a false crash), the line carries the last known value forward, so a quiet period reads as a flat line, which is the truth.
5. **Volume bars underneath.** Each point also draws a grey bar scaled to its total volume, so you can tell a trusted, heavily-traded move from a thin one. A price line with no volume beneath it is not to be trusted.
6. **Hover crosshair** reads back the exact instabuy, instasell, and volume for the point under your cursor from the stored `DET.pts`/`DET.geo`, so the tooltip is the raw data, not an interpolation.

### Buy / sell pressure bar

Below the chart, `pressureHtml()` sums `highPriceVolume` vs `lowPriceVolume` across the whole shown window:

```
buy %  = total instabuy volume  / (instabuy + instasell volume)
sell % = the remainder
```

It reports "Buyers in control" / "Sellers in control" at 58% or more either way, otherwise "Fairly balanced". This tells you whether a price move is backed by real demand or real selling.

### The small charts elsewhere

- **Sparkline** in table rows: a tiny line of just `avgHighPrice` over the `7d` window, enough to show trend direction.
- **Expand-row mini chart:** pulls `api.weirdgloop.org/exchange/history/rs/last90d` for a quick 90-day price line with volume.
- **Stock Up range bar:** pulls the `6m` timeseries, sorts the highs and lows into a percentile band, and shows where today's price sits inside that 6-month low/high range.

## 5. One-line summary

Live table numbers come from the Wiki `/latest` feed every 6 seconds, where `high` is what you pay now (instabuy) and `low` is what you get now (instasell); the graph uses a separate cached timeseries feed that plots the historical `avgHighPrice` and `avgLowPrice` as two time-accurate lines with real volume bars, so what you see on the chart is the same spread and the same liquidity you are actually flipping against.
