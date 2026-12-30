import assert from "node:assert/strict";
import { test } from "node:test";
import { EXAMPLE, RELIEF, payment, runFarm } from "../sandbox/src/farm/farm.js";

/** Five years of steady prices: `rise` is the yearly rise of the basket, `crops` of farm prices. */
const steady = ({ rise = 0, crops = rise, k = .5 } = {}) => {
  const months = Array.from({ length: 61 }, (_, m) => m), grow = (r) => months.map((m) => (1 + r) ** (m / 12));
  return { k: months.map(() => k), usd: grow(rise), bvib: months.map(() => 1), cad: months.map(() => 1), farm: grow(crops) };
};
const total = (o) => Object.values(o).reduce((a, b) => a + b, 0);

test("the reasons add up to the difference, whatever the farm and prices", () => {
  const farms = [EXAMPLE, { ...EXAMPLE, badYear: 2, badLoss: 100 }, { ...EXAMPLE, renewsIn: 2, renewalRate: 9 },
    { ...EXAMPLE, mortgage: 0 }, { ...EXAMPLE, mortgage: 200_000, sales: 900_000 }, { ...EXAMPLE, mortgage: 3_500_000, lineLimit: 0 }];
  for (const farm of farms) for (const path of [steady(), steady({ rise: .08 }), steady({ rise: .02, crops: -.08 }), steady({ k: .15 })]) {
    const r = runFarm(farm, path);
    assert.ok(Math.abs(total(r.why) - r.ahead) < .01, `${total(r.why)} ${r.ahead}`);
    assert.ok(r.rows.every(({ usual, buck }) => [usual, buck].every((s) => s.mortgage >= -.01 && s.line >= -.01 && s.unpaid >= -.01)));
  }
});

test("a farm with no room to issue is the usual farm", () => {
  const r = runFarm(EXAMPLE, steady({ k: 0 }));
  assert.equal(r.ahead, 0);
  assert.deepEqual(r.rows.at(-1).buck, r.rows.at(-1).usual);
});

test("BUCKs lose their edge as inflation nears the loan rate", () => {
  const free = { ...EXAMPLE, insurance: 0, tradeCost: 0, penaltyMonths: 0, rate: 5, lineRate: 5, savingsRate: 0 };
  const ahead = (rise) => runFarm(free, steady({ rise })).ahead;
  assert.ok(ahead(0) > ahead(.03) && ahead(.03) > ahead(.06) && ahead(.06) > ahead(.09));
  // Over the first month, before either farm has saved, BUCKs and a 5% loan cost the same at about 7.1% inflation.
  const month = (rise) => { const { why } = runFarm({ ...free, sales: 0 }, steady({ rise })); return why; };
  const cost = (rise) => { const w = month(rise); return w.interest + w.relief + w.dearer; };
  assert.ok(cost(0) > 0 && cost(.12) < 0);
  assert.equal(RELIEF, .02);
});

test("K limits what is issued, and a lower K never calls it", () => {
  const path = steady({ k: .5 });
  path.k = path.k.map((k, m) => m > 12 ? .1 : k);
  const { rows } = runFarm({ ...EXAMPLE, mortgage: 3_000_000 }, path);
  assert.ok(rows[1].buck.bucks <= .95 * .5 * EXAMPLE.land + 1 && rows[1].buck.mortgage > 700_000);
  assert.ok(rows[13].buck.bucks > .95 * .1 * EXAMPLE.land * 2);
});

test("a lost harvest hurts both, and the usual farm runs short first", () => {
  const lost = { ...EXAMPLE, badYear: 2, badLoss: 100 };
  const r = runFarm(lost, steady());
  assert.ok(r.shortMonths.usual > 0 && r.shortMonths.buck < r.shortMonths.usual);
  assert.ok(r.rows.at(-1).usual.worth < runFarm(EXAMPLE, steady()).rows.at(-1).usual.worth);
});

test("the payment repays the loan", () => {
  let owed = 1000;
  for (let m = 0; m < 24; m++) owed = owed * (1 + .06 / 12) - payment(1000, 6, 24);
  assert.ok(Math.abs(owed) < 1e-9);
  assert.equal(payment(1200, 0, 12), 100);
  assert.equal(payment(0, 6, 12), 0);
});
