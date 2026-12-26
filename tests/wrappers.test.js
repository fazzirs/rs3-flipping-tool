/* Tests for the extracted UI-wrapper cores: scenarioFill + detailConfidence.
 * Run with:  node --test */
const test = require("node:test");
const assert = require("node:assert");
const C = require("../calc.js");

/* ---- scenarioFill (scenCalc core) ---- */
test("scenarioFill: uses the quiet-side volume when side data exists", () => {
  // 30m window, quieter side 1000, participation 0.5 -> liquidity cap 500
  const r = C.scenarioFill({ entry: 100, buyLimit: 1e9, stack: 0, windowMin: 30, sideVols: { quieter: 1000 }, dailyVol: 9e9, participation: 0.5 });
  assert.strictEqual(r.basis, "window");
  assert.strictEqual(r.qty, 500);
  assert.strictEqual(r.boundBy, "liquidity");
  assert.strictEqual(r.participation, 0.5);
});

test("scenarioFill: NO side data -> daily-scaled fallback (the previously-untested path)", () => {
  // no sideVols: daily 24000 over a 60m window = 1000 in-window; *0.5 participation = 500
  const r = C.scenarioFill({ entry: 100, buyLimit: 1e9, stack: 0, windowMin: 60, sideVols: null, dailyVol: 24000, participation: 0.5 });
  assert.strictEqual(r.basis, "daily-fallback");
  assert.strictEqual(r.qty, 500); // floor(0.5 * 24000 * 60/1440)
  assert.strictEqual(r.boundBy, "liquidity");
});

test("scenarioFill: fallback still bounded by buy limit and capital", () => {
  // daily huge, but buy limit 100 binds
  const lim = C.scenarioFill({ entry: 10, buyLimit: 100, stack: 0, windowMin: 240, sideVols: null, dailyVol: 1e9, participation: 0.5 });
  assert.strictEqual(lim.qty, 100);
  assert.strictEqual(lim.boundBy, "buy-limit");
  // capital 1000 / entry 10 = 100 caps it
  const cap = C.scenarioFill({ entry: 10, buyLimit: 1e9, stack: 1000, windowMin: 240, sideVols: null, dailyVol: 1e9, participation: 0.5 });
  assert.strictEqual(cap.qty, 100);
  assert.strictEqual(cap.boundBy, "capital");
});

test("scenarioFill: defaults participation to 0.5 when not given / invalid", () => {
  const r = C.scenarioFill({ entry: 1, buyLimit: 1e9, stack: 0, windowMin: 1440, sideVols: { quieter: 1000 } });
  assert.strictEqual(r.participation, 0.5);
  assert.strictEqual(r.qty, 500);
});

test("scenarioFill: a custom participation factor is honoured", () => {
  const r = C.scenarioFill({ entry: 1, buyLimit: 1e9, stack: 0, windowMin: 1440, sideVols: { quieter: 1000 }, participation: 0.25 });
  assert.strictEqual(r.qty, 250);
});

/* ---- detailConfidence (confidence() core) ---- */
test("detailConfidence: strong item scores high, low=false, risk low", () => {
  const d = C.detailConfidence({ worstFreshRank: 0, dailyVol: 1e6, buyLimit: 100, roi: 8, vol1h: 2000, buyShare: 0.5, spreadPct: 5 });
  assert.ok(d.score >= 70, "got " + d.score);
  assert.strictEqual(d.low, false);
  assert.strictEqual(d.risk.tier, "low");
  assert.ok(Array.isArray(d.factors) && d.factors.length === 7);
});

test("detailConfidence: stale thin item scores low, low=true, with risk reasons", () => {
  const d = C.detailConfidence({ worstFreshRank: 4, dailyVol: 50, buyLimit: 100, roi: 0.2, vol1h: 0, buyShare: null, spreadPct: 2 });
  assert.ok(d.score < 50, "got " + d.score);
  assert.strictEqual(d.low, true);
  assert.ok(d.risk.reasons.length > 0);
});

test("detailConfidence: factor breakdown is internally consistent (points sum to score)", () => {
  const d = C.detailConfidence({ worstFreshRank: 1, dailyVol: 5000, buyLimit: 50, roi: 4, vol1h: 100, buyShare: 0.45, spreadPct: 6 });
  const sum = Math.round(d.factors.reduce((s, f) => s + f.points, 0));
  assert.strictEqual(sum, d.score);
  // every factor carries the fields the detail page renders
  d.factors.forEach(f => {
    assert.ok(typeof f.label === "string" && f.label.length);
    assert.ok(typeof f.known === "boolean");
    assert.ok(typeof f.note === "string");
    assert.ok(typeof f.weight === "number");
  });
});

test("detailConfidence: historical-stability factor is neutral + flagged unknown (not fabricated)", () => {
  const d = C.detailConfidence({ worstFreshRank: 0, dailyVol: 1e6, buyLimit: 100, roi: 8 });
  const stab = d.factors.find(f => f.key === "stability");
  assert.strictEqual(stab.known, false);
  assert.strictEqual(stab.value, 0.5);
});
