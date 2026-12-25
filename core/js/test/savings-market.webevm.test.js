import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { assetsWorthTheYield, lentShare } from "../src/agents/asset-books.js";
import { heldPpm, trustedBp } from "../src/agents/operating-economy.js";
import { SavingsMarket, USUAL_YIELD, appetite } from "../src/agents/savings-market.js";
import { artifactsAvailable, loadAnyArtifact, nodeWebevmSession, repoRoot } from "../src/nodefs.js";
import { SavingsWorld, SAVINGS_NODE_OPTIONS } from "../src/scenarios/savings-world.js";
import { communitySettings, growthSettings } from "../sandbox/src/savings/community.js";

const json = (file) => JSON.parse(readFileSync(join(repoRoot(), file)));

test("less is wanted as the yield rises, and firms borrow what they need", () => {
  assert.equal(appetite(USUAL_YIELD), 1);
  assert.ok(appetite(.08) < .4 && appetite(-.02) > 2);
  assert.ok(assetsWorthTheYield({ k: .5, rate: .06 }) < assetsWorthTheYield({ k: .5, rate: .03 }));
  assert.ok(lentShare(.5) > .1 && lentShare(.5) < .25 && lentShare(.9) < .5);     // never the 85% K would allow
});

test("payments in BUCKs spread while the price is steady, and shrink faster when it is not", () => {
  const year = (bvib) => Array.from({ length: 52 }).reduce((bp) => trustedBp(bp, bvib, 50), 2_000);
  assert.ok(year(1) > 2_600 && year(1) < 3_000);
  assert.ok(Math.abs(year(1.03) - 2_000) < 1);
  assert.ok(2_000 - year(1.2) > year(1) - 2_000);
});

test("people wait while the BUCK is dear and stock up while it is cheap", () => {
  assert.equal(heldPpm(.5, 0), 1_000_000n);
  assert.equal(heldPpm(1, 9), 1_000_000n);
  assert.ok(heldPpm(.95, 9) < 650_000n && heldPpm(1.05, 9) > 1_500_000n);
  assert.ok(heldPpm(.02, 9) < 1_000n && heldPpm(5, 9) < 5_000_000n);
});

test("the yield rises when more is wanted than saved", async () => {
  const economy = { openingYearlyWages: () => 365_000_000_000n, businesses: [{}],
    usdcFlows: { frame: () => ({ payroll_usdc: "1000000000", saved_usdc: "0" }) } };
  const market = new SavingsMarket({ homesPct: 0 });
  market.wanted = 500_000_000n;
  await market.close({}, economy);
  assert.ok(market.rate > USUAL_YIELD);
  await market.close({}, economy);          // nothing new earned, nothing wanted
  assert.equal(market.lastWanted, 0n);
});

test("firms, projects and homes share citizens' savings at one yield", { skip: !artifactsAvailable() }, async () => {
  const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
  const sim = new SavingsWorld({ session, identity: (await import("../src/identity.js")).default,
    artifacts: loadAnyArtifact, prices: json("core/js/artifacts/savings-prices.json"),
    urArtifact: json("alberta_buck/sim/artifacts/UniversalRouter.json"),
    sets: communitySettings({ ...growthSettings, "scenario.borrower": "", "scenario.operating_asset_books": 1, "scenario.operating_improvement_pct": 0,
      "scenario.operating_yield_homes_pct": 3, "scenario.operating_wage_share_pct": 70, "scenario.operating_outside_trade": 1,
      "scenario.operating_wages_follow_basket": 1, "scenario.operating_project_pct": 1, "scenario.operating_project_weeks": 8 }) });
  await sim.boot();
  let row;
  while (sim.day <= 63) row = await sim.step();
  const op = row.operating_economy, n = (key) => Number(op[key]) / 1e6;
  assert.ok(n("yield_ppm") > -.02 && n("yield_ppm") < .2 && n("yield_ppm") !== USUAL_YIELD);
  assert.ok(n("market_homes_usdc") > 0 && n("projects_raised_usdc") > 0 && n("asset_bought_buck") > 0);
  assert.ok(n("released_usdc") >= n("market_shares_usdc") + n("market_homes_usdc") + n("projects_raised_usdc"));
  assert.equal(op.spending_arrears_usdc, "0");
  assert.equal(op.payroll_arrears_usdc, "0");
  assert.deepEqual(session.mismatches.filter((m) => m.tag !== "credit:issue"), []);
});
