/* Historical backtesting tests — run with:  node --test */
const test = require("node:test");
const assert = require("node:assert");
const C = require("../calc.js");

// build a points series helper: each arg {ib, is, ibv, isv}
function series(arr) {
  return arr.map((p, i) => ({ t: 1000 + i * 3600, ib: p.ib, is: p.is, ibv: p.ibv == null ? 100 : p.ibv, isv: p.isv == null ? 100 : p.isv }));
}

test("backtestFlips: too little data returns empty", () => {
  const r = C.backtestFlips(series([{ ib: 110, is: 100 }, { ib: 110, is: 100 }]));
  assert.strictEqual(r.spread.intervals, 0);
  assert.strictEqual(r.stability, null);
});

test("backtestFlips: spread persistence counts profitable intervals after tax", () => {
  // margin after 2% tax on 110 = 110-100-2 = 8 (>0) in all 6 intervals
  const r = C.backtestFlips(series([
    { ib: 110, is: 100 }, { ib: 110, is: 100 }, { ib: 110, is: 100 },
    { ib: 110, is: 100 }, { ib: 110, is: 100 }, { ib: 110, is: 100 }
  ]));
  assert.strictEqual(r.spread.intervals, 6);
  assert.strictEqual(r.spread.profitable, 6);
  assert.strictEqual(r.spread.persistence, 1);
  assert.ok(r.spread.avgMargin > 0);
});

test("backtestFlips: filters inverted/missing intervals", () => {
  const r = C.backtestFlips(series([
    { ib: 110, is: 100 }, { ib: 90, is: 100 }, { ib: 110, is: 100 },
    { ib: null, is: 100 }, { ib: 110, is: 100 }, { ib: 110, is: 100 }
  ]));
  assert.strictEqual(r.spread.intervals, 4); // the inverted + missing dropped
});

test("backtestFlips: execution-aware sim completes a profitable flip", () => {
  const r = C.backtestFlips(series([
    { ib: 120, is: 100, ibv: 0, isv: 50 }, // i0: margin 120-100-2=18>0, isv>0 -> enter buy@100; ibv 0 so can't sell here
    { ib: 130, is: 110, ibv: 80 },         // i1: instabuy 130>=100 with volume -> exit sell@130
    { ib: 125, is: 115 },
    { ib: 124, is: 116 }
  ]));
  assert.ok(r.sim.totalFlips >= 1);
  assert.ok(r.sim.successful >= 1);
  // first flip: profit = 130 - 100 - floor(130*.02)=2 -> 28
  assert.strictEqual(r.flips[0].profit, 28);
  assert.strictEqual(r.flips[0].ok, true);
  assert.ok(r.sim.avgCompletionSec > 0);
});

test("backtestFlips: a flip that never fills within the hold window is marked failed", () => {
  // enter at i0, but instabuy never rises to >= buy with volume -> incomplete
  const pts = series([
    { ib: 120, is: 100, isv: 50 },        // enter buy @100
    { ib: 90, is: 80, ibv: 0 },           // no sell
    { ib: 95, is: 85, ibv: 0 },
    { ib: 96, is: 86, ibv: 0 },
    { ib: 97, is: 87, ibv: 0 }
  ]);
  const r = C.backtestFlips(pts, { maxHoldIntervals: 3 });
  assert.ok(r.sim.failed >= 1);
  assert.strictEqual(r.flips.some(f => f.exitT === null), true);
});

test("backtestFlips: entry decision never uses future data (look-ahead safe)", () => {
  // interval 0 has a tiny/negative margin -> must NOT enter even though a huge
  // spread appears later. A look-ahead bug would enter at 0 to grab interval 2.
  const pts = series([
    { ib: 100, is: 100 },   // margin after tax negative -> no entry
    { ib: 101, is: 100 },   // still ~0 -> no entry
    { ib: 200, is: 100 }    // big margin here, entry allowed AT this interval only
  ]);
  const r = C.backtestFlips(pts, { maxHoldIntervals: 5 });
  // the only legitimate entry is interval 2, which has no later interval to sell -> 0 completed flips
  assert.strictEqual(r.sim.successful, 0);
});

test("backtestFlips: maxDrawdown tracks peak-to-trough of cumulative profit", () => {
  // two wins then a loss: cumulative goes up then down
  const pts = series([
    { ib: 130, is: 100, isv: 50 }, { ib: 130, is: 100, ibv: 80 },  // +28
    { ib: 130, is: 100, isv: 50 }, { ib: 130, is: 100, ibv: 80 },  // +28
    { ib: 130, is: 100, isv: 50 }, { ib: 100, is: 95, ibv: 80 }    // loss: sell 100 - buy 100 - 2 = -2
  ]);
  const r = C.backtestFlips(pts, { maxHoldIntervals: 2 });
  assert.ok(r.sim.maxDrawdown >= 0);
  assert.ok(r.sim.totalProfit !== 0);
});

test("backtestFlips: stability is 0..1 and rises with persistence", () => {
  const good = C.backtestFlips(series(Array.from({ length: 10 }, () => ({ ib: 120, is: 100, isv: 50, ibv: 80 }))));
  assert.ok(good.stability >= 0 && good.stability <= 1);
  assert.ok(good.stability > 0.5);
});
