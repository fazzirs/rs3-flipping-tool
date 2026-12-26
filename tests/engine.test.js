/* Phase 2 analysis-engine tests — run with:  node --test */
const test = require("node:test");
const assert = require("node:assert");
const C = require("../calc.js");

/* ---- conservative profit ---- */
test("conservativeFlip: always <= theoretical, assumptions exposed", () => {
  const theo = C.theoreticalFlip(1000, 1200);
  const cons = C.conservativeFlip({ buy: 1000, sell: 1200, worstFreshRank: 0, volatility: 0 });
  assert.ok(cons.profit < theo.profit, "conservative should be below theoretical");
  assert.ok(cons.buyAt > 1000 && cons.sellAt < 1200, "haircuts move prices inward");
  assert.ok(cons.assumptions.perSideHaircut >= 0.01, "at least the base haircut applied");
});

test("conservativeFlip: staleness and volatility widen the haircut", () => {
  const fresh = C.conservativeFlip({ buy: 1000, sell: 1200, worstFreshRank: 0, volatility: 0 });
  const stale = C.conservativeFlip({ buy: 1000, sell: 1200, worstFreshRank: 4, volatility: 1 });
  assert.ok(stale.assumptions.perSideHaircut > fresh.assumptions.perSideHaircut);
  assert.ok(stale.profit < fresh.profit);
});

test("conservativeFlip: unknown freshness is treated as worst, not best", () => {
  const unknown = C.conservativeFlip({ buy: 1000, sell: 1200 });
  assert.strictEqual(unknown.assumptions.freshRank, 4);
});

test("conservativeFlip: bad input returns nulls", () => {
  assert.strictEqual(C.conservativeFlip({ buy: 0, sell: 1200 }).profit, null);
});

/* ---- fill-estimation profiles ---- */
test("expectedFlip: aggressive = full theoretical spread", () => {
  const theo = C.theoreticalFlip(1000, 1200);
  const agg = C.expectedFlip(1000, 1200, { profile: "aggressive" });
  assert.strictEqual(agg.profit, theo.profit);
  assert.strictEqual(agg.buyAt, 1000);
  assert.strictEqual(agg.sellAt, 1200);
  assert.strictEqual(agg.theoretical, theo.profit);
});

test("expectedFlip: conservative < normal < aggressive (expected profit ordering)", () => {
  const ctx = { worstFreshRank: 0 };
  const cons = C.expectedFlip(1000, 1200, Object.assign({ profile: "conservative" }, ctx));
  const norm = C.expectedFlip(1000, 1200, Object.assign({ profile: "normal" }, ctx));
  const agg = C.expectedFlip(1000, 1200, Object.assign({ profile: "aggressive" }, ctx));
  assert.ok(cons.profit < norm.profit, "conservative shaves more than normal");
  assert.ok(norm.profit < agg.profit, "normal shaves more than aggressive");
  // all expose the same theoretical ceiling
  assert.strictEqual(cons.theoretical, agg.theoretical);
});

test("FILL_PROFILES: capture factor rises with aggressiveness", () => {
  assert.ok(C.FILL_PROFILES.conservative.liqFactor < C.FILL_PROFILES.normal.liqFactor);
  assert.ok(C.FILL_PROFILES.normal.liqFactor < C.FILL_PROFILES.aggressive.liqFactor);
});

/* ---- capital efficiency ---- */
test("capitalEfficiency: practical qty capped by the lower of limit and flow", () => {
  // buy limit 100, but only 24000/day -> 4h flow = 4000; limit wins
  const r = C.capitalEfficiency({ buyAt: 100, profitPerItem: 10, buyLimit: 100, dailyVol: 24000 });
  assert.strictEqual(r.practicalQty, 100);
  assert.strictEqual(r.capitalNeeded, 10000);
  assert.strictEqual(r.expectedProfit, 1000);
});

test("capitalEfficiency: thin volume caps qty below the buy limit", () => {
  // buy limit 10000, but only 240/day -> 4h flow = 40
  const r = C.capitalEfficiency({ buyAt: 100, profitPerItem: 10, buyLimit: 10000, dailyVol: 240 });
  assert.strictEqual(r.practicalQty, 40, "flow, not the full buy limit, limits qty");
});

test("capitalEfficiency: capital constraint applies", () => {
  const r = C.capitalEfficiency({ buyAt: 1000, profitPerItem: 50, buyLimit: 1000, dailyVol: 1e9, capital: 10000 });
  assert.strictEqual(r.practicalQty, 10); // 10000 / 1000
});

test("capitalEfficiency: profitPer1M normalises across price scales", () => {
  const cheap = C.capitalEfficiency({ buyAt: 100, profitPerItem: 10, buyLimit: 1e9, dailyVol: 1e9 });
  const dear = C.capitalEfficiency({ buyAt: 1_000_000, profitPerItem: 100_000, buyLimit: 1e9, dailyVol: 1e9 });
  assert.strictEqual(cheap.profitPer1M, 100_000); // 10/100 * 1M
  assert.strictEqual(dear.profitPer1M, 100_000);  // 100k/1M * 1M  -> same efficiency
});

/* ---- risk ---- */
test("riskAssessment: absurd ROI + thin volume + stale = extreme", () => {
  const r = C.riskAssessment({ roi: 250, dailyVol: 50, worstFreshRank: 4, spreadPctOfPrice: 60 });
  assert.strictEqual(r.tier, "extreme");
  assert.ok(r.reasons.length >= 3);
  assert.ok(r.reasons[0].msg.length > 0);
});

test("riskAssessment: healthy item is low risk", () => {
  const r = C.riskAssessment({ roi: 5, dailyVol: 500000, vol1h: 2000, worstFreshRank: 0, spreadPctOfPrice: 3 });
  assert.strictEqual(r.tier, "low");
  assert.deepStrictEqual(r.reasons, []);
});

test("riskAssessment: never claims 'manipulation'", () => {
  const r = C.riskAssessment({ roi: 300, dailyVol: 10 });
  r.reasons.forEach(x => assert.ok(!/manipulat/i.test(x.msg), "wording stays 'suspicious/abnormal'"));
});

/* ---- confidence ---- */
test("confidenceScore: strong item scores high with positives", () => {
  const r = C.confidenceScore({
    worstFreshRank: 0, dailyVol: 1_000_000, buyLimit: 100, roiAfterTax: 10,
    histStability: 0.9, trend: 0.2, buyShare: 0.5, riskScore: 5
  });
  assert.ok(r.score >= 80, "got " + r.score);
  assert.strictEqual(r.grade, r.score >= 85 ? "Excellent" : "Good");
  assert.ok(r.positives.length >= 3);
});

test("confidenceScore: stale thin item scores low", () => {
  const r = C.confidenceScore({
    worstFreshRank: 4, dailyVol: 50, buyLimit: 100, roiAfterTax: 0.2,
    histStability: null, trend: null, buyShare: null, riskScore: 70
  });
  assert.ok(r.score < 50, "got " + r.score);
  assert.strictEqual(r.grade, "Avoid");
});

test("confidenceScore: unknown factors are neutral (0.5) and flagged", () => {
  const r = C.confidenceScore({ worstFreshRank: 0, dailyVol: 1e6, buyLimit: 100, roiAfterTax: 10 });
  const stab = r.factors.find(f => f.key === "stability");
  assert.strictEqual(stab.known, false);
  assert.strictEqual(stab.value, 0.5);
  assert.ok(/not yet measured/i.test(stab.note));
});

test("confidenceScore: weights are configurable and renormalised", () => {
  // crank freshness weight; a very-stale item should fall further
  const base = C.confidenceScore({ worstFreshRank: 4, dailyVol: 1e6, buyLimit: 100, roiAfterTax: 10, riskScore: 10 });
  const heavy = C.confidenceScore({ worstFreshRank: 4, dailyVol: 1e6, buyLimit: 100, roiAfterTax: 10, riskScore: 10 }, { freshness: 0.6 });
  assert.ok(heavy.score < base.score, "heavier freshness weight punishes staleness more");
});

test("confidenceScore: factor points sum to the score", () => {
  const r = C.confidenceScore({ worstFreshRank: 1, dailyVol: 5000, buyLimit: 50, roiAfterTax: 4, trend: 0.1, buyShare: 0.45, riskScore: 20 });
  const sum = Math.round(r.factors.reduce((s, f) => s + f.points, 0));
  assert.strictEqual(sum, r.score);
});
