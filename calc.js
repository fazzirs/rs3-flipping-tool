/* ============================================================================
 * calc.js  —  RS3 Flipping Tool: pure, tested calculation core (Phase 1)
 *
 * Loaded by index.html as a CLASSIC script (works over file:// and on Vercel)
 * and required by Node for automated tests. NO DOM, NO fetch, NO globals beyond
 * the explicit exports below. Everything here is a pure function so it can be
 * tested independently of the UI, per the project's accuracy mandate.
 *
 * Every market-data assumption in this file was verified against the live
 * RuneScape Wiki Real-time Prices API (prices.runescape.wiki/api/v2/rs) and the
 * RS3 wiki, NOT copied from OSRS. Notable verified facts:
 *   - RS3 GE tax: 2% of the sale price, only on items sold for >= 50 gp,
 *     since 2023-01-09. RS3 has NO documented per-item tax cap (OSRS caps at
 *     5,000,000 gp/item; RS3 does not — do not add that cap here).
 *   - /latest gives high/low = last RECORDED transaction prices (not a live
 *     order book) with independent highTime/lowTime timestamps.
 *   - /5m, /1h, /24h each return the WHOLE market keyed by id, each item as
 *     {avgHighPrice, highPriceVolume, avgLowPrice, lowPriceVolume}. A null avg
 *     with 0 volume means "no trades in that window", NOT a price of zero.
 * ========================================================================== */
(function (root) {
  "use strict";

  /* ---- Verified GE tax rules (RS3) ------------------------------------- */
  var TAX = {
    rate: 0.02,        // 2% of sale price
    minPrice: 50,      // items sold under this are exempt
    cap: Infinity      // RS3 has NO per-item cap (OSRS = 5_000_000; not RS3)
  };

  /* Items fully exempt from the RS3 GE 2% tax, beyond the <50gp rule.
   * Verified against the RS3 wiki: bonds are exempt. Configurable (a Set) so new
   * exemptions can be added without touching the tax maths. */
  var EXEMPT_ITEM_IDS = new Set([29492]); // Bond
  function isTaxExempt(id) { return EXEMPT_ITEM_IDS.has(+id); }

  /* Tax withheld by the GE when SELLING one item at `sellPrice`.
   * `opts.exempt` (bool) lets a caller mark a known-exempt item (e.g. a bond)
   * without this module guessing at the exempt list — exemptions beyond the
   * <50gp rule are passed in by the caller, never assumed here. */
  function geTax(sellPrice, opts) {
    opts = opts || {};
    if (opts.exempt) return 0;
    if (!isFinite(sellPrice) || sellPrice < TAX.minPrice) return 0;
    return Math.min(TAX.cap, Math.floor(sellPrice * TAX.rate));
  }

  /* Theoretical per-item flip economics from the current observed spread.
   * buy = instasell (low, what you pay), sell = instabuy (high, what you get).
   * This is the MAXIMUM theoretical case; conservative/historical estimates
   * live in the Phase 2 engine. Returns nulls if inputs are not usable. */
  function theoreticalFlip(buy, sell, opts) {
    if (!isFinite(buy) || !isFinite(sell) || buy <= 0 || sell <= 0) {
      return { margin: null, tax: null, profit: null, roi: null };
    }
    var margin = sell - buy;
    var tax = geTax(sell, opts);
    var profit = margin - tax;
    var roi = buy > 0 ? (profit / buy) * 100 : null;
    return { margin: margin, tax: tax, profit: profit, roi: roi };
  }

  /* ---- Price freshness (independent per side) -------------------------- *
   * Thresholds are in SECONDS and fully configurable. A reading is classified
   * by how long ago its transaction was recorded. "unknown" is returned when a
   * timestamp is missing/invalid — distinct from "very stale". rank is 0 (best)
   * .. 4 (worst), 5 = unknown, usable for scoring/penalties. */
  var FRESHNESS_DEFAULTS = {
    veryFresh: 60,     // < 1 min
    fresh: 300,        // 1–5 min
    aging: 900,        // 5–15 min
    stale: 3600        // 15–60 min; older than this = very stale
  };

  function freshnessOf(ageSeconds, thresholds) {
    var t = thresholds || FRESHNESS_DEFAULTS;
    if (ageSeconds == null || !isFinite(ageSeconds) || ageSeconds < 0) {
      return { label: "unknown", rank: 5 };
    }
    if (ageSeconds < t.veryFresh) return { label: "very fresh", rank: 0 };
    if (ageSeconds < t.fresh)     return { label: "fresh", rank: 1 };
    if (ageSeconds < t.aging)     return { label: "aging", rank: 2 };
    if (ageSeconds < t.stale)     return { label: "stale", rank: 3 };
    return { label: "very stale", rank: 4 };
  }

  /* Freshness for both sides of one item at once.
   * nowSec = current unix seconds; highTime/lowTime from /latest. */
  function itemFreshness(highTime, lowTime, nowSec, thresholds) {
    var ageHigh = (highTime > 0) ? (nowSec - highTime) : null;
    var ageLow = (lowTime > 0) ? (nowSec - lowTime) : null;
    var fh = freshnessOf(ageHigh, thresholds);
    var fl = freshnessOf(ageLow, thresholds);
    return {
      instabuy: { ageSeconds: ageHigh, label: fh.label, rank: fh.rank },
      instasell: { ageSeconds: ageLow, label: fl.label, rank: fl.rank },
      // worst of the two sides — a flip needs BOTH sides fresh to be trusted
      worstRank: Math.max(fh.rank, fl.rank)
    };
  }

  /* ---- Validation ------------------------------------------------------ *
   * Screens a raw /latest record before it may enter any analysis. Returns
   * { ok, usable, flags[], high, low, highTime, lowTime }.
   *  - ok:     record is structurally sound (no impossible/contradictory data)
   *  - usable: ok AND has both a high and a low we can compute a spread from
   * Missing (null) is tracked separately from zero — we never coerce a missing
   * price to 0. Flags explain exactly what was wrong. nowSec optional (enables
   * future-timestamp detection with a small clock-skew allowance). */
  function validateLatest(rec, nowSec, skewSec) {
    var flags = [];
    if (!rec || typeof rec !== "object") {
      return { ok: false, usable: false, flags: ["no-record"], high: null, low: null, highTime: null, lowTime: null };
    }
    var high = (rec.high == null) ? null : rec.high;
    var low = (rec.low == null) ? null : rec.low;
    var highTime = (rec.highTime == null) ? null : rec.highTime;
    var lowTime = (rec.lowTime == null) ? null : rec.lowTime;
    var skew = (skewSec == null) ? 120 : skewSec;

    if (high == null) flags.push("missing-high");
    if (low == null) flags.push("missing-low");

    if (high != null && (typeof high !== "number" || !isFinite(high))) flags.push("invalid-high");
    if (low != null && (typeof low !== "number" || !isFinite(low))) flags.push("invalid-low");

    if (high != null && high < 0) flags.push("negative-high");
    if (low != null && low < 0) flags.push("negative-low");
    if (high === 0) flags.push("zero-high");
    if (low === 0) flags.push("zero-low");

    // inverted book: instabuy below instasell — impossible to profit, usually
    // one stale side. Flag so it can't masquerade as a (negative) margin.
    if (typeof high === "number" && typeof low === "number" && isFinite(high) && isFinite(low) && high < low) {
      flags.push("inverted-spread");
    }

    // timestamp sanity
    if (highTime != null && (!isFinite(highTime) || highTime <= 0)) flags.push("invalid-highTime");
    if (lowTime != null && (!isFinite(lowTime) || lowTime <= 0)) flags.push("invalid-lowTime");
    if (nowSec != null) {
      if (highTime > nowSec + skew) flags.push("future-highTime");
      if (lowTime > nowSec + skew) flags.push("future-lowTime");
    }

    var hardBad = flags.some(function (f) {
      return f === "invalid-high" || f === "invalid-low" || f === "negative-high" ||
             f === "negative-low" || f === "inverted-spread" ||
             f === "invalid-highTime" || f === "invalid-lowTime" ||
             f === "future-highTime" || f === "future-lowTime";
    });
    var haveBoth = (high != null && high > 0 && low != null && low > 0);

    return {
      ok: !hardBad,
      usable: !hardBad && haveBoth,
      flags: flags,
      high: high, low: low, highTime: highTime, lowTime: lowTime
    };
  }

  /* ---- Short-interval activity (from /5m, /1h, /24h) ------------------- *
   * Each arg is one item's record from the matching whole-market endpoint,
   * shape {avgHighPrice, highPriceVolume, avgLowPrice, lowPriceVolume}, or null
   * if that item had no entry. dailyVol is the item's /volumes figure.
   *
   * Returns real, labelled activity signals — never fabricates. A null interval
   * means "no data for that window", kept distinct from zero volume. */
  function num(v) { return (typeof v === "number" && isFinite(v)) ? v : 0; }

  function intervalVol(rec) {
    if (!rec) return null;                 // no data (distinct from zero)
    return num(rec.highPriceVolume) + num(rec.lowPriceVolume);
  }

  /* Buy/sell pressure over one interval: share of volume that was instabuys.
   * Returns null when there's no volume to measure. */
  function pressure(rec) {
    if (!rec) return null;
    var b = num(rec.highPriceVolume), s = num(rec.lowPriceVolume), tot = b + s;
    if (tot <= 0) return null;
    return { buys: b, sells: s, buyShare: b / tot, sellShare: s / tot };
  }

  /* Volume acceleration: is the item trading FASTER now than its daily norm?
   * Compares the last-hour trade RATE (per hour) to the 24h average rate
   * (per hour). >1 accelerating, <1 slowing. Returns null if data is missing.
   * Uses the /1h and /24h whole-market aggregates, not the raw daily total. */
  function volumeAcceleration(h1, h24) {
    var recent = intervalVol(h1);          // trades in the last hour
    var dayTot = intervalVol(h24);         // trades in the last 24h
    if (recent == null || dayTot == null || dayTot <= 0) return null;
    var avgHourly = dayTot / 24;
    if (avgHourly <= 0) return null;
    return recent / avgHourly;
  }

  /* One bundle of honest activity signals for an item. */
  function activitySignals(m5, h1, h24, dailyVol) {
    var accel = volumeAcceleration(h1, h24);
    return {
      vol5m: intervalVol(m5),
      vol1h: intervalVol(h1),
      vol24h: intervalVol(h24),
      dailyVol: (dailyVol == null) ? null : num(dailyVol),
      pressure1h: pressure(h1),
      acceleration: accel,
      // a spike is strong, confirmed acceleration on real recent volume
      spiking: (accel != null && accel >= 3 && intervalVol(h1) >= 30)
    };
  }

  /* ==========================================================================
   * PHASE 2 — analysis engine (conservative profit, capital efficiency,
   * confidence score, risk detection). All pure, all explained, all tested.
   *
   * Design rules honoured here:
   *  - Theoretical profit is the ceiling; conservative profit is what we lead
   *    with. Every haircut/assumption is returned so the UI can show it.
   *  - Nothing is fabricated. When an input needed for a factor is unknown
   *    (e.g. historical stability before Phase 3), that factor is marked
   *    `known:false` and scored NEUTRAL (0.5), never invented as good or bad.
   *  - Confidence is NOT a probability of a successful trade. It's a 0–100
   *    quality score. A calibrated probability only ships once Phase 6 has
   *    real outcomes to calibrate against.
   * ======================================================================= */

  /* clamp helper */
  function clamp01(x) { return x < 0 ? 0 : x > 1 ? 1 : x; }

  /* ---- Conservative profit --------------------------------------------- *
   * You rarely capture the full observed spread: you must out-bid other
   * buyers (pay a touch above `low`) and under-cut other sellers (accept a
   * touch below `high`), and a stale/volatile price may have moved against
   * you. We shave each side by a haircut that GROWS with staleness and
   * volatility, then recompute profit (tax on the conservative sell price).
   * Everything assumed is returned in `.assumptions`.
   *
   *   ctx = {
   *     buy, sell,                      // low / high from /latest (required)
   *     worstFreshRank,                 // 0..5 from itemFreshness (optional)
   *     volatility,                     // 0..1, hist. price volatility (optional)
   *     baseHaircut,                    // per-side floor haircut (default 0.01)
   *     exempt                          // tax exemption passthrough
   *   }
   */
  function conservativeFlip(ctx) {
    ctx = ctx || {};
    var buy = ctx.buy, sell = ctx.sell;
    if (!isFinite(buy) || !isFinite(sell) || buy <= 0 || sell <= 0) {
      return { profit: null, roi: null, buyAt: null, sellAt: null, assumptions: null };
    }
    var base = (ctx.baseHaircut == null) ? 0.01 : ctx.baseHaircut; // 1% each side floor
    // staleness adds up to +4% per side (rank 4), unknown side treated as rank 4
    var rank = (ctx.worstFreshRank == null) ? 4 : Math.min(4, ctx.worstFreshRank);
    var staleAdd = (rank / 4) * 0.04;
    // volatility adds up to +5% per side
    var volAdd = (ctx.volatility == null ? 0 : clamp01(ctx.volatility)) * 0.05;
    var haircut = base + staleAdd + volAdd;               // per side
    var buyAt = Math.round(buy * (1 + haircut));           // we pay a bit more
    var sellAt = Math.round(sell * (1 - haircut));         // we get a bit less
    var tax = geTax(sellAt, { exempt: ctx.exempt });
    var profit = (sellAt - buyAt) - tax;
    var roi = buyAt > 0 ? (profit / buyAt) * 100 : null;
    return {
      profit: profit, roi: roi, buyAt: buyAt, sellAt: sellAt, tax: tax,
      assumptions: { perSideHaircut: +haircut.toFixed(4), base: base, staleAdd: +staleAdd.toFixed(4), volAdd: +volAdd.toFixed(4), freshRank: rank }
    };
  }

  /* ---- Capital efficiency --------------------------------------------- *
   * Practical quantity is limited by the 4h buy limit AND how much actually
   * trades in your holding window — never assume the whole buy limit fills
   * instantly. profitPer1M lets you compare flips of very different prices.
   *   ctx = { buyAt, profitPerItem, buyLimit, dailyVol, holdHours(=4), capital(optional) }
   */
  function capitalEfficiency(ctx) {
    ctx = ctx || {};
    var buyAt = ctx.buyAt, ppi = ctx.profitPerItem;
    if (!isFinite(buyAt) || buyAt <= 0 || !isFinite(ppi)) {
      return { practicalQty: 0, capitalNeeded: 0, expectedProfit: 0, profitPer1M: 0 };
    }
    var hold = (ctx.holdHours == null) ? 4 : ctx.holdHours;
    var limCap = (ctx.buyLimit && ctx.buyLimit > 0) ? ctx.buyLimit : Infinity;
    // how many realistically trade in the holding window (your slice of market flow)
    var flowCap = (ctx.dailyVol && ctx.dailyVol > 0) ? Math.floor(ctx.dailyVol * (hold / 24)) : Infinity;
    var qty = Math.min(limCap, flowCap);
    if (!isFinite(qty)) qty = (limCap !== Infinity ? limCap : 0); // no volume info -> fall back to limit only
    if (ctx.capital && ctx.capital > 0) qty = Math.min(qty, Math.floor(ctx.capital / buyAt));
    qty = Math.max(0, qty);
    var capitalNeeded = qty * buyAt;
    var expectedProfit = qty * ppi;
    var profitPer1M = buyAt > 0 ? (ppi / buyAt) * 1e6 : 0; // profit if you put 1M gp into this flip
    return { practicalQty: qty, capitalNeeded: capitalNeeded, expectedProfit: expectedProfit, profitPer1M: Math.round(profitPer1M) };
  }

  /* ==========================================================================
   * RS3.EXCHANGE-STYLE SIZING  —  the core methodology (Phase 2 of the RS3X plan)
   *
   * Confirmed from rs3.exchange: suggested quantity is capped by THREE limits —
   * the item's 4h buy limit, your capital per offer, and HALF of the QUIETER
   * side's volume during your chosen fill window. "Quieter side" because your
   * BUY offer fills from instasell flow (lowPriceVolume) and your SELL offer
   * from instabuy flow (highPriceVolume); you're limited by whichever is thinner.
   *
   * Volume source per window (rs3.exchange counts trades every 5 min):
   *   <= 5 min  -> the /5m aggregate IS that window (scaled if <5)
   *   otherwise -> the /1h aggregate as a per-minute rate, scaled to the window
   * Each interval arg is one item's {avgHighPrice,highPriceVolume,avgLowPrice,
   * lowPriceVolume} or null. Returns null when there's no volume data at all —
   * never fabricates flow.
   * ======================================================================= */
  var FILL_WINDOWS = [5, 15, 30, 60, 240]; // minutes: 5m, 15m, 30m, 1h, 4h
  var DEFAULT_LIQUIDITY_FACTOR = 0.5;      // rs3.exchange's 50% of the quieter side

  /* Fill-estimation profiles — how much of the market you assume you capture and
   * how much to shave prices for realistic (not theoretical) fills. These are
   * configurable ASSUMPTIONS for testing, NOT measured probabilities.
   *   liqFactor: share of the quieter side's volume you assume you can take
   *   haircut:   per-side base price shave (on top of staleness/volatility) so
   *              EXPECTED profit sits below the theoretical full-spread figure
   *   fillMult:  multiplier applied to estimated fill time (more cautious = slower) */
  var FILL_PROFILES = {
    conservative: { liqFactor: 0.25, haircut: 0.02, fillMult: 1.5, label: "Conservative" },
    normal:       { liqFactor: 0.5,  haircut: 0.01, fillMult: 1.0, label: "Normal" },
    aggressive:   { liqFactor: 0.8,  haircut: 0.0,  fillMult: 0.75, label: "Aggressive" }
  };
  /* Realistic per-item profit for a profile. Aggressive = full theoretical spread;
   * others shave prices (via conservativeFlip) so expected < theoretical. Returns
   * {profit, buyAt, sellAt, theoretical, assumptions}. */
  function expectedFlip(buy, sell, ctx) {
    ctx = ctx || {};
    var theo = theoreticalFlip(buy, sell, { exempt: ctx.exempt });
    var prof = FILL_PROFILES[ctx.profile] || FILL_PROFILES.normal;
    if (ctx.profile === "aggressive") {
      return { profit: theo.profit, buyAt: buy, sellAt: sell, roi: theo.roi, theoretical: theo.profit, assumptions: { profile: "aggressive", perSideHaircut: 0 } };
    }
    var c = conservativeFlip({ buy: buy, sell: sell, worstFreshRank: ctx.worstFreshRank, volatility: ctx.volatility, baseHaircut: prof.haircut, exempt: ctx.exempt });
    return { profit: c.profit, buyAt: c.buyAt, sellAt: c.sellAt, roi: c.roi, theoretical: theo.profit, assumptions: c.assumptions };
  }

  function sideVolumesForWindow(m5, h1, windowMin, h24) {
    // instabuy = highPriceVolume (fills your SELL), instasell = lowPriceVolume (fills your BUY)
    function scaled(rec, perUnitMinutes, basis) {
      var ib = num(rec.highPriceVolume) / perUnitMinutes * windowMin;
      var is = num(rec.lowPriceVolume) / perUnitMinutes * windowMin;
      return { instabuy: ib, instasell: is, quieter: Math.min(ib, is), basis: basis };
    }
    if (windowMin <= 5 && m5) return scaled(m5, 5, "5m");
    if (h1) return scaled(h1, 60, windowMin > 60 ? "1h-extrapolated" : "1h");
    // fall back to the 24h aggregate as an average rate for items that haven't
    // traded in the last hour but do have daily activity (prevents over-sizing).
    if (h24) return scaled(h24, 1440, "24h-avg");
    if (m5) return scaled(m5, 5, "5m-scaled");
    return null;
  }

  /* Practical quantity = MIN(buy limit, capital/entry, factor * quieter-side vol).
   * Returns the binding constraint so the UI can explain WHY a qty is small.
   *   ctx = { entryPrice, buyLimit, capitalPerOffer, sideVols, liquidityFactor }
   */
  function practicalQuantity(ctx) {
    ctx = ctx || {};
    var entry = ctx.entryPrice;
    if (!isFinite(entry) || entry <= 0) return { qty: 0, boundBy: "no-price", caps: {} };
    var factor = (ctx.liquidityFactor == null) ? DEFAULT_LIQUIDITY_FACTOR : ctx.liquidityFactor;
    var caps = {};
    caps.limit = (ctx.buyLimit && ctx.buyLimit > 0) ? ctx.buyLimit : Infinity;
    caps.capital = (ctx.capitalPerOffer && ctx.capitalPerOffer > 0) ? Math.floor(ctx.capitalPerOffer / entry) : Infinity;
    caps.liquidity = (ctx.sideVols && ctx.sideVols.quieter != null) ? Math.floor(factor * ctx.sideVols.quieter) : Infinity;
    var qty = Math.min(caps.limit, caps.capital, caps.liquidity);
    if (!isFinite(qty)) qty = 0; // nothing constrained it AND no data -> can't suggest a size
    qty = Math.max(0, Math.floor(qty));
    // which constraint is binding?
    var boundBy = "none";
    if (qty === caps.limit && caps.limit !== Infinity) boundBy = "buy-limit";
    else if (qty === caps.capital && caps.capital !== Infinity) boundBy = "capital";
    else if (qty === caps.liquidity && caps.liquidity !== Infinity) boundBy = "liquidity";
    return { qty: qty, boundBy: boundBy, caps: caps, liquidityFactor: factor };
  }

  /* Expected fill time (minutes) for a quantity, per side, from the window rates.
   * Your BUY fills from instasell flow; your SELL fills from instabuy flow.
   * Returns Infinity for a side with no flow (shown as "won't fill"). These are
   * ESTIMATES from historical activity, never guarantees.
   *   sideVols from sideVolumesForWindow(); windowMin the same window used.
   */
  function fillTimeEstimate(qty, sideVols, windowMin) {
    if (!sideVols || !isFinite(qty) || qty <= 0 || !windowMin) {
      return { buyMinutes: null, sellMinutes: null, totalMinutes: null };
    }
    var buyRate = sideVols.instasell / windowMin;  // units/min you can BUY
    var sellRate = sideVols.instabuy / windowMin;  // units/min you can SELL
    var buyMin = buyRate > 0 ? qty / buyRate : Infinity;
    var sellMin = sellRate > 0 ? qty / sellRate : Infinity;
    var total = (isFinite(buyMin) && isFinite(sellMin)) ? buyMin + sellMin : Infinity;
    return { buyMinutes: buyMin, sellMinutes: sellMin, totalMinutes: total };
  }

  /* ---- Price-anomaly filtering (RS3X plan Phase 4) --------------------- *
   * Flags artificial spreads from isolated transactions. Thresholds are
   * configurable. Nothing is deleted — reasons are returned so the UI can
   * show WHY an item was rejected.
   *   ctx = { entry, exit, avgLow24h, avgHigh24h, roi, dailyVol, buyLimit }
   *   opts = { belowAvgPct=0.25, aboveAvgPct=0.25, maxProfitPctOfEntry=100, minVolInLimits=1 }
   */
  var ANOMALY_DEFAULTS = { belowAvgPct: 0.25, aboveAvgPct: 0.25, maxProfitPctOfEntry: 100, minVolInLimits: 1, staleRank: 3, staleDeviation: 0.10, sellSpikePct: 0.06, sellSpikeMinRoi: 8 };
  function anomalyCheck(ctx, opts) {
    ctx = ctx || {}; var o = Object.assign({}, ANOMALY_DEFAULTS, opts || {});
    var flags = [];
    // Staleness alone is NOT an anomaly — most items sit idle on their quieter
    // side, which the freshness dots + confidence score already reflect. It only
    // signals a fake margin when a stale side's price ALSO sits well off its 24h
    // average (a stale outlier you can't actually trade at — the Cadantine case).
    // instasellRank/instabuyRank are per-side freshness ranks (0 fresh .. 5 unknown).
    var sellStale = ctx.instasellRank != null && ctx.instasellRank >= o.staleRank &&
      ctx.avgLow24h > 0 && ctx.entry != null && ctx.entry < ctx.avgLow24h * (1 - o.staleDeviation);
    var buyStale = ctx.instabuyRank != null && ctx.instabuyRank >= o.staleRank &&
      ctx.avgHigh24h > 0 && ctx.exit != null && ctx.exit > ctx.avgHigh24h * (1 + o.staleDeviation);
    if (sellStale || buyStale) {
      flags.push({ code: "stale-side", msg: "A stale price sits " + Math.round(o.staleDeviation * 100) + "%+ off its 24h average — a stale outlier you likely can't trade at, so this margin may not be real" });
    }
    if (ctx.avgLow24h > 0 && ctx.entry != null && ctx.entry < ctx.avgLow24h * (1 - o.belowAvgPct)) {
      flags.push({ code: "entry-below-avg", msg: "Instasell is >" + Math.round(o.belowAvgPct * 100) + "% below its 24h average — likely an isolated low sale, not a real buy price" });
    }
    if (ctx.avgHigh24h > 0 && ctx.exit != null && ctx.exit > ctx.avgHigh24h * (1 + o.aboveAvgPct)) {
      flags.push({ code: "exit-above-avg", msg: "Instabuy is >" + Math.round(o.aboveAvgPct * 100) + "% above its 24h average — likely an isolated high sale, not a real sell price" });
    }
    // sell-side spike: your SELL fills at the instabuy price. If that's meaningfully
    // above its 24h average AND it's driving a juicy ROI, the margin is likely an
    // illusion (a transient high you won't reliably sell into). Asymmetric on
    // purpose: a low instasell (buy-side dip) is a real opportunity, not a trap.
    if (ctx.avgHigh24h > 0 && ctx.exit != null && ctx.roi != null &&
        ctx.exit > ctx.avgHigh24h * (1 + o.sellSpikePct) && ctx.roi > o.sellSpikeMinRoi &&
        !flags.some(function (f) { return f.code === "exit-above-avg"; })) {
      flags.push({ code: "inflated-sell", msg: "Instabuy is " + Math.round((ctx.exit / ctx.avgHigh24h - 1) * 100) + "% above its 24h average — a transient high you likely can't sell into, inflating this margin" });
    }
    if (ctx.roi != null && ctx.roi > o.maxProfitPctOfEntry) {
      flags.push({ code: "profit-too-high", msg: "Theoretical profit exceeds " + o.maxProfitPctOfEntry + "% of the buy price — almost always an artificial spread" });
    }
    if (ctx.dailyVol != null && ctx.buyLimit > 0 && ctx.dailyVol < ctx.buyLimit * o.minVolInLimits) {
      flags.push({ code: "thin-vs-limit", msg: "Daily volume is below " + o.minVolInLimits + "× the buy limit — you may not be able to fill even one limit" });
    }
    return { ok: flags.length === 0, flags: flags };
  }

  /* ---- Cash-stack / GE-slot allocation (RS3X plan Phase 3) ------------- *
   * Allocates a cash stack across N GE slots. rs3.exchange gives each slot an
   * equal share of the stack; we size each candidate flip to that per-slot
   * budget, then greedily pick the top `slots` DISTINCT items by profit per
   * offer. Simple and transparent (not a full knapsack) — the per-slot budget
   * guarantees the combined capital never exceeds the stack.
   *   candidates: [{ id, name, profitPerOffer, qty, capitalNeeded, ... }] (already per-slot-sized)
   *   ctx = { capital, slots }
   */
  function allocateSlots(candidates, ctx) {
    ctx = ctx || {};
    var slots = ctx.slots && ctx.slots > 0 ? ctx.slots : 8;
    var ranked = (candidates || []).slice().filter(function (c) { return c.qty > 0 && c.profitPerOffer > 0; })
      .sort(function (a, b) { return b.profitPerOffer - a.profitPerOffer; });
    var picks = ranked.slice(0, slots);
    var capUsed = picks.reduce(function (s, c) { return s + (c.capitalNeeded || 0); }, 0);
    var profit = picks.reduce(function (s, c) { return s + (c.profitPerOffer || 0); }, 0);
    var maxFill = picks.reduce(function (m, c) { return Math.max(m, isFinite(c.totalMinutes) ? c.totalMinutes : 0); }, 0);
    var capital = ctx.capital || 0;
    return {
      picks: picks, slotsUsed: picks.length, slots: slots,
      capitalCommitted: capUsed, capitalRemaining: Math.max(0, capital - capUsed),
      combinedProfit: profit, combinedRoi: capUsed > 0 ? (profit / capUsed) * 100 : 0,
      estCompletionMinutes: maxFill
    };
  }

  /* ---- Risk detection -------------------------------------------------- *
   * Flags SUSPICIOUS / ABNORMAL behaviour (never asserts "manipulation").
   * Returns a tier + explained reasons. History-dependent checks (reversals,
   * isolated spikes) are added in Phase 3; this uses what Phase 1 provides.
   *   ctx = { roi, dailyVol, vol1h, worstFreshRank, spreadPctOfPrice, buyLimit }
   */
  function riskAssessment(ctx) {
    ctx = ctx || {};
    var reasons = [], score = 0;
    var add = function (pts, msg) { score += pts; reasons.push({ pts: pts, msg: msg }); };

    if (ctx.roi != null) {
      if (ctx.roi > 100) add(40, "Theoretical ROI above 100% — almost always a stale or one-off price, not a real opportunity");
      else if (ctx.roi > 60) add(25, "Very high theoretical ROI (>60%) — treat the spread with suspicion");
      else if (ctx.roi > 30) add(10, "Elevated theoretical ROI (>30%) — verify both sides are real");
    }
    if (ctx.dailyVol != null) {
      if (ctx.dailyVol < 100) add(30, "Very low daily volume (<100) — may be hard or slow to fill");
      else if (ctx.dailyVol < 1000) add(15, "Low daily volume (<1,000) — fills may be slow");
    }
    if (ctx.vol1h != null && ctx.vol1h === 0 && ctx.dailyVol != null && ctx.dailyVol > 0) {
      add(10, "No trades at all in the last hour despite daily activity");
    }
    if (ctx.worstFreshRank != null) {
      if (ctx.worstFreshRank >= 4) add(25, "At least one side is very stale (>1h since a recorded trade)");
      else if (ctx.worstFreshRank === 3) add(12, "At least one side is stale (15–60m old)");
      else if (ctx.worstFreshRank === 5) add(20, "A side has no recorded trade timestamp");
    }
    if (ctx.spreadPctOfPrice != null && ctx.spreadPctOfPrice > 40) {
      add(15, "Abnormally wide spread relative to price (>40%)");
    }

    var tier = score >= 60 ? "extreme" : score >= 35 ? "high" : score >= 15 ? "moderate" : "low";
    reasons.sort(function (a, b) { return b.pts - a.pts; });
    return { tier: tier, score: Math.min(100, score), reasons: reasons };
  }

  /* ---- Confidence score (0–100) with transparent breakdown ------------ *
   * Weighted sum of 0..1 factor values. Weights are configurable and are
   * renormalised if they don't sum to 1. Each factor returns known/unknown,
   * its 0..1 value, weight, resulting points, and a human note. Unknown
   * factors score NEUTRAL (0.5) and are flagged — never guessed.
   *
   *   ctx = {
   *     worstFreshRank, dailyVol, vol1h, buyLimit,
   *     roiAfterTax,            // conservative ROI %
   *     histStability,          // 0..1 or null (Phase 3)
   *     trend,                  // -1..+1 or null (short-term; + = rising)
   *     buyShare,               // 0..1 or null (1h pressure)
   *     riskScore               // 0..100 from riskAssessment
   *   }
   *   weights (defaults): freshness .20, liquidity .20, spread .20,
   *     stability .15, trend .10, balance .10, risk .05
   */
  var CONFIDENCE_WEIGHTS = {
    freshness: 0.20, liquidity: 0.20, spread: 0.20,
    stability: 0.15, trend: 0.10, balance: 0.10, risk: 0.05
  };

  function confidenceScore(ctx, weights) {
    ctx = ctx || {};
    var w = Object.assign({}, CONFIDENCE_WEIGHTS, weights || {});
    var wsum = Object.keys(w).reduce(function (s, k) { return s + w[k]; }, 0) || 1;

    var factors = [];
    function F(key, label, known, value, note) {
      var val = known ? clamp01(value) : 0.5;
      var weight = (w[key] || 0) / wsum;
      factors.push({ key: key, label: label, known: known, value: +val.toFixed(3), weight: +weight.toFixed(3), points: +(val * weight * 100).toFixed(1), note: note });
    }

    // freshness: rank 0 -> 1.0, rank 4 -> 0, unknown(5) -> treated as worst(0)
    var fr = ctx.worstFreshRank;
    F("freshness", "Price freshness", fr != null, fr == null ? 0 : (fr >= 5 ? 0 : 1 - fr / 4),
      fr == null ? "no freshness data" : (fr >= 5 ? "a side has no timestamp" : fr === 0 ? "both sides very fresh" : fr >= 4 ? "very stale" : "freshness rank " + fr));

    // liquidity: enough daily volume to fill a meaningful multiple of the buy limit
    var liqKnown = ctx.dailyVol != null;
    var need = (ctx.buyLimit && ctx.buyLimit > 0) ? ctx.buyLimit * 10 : 1000; // want ~10x the limit trading daily
    var liqVal = liqKnown ? Math.log10(1 + (ctx.dailyVol || 0)) / Math.log10(1 + need) : 0;
    F("liquidity", "Volume & liquidity", liqKnown, liqVal,
      liqKnown ? (ctx.dailyVol || 0).toLocaleString() + "/day traded" : "no volume data");

    // spread after tax: reward real post-tax ROI, but saturate so a crazy ROI
    // (which the risk model penalises) doesn't also inflate confidence.
    var spKnown = ctx.roiAfterTax != null;
    var roi = ctx.roiAfterTax || 0;
    // 0% -> 0, ramps to 1.0 around 8% conservative ROI, flat after
    var spVal = spKnown ? clamp01(roi / 8) : 0;
    F("spread", "Spread after tax", spKnown, spVal, spKnown ? roi.toFixed(1) + "% conservative ROI" : "no spread data");

    // historical spread stability (Phase 3) — neutral until measured
    var stKnown = ctx.histStability != null;
    F("stability", "Historical stability", stKnown, ctx.histStability || 0, stKnown ? "measured" : "not yet measured (neutral)");

    // short-term trend: slight rise is fine; a steep rise is risky to buy into
    var trKnown = ctx.trend != null;
    var tr = ctx.trend || 0; // -1..+1
    var trVal = trKnown ? clamp01(0.5 + tr * 0.5 - Math.max(0, tr - 0.5)) : 0; // peak near mild positive
    F("trend", "Short-term trend", trKnown, trVal, trKnown ? (tr >= 0 ? "rising" : "falling") : "no trend data");

    // buy/sell balance: both sides active is best; one-sided is worse to flip
    var balKnown = ctx.buyShare != null;
    var bal = ctx.buyShare == null ? 0 : 1 - Math.abs(ctx.buyShare - 0.5) * 2; // 0.5 -> 1, 0/1 -> 0
    F("balance", "Buy/sell balance", balKnown, bal, balKnown ? Math.round((ctx.buyShare || 0) * 100) + "% buys" : "no pressure data");

    // risk: inverse of the risk score
    var rkKnown = ctx.riskScore != null;
    F("risk", "Risk (inverse)", rkKnown, rkKnown ? 1 - ctx.riskScore / 100 : 0, rkKnown ? ctx.riskScore + "/100 risk" : "no risk data");

    var score = Math.round(factors.reduce(function (s, f) { return s + f.points; }, 0));
    var grade = score >= 85 ? "Excellent" : score >= 70 ? "Good" : score >= 50 ? "Risky" : "Avoid";
    var positives = factors.filter(function (f) { return f.known && f.value >= 0.66; });
    var negatives = factors.filter(function (f) { return f.known && f.value <= 0.34; });
    return { score: score, grade: grade, factors: factors, positives: positives, negatives: negatives };
  }

  /* ==========================================================================
   * HISTORICAL BACKTESTING (RS3X plan P7)
   *
   * Two honest flavours, both from the Wiki timeseries (avgHigh = instabuy,
   * avgLow = instasell, per-side volumes):
   *   - SPREAD-BASED: how often a profitable after-tax spread simply EXISTED.
   *     Measures persistence/stability of the margin. Not an execution claim.
   *   - EXECUTION-AWARE: a simulated buy-then-sell. The DECISION to enter at
   *     interval i uses ONLY data up to i (no look-ahead). The exit walks
   *     forward to find the first later interval that could plausibly fill the
   *     sell (instabuy volume present and price >= entry). That forward walk is
   *     measuring the OUTCOME, not informing the decision — so there is no
   *     look-ahead bias in entry. Historical averages can't prove a specific
   *     offer would have filled, so this is explicitly an ESTIMATE.
   *
   * points: ascending [{t, ib, is, ibv, isv}] (nulls allowed, filtered out).
   * opts: { intervalSec, maxHoldIntervals=12, taxExempt=false, minMarginPct=0 }
   * ======================================================================= */
  function backtestFlips(points, opts) {
    opts = opts || {};
    var maxHold = opts.maxHoldIntervals || 12;
    var intervalSec = opts.intervalSec || 3600;
    var exemptOpt = { exempt: !!opts.taxExempt };
    var minMarginPct = opts.minMarginPct || 0;

    // usable intervals: both sides present and positive, non-inverted
    var P = (points || []).filter(function (p) { return p.ib != null && p.is != null && p.ib > 0 && p.is > 0 && p.ib >= p.is; });
    var n = P.length;
    var empty = {
      spread: { intervals: 0, profitable: 0, persistence: 0, avgMargin: 0, avgRoi: 0, marginStability: 0 },
      sim: { totalFlips: 0, successful: 0, failed: 0, successRate: 0, avgProfit: 0, totalProfit: 0, avgRoi: 0, avgCompletionSec: null, maxDrawdown: 0 },
      flips: [], stability: null
    };
    if (n < 4) return empty;

    // ---- spread-based ----
    var profitable = 0, sumMargin = 0, sumRoi = 0, margins = [];
    for (var i = 0; i < n; i++) {
      var m = P[i].ib - P[i].is - geTax(P[i].ib, exemptOpt);
      var roi = P[i].is > 0 ? m / P[i].is * 100 : 0;
      margins.push(m);
      if (m > 0) { profitable++; sumMargin += m; sumRoi += roi; }
    }
    var persistence = profitable / n;
    var avgMargin = profitable ? sumMargin / profitable : 0;
    var avgRoiSpread = profitable ? sumRoi / profitable : 0;
    // margin stability: 1 - coefficient of variation of the positive margins (clamped)
    var posM = margins.filter(function (x) { return x > 0; });
    var meanM = posM.reduce(function (s, x) { return s + x; }, 0) / (posM.length || 1);
    var varM = posM.reduce(function (s, x) { return s + (x - meanM) * (x - meanM); }, 0) / (posM.length || 1);
    var cv = meanM > 0 ? Math.sqrt(varM) / meanM : 1;
    var marginStability = clamp01(1 - cv);

    // ---- execution-aware simulation (non-overlapping trades) ----
    var flips = [], totalProfit = 0, successful = 0, failed = 0, sumHold = 0, sumSimRoi = 0;
    var cum = 0, peak = 0, maxDD = 0;
    var idx = 0;
    while (idx < n - 1) {
      var e = P[idx];
      var margin = e.ib - e.is - geTax(e.ib, exemptOpt);
      var entryRoiOk = e.is > 0 && (margin / e.is * 100) >= minMarginPct;
      // DECISION uses only data at idx: a positive after-tax margin and real sellers to buy from
      if (!(margin > 0 && entryRoiOk && e.isv > 0)) { idx++; continue; }
      var buy = e.is;
      // walk forward to the first plausible sell fill
      var exit = -1;
      var limit = Math.min(n - 1, idx + maxHold);
      for (var j = idx + 1; j <= limit; j++) {
        if (P[j].ibv > 0 && P[j].ib >= buy) { exit = j; break; }
      }
      if (exit === -1) {
        // never filled within the hold window -> incomplete/failed trade
        failed++;
        flips.push({ entryT: e.t, exitT: null, buy: buy, sell: null, profit: 0, roi: 0, holdIntervals: null, ok: false });
        idx = limit + 1; // skip the window
        continue;
      }
      var sell = P[exit].ib;
      var profit = sell - buy - geTax(sell, exemptOpt);
      var roi2 = buy > 0 ? profit / buy * 100 : 0;
      totalProfit += profit; sumSimRoi += roi2;
      if (profit > 0) successful++; else failed++;
      var hold = exit - idx; sumHold += hold;
      cum += profit; peak = Math.max(peak, cum); maxDD = Math.max(maxDD, peak - cum);
      flips.push({ entryT: e.t, exitT: P[exit].t, buy: buy, sell: sell, profit: profit, roi: roi2, holdIntervals: hold, ok: profit > 0 });
      idx = exit + 1;
    }
    var totalFlips = successful + failed;
    var sim = {
      totalFlips: totalFlips, successful: successful, failed: failed,
      successRate: totalFlips ? successful / totalFlips : 0,
      avgProfit: totalFlips ? totalProfit / totalFlips : 0,
      totalProfit: totalProfit,
      avgRoi: totalFlips ? sumSimRoi / totalFlips : 0,
      avgCompletionSec: successful ? (sumHold / (successful + (failed - flips.filter(function (f) { return f.exitT === null; }).length))) * intervalSec : null,
      maxDrawdown: maxDD
    };
    // stability for the confidence score: how dependable the margin is + how
    // often a simulated flip actually completed profitably.
    var stability = clamp01(0.5 * persistence + 0.3 * marginStability + 0.2 * sim.successRate);

    return {
      spread: { intervals: n, profitable: profitable, persistence: persistence, avgMargin: avgMargin, avgRoi: avgRoiSpread, marginStability: marginStability },
      sim: sim, flips: flips, stability: stability
    };
  }

  /* ---- Finder scenario sizing (pure core of scenCalc) ------------------ *
   * Realistic fillable quantity for a cash-stack + fill-window scenario, using
   * the quiet-side volume when available and a conservative daily-scaled fallback
   * when an item has no recent two-sided data. Always applies the participation
   * factor so we never assume the full market is ours.
   *   ctx = { entry, buyLimit, stack, windowMin, sideVols, dailyVol, participation } */
  function scenarioFill(ctx) {
    ctx = ctx || {};
    var part = (ctx.participation > 0) ? ctx.participation : 0.5;
    var sv = ctx.sideVols, basis = "window";
    if (!sv) { // no recent two-sided data: scale daily volume to the window (coarser estimate)
      sv = { quieter: num(ctx.dailyVol) * ((ctx.windowMin || 1440) / 1440) };
      basis = "daily-fallback";
    }
    var pq = practicalQuantity({
      entryPrice: ctx.entry, buyLimit: ctx.buyLimit,
      capitalPerOffer: (ctx.stack && isFinite(ctx.stack) && ctx.stack > 0) ? ctx.stack : 0,
      sideVols: sv, liquidityFactor: part
    });
    return { qty: pq.qty, boundBy: pq.boundBy, basis: basis, participation: part, caps: pq.caps };
  }

  /* ---- Detail-page confidence (pure core of confidence()) -------------- *
   * Combines the risk tier and the 0–100 explainable score for one item.
   * DOM-free so it can be unit-tested; the detail page just renders .factors.
   *   ctx = { worstFreshRank, dailyVol, buyLimit, roi, vol1h, buyShare, spreadPct, trend, weights } */
  function detailConfidence(ctx) {
    ctx = ctx || {};
    var risk = riskAssessment({ roi: ctx.roi, dailyVol: ctx.dailyVol, vol1h: ctx.vol1h, worstFreshRank: ctx.worstFreshRank, spreadPctOfPrice: ctx.spreadPct });
    var score = confidenceScore({
      worstFreshRank: ctx.worstFreshRank, dailyVol: ctx.dailyVol, buyLimit: ctx.buyLimit,
      roiAfterTax: ctx.roi, trend: (ctx.trend == null ? null : ctx.trend),
      buyShare: (ctx.buyShare == null ? null : ctx.buyShare), riskScore: risk.score
    }, ctx.weights || null);
    return { score: score.score, grade: score.grade, factors: score.factors, positives: score.positives, negatives: score.negatives, risk: risk, low: score.score < 50 };
  }

  /* ---- exports --------------------------------------------------------- */
  var API = {
    TAX: TAX,
    EXEMPT_ITEM_IDS: EXEMPT_ITEM_IDS,
    isTaxExempt: isTaxExempt,
    FRESHNESS_DEFAULTS: FRESHNESS_DEFAULTS,
    CONFIDENCE_WEIGHTS: CONFIDENCE_WEIGHTS,
    geTax: geTax,
    theoreticalFlip: theoreticalFlip,
    freshnessOf: freshnessOf,
    itemFreshness: itemFreshness,
    validateLatest: validateLatest,
    intervalVol: intervalVol,
    pressure: pressure,
    volumeAcceleration: volumeAcceleration,
    activitySignals: activitySignals,
    conservativeFlip: conservativeFlip,
    capitalEfficiency: capitalEfficiency,
    riskAssessment: riskAssessment,
    confidenceScore: confidenceScore,
    clamp01: clamp01,
    FILL_WINDOWS: FILL_WINDOWS,
    DEFAULT_LIQUIDITY_FACTOR: DEFAULT_LIQUIDITY_FACTOR,
    FILL_PROFILES: FILL_PROFILES,
    expectedFlip: expectedFlip,
    ANOMALY_DEFAULTS: ANOMALY_DEFAULTS,
    sideVolumesForWindow: sideVolumesForWindow,
    practicalQuantity: practicalQuantity,
    fillTimeEstimate: fillTimeEstimate,
    anomalyCheck: anomalyCheck,
    allocateSlots: allocateSlots,
    backtestFlips: backtestFlips,
    scenarioFill: scenarioFill,
    detailConfidence: detailConfidence
  };

  if (typeof module !== "undefined" && module.exports) module.exports = API; // Node (tests)
  root.RSCalc = API;                                                          // browser global
})(typeof globalThis !== "undefined" ? globalThis : this);
