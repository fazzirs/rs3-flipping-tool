/* Automated tests for calc.js — run with:  node --test
 * No dependencies, no build step. Uses Node's built-in test runner + assert. */
const test = require("node:test");
const assert = require("node:assert");
const C = require("../calc.js");

/* ---- GE tax (verified RS3 rules) ---- */
test("geTax: 2% rounded down, only at/above 50gp", () => {
  assert.strictEqual(C.geTax(100), 2);        // 2% of 100
  assert.strictEqual(C.geTax(149), 2);        // floor(2.98)
  assert.strictEqual(C.geTax(50), 1);         // boundary: taxed
  assert.strictEqual(C.geTax(49), 0);         // under 50: exempt
  assert.strictEqual(C.geTax(0), 0);
});

test("geTax: RS3 has NO 5M cap (unlike OSRS)", () => {
  // a 1b sale should be taxed a full 20m, not clamped at 5m
  assert.strictEqual(C.geTax(1_000_000_000), 20_000_000);
  assert.strictEqual(C.geTax(500_000_000), 10_000_000);
});

test("geTax: caller-supplied exemption wins", () => {
  assert.strictEqual(C.geTax(1_000_000, { exempt: true }), 0);
});

test("isTaxExempt: RS3 Bond (29492) is exempt, normal items are not", () => {
  assert.strictEqual(C.isTaxExempt(29492), true);
  assert.strictEqual(C.isTaxExempt("29492"), true); // coerces string ids
  assert.strictEqual(C.isTaxExempt(2), false);      // Cannonball, taxable
});

test("geTax: a bond sale is untaxed, but normal taxable items keep the 2% rule", () => {
  // bond at ~120m: no tax
  assert.strictEqual(C.geTax(120_000_000, { exempt: C.isTaxExempt(29492) }), 0);
  // a normal item keeps 2% rounded down
  assert.strictEqual(C.geTax(120_000_000, { exempt: C.isTaxExempt(2) }), 2_400_000);
});

test("geTax: non-finite input is safe (returns 0)", () => {
  assert.strictEqual(C.geTax(NaN), 0);
  assert.strictEqual(C.geTax(Infinity), 0);
});

/* ---- theoretical flip ---- */
test("theoreticalFlip: margin, tax, profit, roi", () => {
  const r = C.theoreticalFlip(1000, 1200); // buy 1000, sell 1200
  assert.strictEqual(r.margin, 200);
  assert.strictEqual(r.tax, 24);            // floor(1200*0.02)
  assert.strictEqual(r.profit, 176);
  assert.ok(Math.abs(r.roi - 17.6) < 1e-9); // 176/1000
});

test("theoreticalFlip: bad inputs return nulls, never throw", () => {
  const r = C.theoreticalFlip(0, 1200);
  assert.strictEqual(r.profit, null);
  assert.strictEqual(C.theoreticalFlip(null, null).roi, null);
});

/* ---- freshness ---- */
test("freshnessOf: correct band at each boundary", () => {
  assert.strictEqual(C.freshnessOf(0).label, "very fresh");
  assert.strictEqual(C.freshnessOf(59).label, "very fresh");
  assert.strictEqual(C.freshnessOf(60).label, "fresh");
  assert.strictEqual(C.freshnessOf(299).label, "fresh");
  assert.strictEqual(C.freshnessOf(300).label, "aging");
  assert.strictEqual(C.freshnessOf(899).label, "aging");
  assert.strictEqual(C.freshnessOf(900).label, "stale");
  assert.strictEqual(C.freshnessOf(3599).label, "stale");
  assert.strictEqual(C.freshnessOf(3600).label, "very stale");
});

test("freshnessOf: missing/invalid age is 'unknown', not 'very stale'", () => {
  assert.strictEqual(C.freshnessOf(null).label, "unknown");
  assert.strictEqual(C.freshnessOf(undefined).rank, 5);
  assert.strictEqual(C.freshnessOf(-5).label, "unknown");
});

test("freshnessOf: thresholds are configurable", () => {
  const t = { veryFresh: 10, fresh: 20, aging: 30, stale: 40 };
  assert.strictEqual(C.freshnessOf(15, t).label, "fresh");
  assert.strictEqual(C.freshnessOf(45, t).label, "very stale");
});

test("itemFreshness: tracks both sides independently + worstRank", () => {
  const now = 1_000_000;
  // instabuy 10s old (very fresh), instasell 2h old (very stale)
  const f = C.itemFreshness(now - 10, now - 7200, now);
  assert.strictEqual(f.instabuy.label, "very fresh");
  assert.strictEqual(f.instasell.label, "very stale");
  assert.strictEqual(f.worstRank, 4);
});

test("itemFreshness: a missing side reads as unknown", () => {
  const now = 1_000_000;
  const f = C.itemFreshness(now - 10, 0, now);
  assert.strictEqual(f.instasell.label, "unknown");
  assert.strictEqual(f.worstRank, 5);
});

/* ---- validation ---- */
test("validateLatest: clean record is usable", () => {
  const v = C.validateLatest({ high: 1200, low: 1000, highTime: 100, lowTime: 100 }, 1000);
  assert.ok(v.ok && v.usable);
  assert.deepStrictEqual(v.flags, []);
});

test("validateLatest: inverted spread is flagged and unusable", () => {
  const v = C.validateLatest({ high: 900, low: 1000, highTime: 100, lowTime: 100 }, 1000);
  assert.ok(v.flags.includes("inverted-spread"));
  assert.strictEqual(v.ok, false);
  assert.strictEqual(v.usable, false);
});

test("validateLatest: missing != zero", () => {
  const miss = C.validateLatest({ high: 1200, low: null, highTime: 100, lowTime: 100 }, 1000);
  assert.ok(miss.flags.includes("missing-low"));
  assert.strictEqual(miss.usable, false); // can't compute a spread
  assert.strictEqual(miss.ok, true);      // not structurally broken, just incomplete

  const zero = C.validateLatest({ high: 1200, low: 0, highTime: 100, lowTime: 100 }, 1000);
  assert.ok(zero.flags.includes("zero-low"));
});

test("validateLatest: negative price and future timestamp are hard-bad", () => {
  const neg = C.validateLatest({ high: -5, low: 10, highTime: 100, lowTime: 100 }, 1000);
  assert.ok(neg.flags.includes("negative-high"));
  assert.strictEqual(neg.ok, false);

  const fut = C.validateLatest({ high: 1200, low: 1000, highTime: 99999, lowTime: 100 }, 1000, 120);
  assert.ok(fut.flags.includes("future-highTime"));
  assert.strictEqual(fut.ok, false);
});

/* ---- short-interval activity ---- */
test("intervalVol: null record stays null; sums both sides", () => {
  assert.strictEqual(C.intervalVol(null), null);
  assert.strictEqual(C.intervalVol({ highPriceVolume: 20, lowPriceVolume: 5 }), 25);
  assert.strictEqual(C.intervalVol({ highPriceVolume: null, lowPriceVolume: 5 }), 5);
});

test("pressure: buy/sell share, null when no volume", () => {
  const p = C.pressure({ highPriceVolume: 75, lowPriceVolume: 25 });
  assert.ok(Math.abs(p.buyShare - 0.75) < 1e-9);
  assert.strictEqual(C.pressure({ highPriceVolume: 0, lowPriceVolume: 0 }), null);
  assert.strictEqual(C.pressure(null), null);
});

test("volumeAcceleration: last hour vs 24h average hourly rate", () => {
  // 24h total 2400 -> avg 100/hr. last hour 300 -> 3x accelerating
  const a = C.volumeAcceleration(
    { highPriceVolume: 150, lowPriceVolume: 150 },      // 1h = 300
    { highPriceVolume: 1200, lowPriceVolume: 1200 }     // 24h = 2400
  );
  assert.ok(Math.abs(a - 3) < 1e-9);
  assert.strictEqual(C.volumeAcceleration(null, { highPriceVolume: 1, lowPriceVolume: 1 }), null);
});

test("activitySignals: flags a confirmed spike, bundles honest fields", () => {
  const s = C.activitySignals(
    { highPriceVolume: 40, lowPriceVolume: 40 },        // 5m
    { highPriceVolume: 200, lowPriceVolume: 200 },      // 1h = 400
    { highPriceVolume: 600, lowPriceVolume: 600 },      // 24h = 1200 -> 50/hr
    1200
  );
  assert.strictEqual(s.vol1h, 400);
  assert.ok(s.acceleration > 3);  // 400 vs 50/hr = 8x
  assert.strictEqual(s.spiking, true);
});
