/* RS3.Exchange-style sizing tests — run with:  node --test */
const test = require("node:test");
const assert = require("node:assert");
const C = require("../calc.js");

/* ---- quiet-side volume per fill window ---- */
test("sideVolumesForWindow: 5m window uses /5m directly, quieter = min side", () => {
  const sv = C.sideVolumesForWindow({ highPriceVolume: 1000, lowPriceVolume: 300 }, null, 5);
  assert.strictEqual(sv.instabuy, 1000);
  assert.strictEqual(sv.instasell, 300);
  assert.strictEqual(sv.quieter, 300); // the thinner side
  assert.strictEqual(sv.basis, "5m");
});

test("sideVolumesForWindow: 30m window scales the /1h rate", () => {
  // 1h instabuy 6000 -> 100/min; instasell 1200 -> 20/min. 30m -> 3000 / 600
  const sv = C.sideVolumesForWindow(null, { highPriceVolume: 6000, lowPriceVolume: 1200 }, 30);
  assert.strictEqual(sv.instabuy, 3000);
  assert.strictEqual(sv.instasell, 600);
  assert.strictEqual(sv.quieter, 600);
  assert.strictEqual(sv.basis, "1h");
});

test("sideVolumesForWindow: 4h window extrapolates /1h and is labelled", () => {
  const sv = C.sideVolumesForWindow(null, { highPriceVolume: 600, lowPriceVolume: 600 }, 240);
  assert.strictEqual(sv.quieter, 2400); // 600/60 *240
  assert.strictEqual(sv.basis, "1h-extrapolated");
});

test("sideVolumesForWindow: falls back to 24h average when no 5m/1h", () => {
  // item didn't trade this hour; 24h instasell 14400 -> 10/min; 30m window -> 300
  const sv = C.sideVolumesForWindow(null, null, 30, { highPriceVolume: 144000, lowPriceVolume: 14400 });
  assert.strictEqual(sv.basis, "24h-avg");
  assert.strictEqual(sv.instasell, 300);  // 14400/1440*30
  assert.strictEqual(sv.quieter, 300);
});

test("sideVolumesForWindow: no data at all -> null (never fabricate)", () => {
  assert.strictEqual(C.sideVolumesForWindow(null, null, 60), null);
  assert.strictEqual(C.sideVolumesForWindow(null, null, 60, null), null);
});

/* ---- practical quantity (the MIN of three caps) ---- */
test("practicalQuantity: MIN of buy limit, capital, and 50% quieter side", () => {
  const sv = { instabuy: 100000, instasell: 1000, quieter: 1000 };
  // limit 25000, capital 10m/100 = 100000, liquidity 0.5*1000 = 500 -> liquidity binds
  const r = C.practicalQuantity({ entryPrice: 100, buyLimit: 25000, capitalPerOffer: 10_000_000, sideVols: sv });
  assert.strictEqual(r.qty, 500);
  assert.strictEqual(r.boundBy, "liquidity");
});

test("practicalQuantity: buy limit can bind", () => {
  const sv = { quieter: 1_000_000 };
  const r = C.practicalQuantity({ entryPrice: 1, buyLimit: 100, capitalPerOffer: 1e12, sideVols: sv });
  assert.strictEqual(r.qty, 100);
  assert.strictEqual(r.boundBy, "buy-limit");
});

test("practicalQuantity: capital can bind and is never exceeded", () => {
  const sv = { quieter: 1_000_000 };
  const r = C.practicalQuantity({ entryPrice: 1000, buyLimit: 1e9, capitalPerOffer: 50_000, sideVols: sv });
  assert.strictEqual(r.qty, 50); // 50000/1000
  assert.strictEqual(r.boundBy, "capital");
  assert.ok(r.qty * 1000 <= 50_000);
});

test("practicalQuantity: configurable liquidity factor", () => {
  const sv = { quieter: 1000 };
  const r = C.practicalQuantity({ entryPrice: 1, buyLimit: 1e9, capitalPerOffer: 1e12, sideVols: sv, liquidityFactor: 0.25 });
  assert.strictEqual(r.qty, 250); // 0.25 * 1000
});

test("practicalQuantity: no volume data AND no other cap -> 0 (can't suggest)", () => {
  const r = C.practicalQuantity({ entryPrice: 100 });
  assert.strictEqual(r.qty, 0);
});

/* ---- fill-time estimate (per side, honest about 'won't fill') ---- */
test("fillTimeEstimate: buy fills from instasell flow, sell from instabuy flow", () => {
  // window 60m, instabuy 600 (10/min sell), instasell 120 (2/min buy). qty 60.
  const sv = { instabuy: 600, instasell: 120 };
  const f = C.fillTimeEstimate(60, sv, 60);
  assert.strictEqual(f.buyMinutes, 30);  // 60 / 2
  assert.strictEqual(f.sellMinutes, 6);  // 60 / 10
  assert.strictEqual(f.totalMinutes, 36);
});

test("fillTimeEstimate: a dead side is Infinity, not a fake number", () => {
  const f = C.fillTimeEstimate(10, { instabuy: 0, instasell: 100 }, 60);
  assert.strictEqual(f.sellMinutes, Infinity);
  assert.strictEqual(f.totalMinutes, Infinity);
});

/* ---- anomaly filtering ---- */
test("anomalyCheck: clean item passes", () => {
  const r = C.anomalyCheck({ entry: 100, exit: 110, avgLow24h: 100, avgHigh24h: 110, roi: 8, dailyVol: 100000, buyLimit: 1000 });
  assert.ok(r.ok);
  assert.deepStrictEqual(r.flags, []);
});

test("anomalyCheck: entry far below 24h avg flagged", () => {
  const r = C.anomalyCheck({ entry: 50, exit: 110, avgLow24h: 100, avgHigh24h: 110, roi: 8, dailyVol: 1e6, buyLimit: 100 });
  assert.ok(r.flags.some(f => f.code === "entry-below-avg"));
});

test("anomalyCheck: exit far above avg, absurd ROI, and thin volume all flag", () => {
  const r = C.anomalyCheck({ entry: 100, exit: 500, avgLow24h: 100, avgHigh24h: 110, roi: 300, dailyVol: 50, buyLimit: 1000 });
  const codes = r.flags.map(f => f.code);
  assert.ok(codes.includes("exit-above-avg"));
  assert.ok(codes.includes("profit-too-high"));
  assert.ok(codes.includes("thin-vs-limit"));
  assert.strictEqual(r.ok, false);
});

test("anomalyCheck: stale-side fires only when a stale side's price is also off-average", () => {
  // Cadantine case: instasell very stale (rank 4) AND 23.5% below its 24h avg -> fake margin
  const stale = C.anomalyCheck({ entry: 1102, exit: 1510, avgLow24h: 1441, avgHigh24h: 1509, roi: 34, dailyVol: 1e5, buyLimit: 100, instasellRank: 4, instabuyRank: 2 });
  assert.ok(stale.flags.some(f => f.code === "stale-side"));
  assert.strictEqual(stale.ok, false);
});

test("anomalyCheck: a stale side at a NORMAL price is NOT flagged (staleness alone is fine)", () => {
  // instasell stale (rank 3) but price is right at its 24h average -> legit, show it
  const ok = C.anomalyCheck({ entry: 254, exit: 274, avgLow24h: 255, avgHigh24h: 272, roi: 7, dailyVol: 5e6, buyLimit: 25000, instasellRank: 3, instabuyRank: 1 });
  assert.ok(!ok.flags.some(f => f.code === "stale-side"));
  assert.ok(ok.ok);
});

test("anomalyCheck: a FRESH side far off average is not a stale-side anomaly", () => {
  // instasell fresh (rank 1) even though 20% below avg -> a real live dip, not stale
  const ok = C.anomalyCheck({ entry: 200, exit: 240, avgLow24h: 255, avgHigh24h: 250, roi: 18, dailyVol: 5e6, buyLimit: 25000, instasellRank: 1, instabuyRank: 1 });
  assert.ok(!ok.flags.some(f => f.code === "stale-side"));
});

test("anomalyCheck: inflated-sell — instabuy spiked above avg with real ROI is flagged", () => {
  // Fragile-memento-like: instabuy +11% above 24h avg, instasell ~avg, ROI 36%
  const bad = C.anomalyCheck({ entry: 6781, exit: 9450, avgLow24h: 6850, avgHigh24h: 8506, roi: 36.6, dailyVol: 11744, buyLimit: 100, worstFreshRank: 2 });
  assert.ok(bad.flags.some(f => f.code === "inflated-sell"));
  assert.strictEqual(bad.ok, false);
});

test("anomalyCheck: inflated-sell does NOT fire on a whole-price move with tiny ROI (Dragonstone)", () => {
  // both sides ~+11% above avg, margin small (ROI 2.6%) -> legit, not flagged
  const ok = C.anomalyCheck({ entry: 3334, exit: 3490, avgLow24h: 3031, avgHigh24h: 3105, roi: 2.6, dailyVol: 731507, buyLimit: 1000, worstFreshRank: 1 });
  assert.ok(!ok.flags.some(f => f.code === "inflated-sell"));
  assert.ok(ok.ok);
});

test("anomalyCheck: inflated-sell does NOT fire on a buy-side dip (Iron ore is a real opportunity)", () => {
  // instasell 8.5% below avg (a dip you buy), instabuy at avg -> legit
  const ok = C.anomalyCheck({ entry: 435, exit: 483, avgLow24h: 475, avgHigh24h: 489, roi: 9, dailyVol: 703692, buyLimit: 25000, worstFreshRank: 2 });
  assert.ok(!ok.flags.some(f => f.code === "inflated-sell"));
  assert.ok(ok.ok);
});

test("anomalyCheck: thresholds configurable", () => {
  const r = C.anomalyCheck({ entry: 80, exit: 110, avgLow24h: 100, avgHigh24h: 110, roi: 8, dailyVol: 1e6, buyLimit: 1 }, { belowAvgPct: 0.5 });
  assert.ok(r.ok, "20% below avg no longer flagged at a 50% threshold");
});

/* ---- slot allocation ---- */
test("allocateSlots: picks top N by profit per offer, totals add up", () => {
  const cands = [
    { id: 1, profitPerOffer: 100, qty: 10, capitalNeeded: 1000, totalMinutes: 20 },
    { id: 2, profitPerOffer: 300, qty: 5, capitalNeeded: 2000, totalMinutes: 40 },
    { id: 3, profitPerOffer: 200, qty: 8, capitalNeeded: 1500, totalMinutes: 30 },
    { id: 4, profitPerOffer: 50, qty: 2, capitalNeeded: 500, totalMinutes: 10 }
  ];
  const r = C.allocateSlots(cands, { capital: 10000, slots: 2 });
  assert.strictEqual(r.slotsUsed, 2);
  assert.deepStrictEqual(r.picks.map(p => p.id), [2, 3]); // 300 then 200
  assert.strictEqual(r.capitalCommitted, 3500);
  assert.strictEqual(r.combinedProfit, 500);
  assert.strictEqual(r.capitalRemaining, 6500);
  assert.strictEqual(r.estCompletionMinutes, 40); // the slowest picked flip
});

test("allocateSlots: ignores zero-qty / non-profitable candidates", () => {
  const r = C.allocateSlots([
    { id: 1, profitPerOffer: 100, qty: 0, capitalNeeded: 0 },
    { id: 2, profitPerOffer: -5, qty: 10, capitalNeeded: 100 },
    { id: 3, profitPerOffer: 20, qty: 3, capitalNeeded: 60 }
  ], { capital: 1000, slots: 8 });
  assert.strictEqual(r.slotsUsed, 1);
  assert.strictEqual(r.picks[0].id, 3);
});
