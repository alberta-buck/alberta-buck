import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buyFromEachOther, settleDifferences } from "../src/agents/amounts.js";
import { artifactsAvailable, loadAnyArtifact, nodeWebevmSession, repoRoot } from "../src/nodefs.js";
import { SavingsWorld, SAVINGS_NODE_OPTIONS } from "../src/scenarios/savings-world.js";
import { communitySettings, growthSettings } from "../sandbox/src/savings/community.js";

const json = (file) => JSON.parse(readFileSync(join(repoRoot(), file)));

test("firms that buy from each other need only the difference", () => {
  // Bought in proportion to size, renewal costs the group nothing.
  const even = buyFromEachOther([400n, 250n, 100n], [0n, 0n, 0n], [40n, 25n, 10n]);
  assert.deepEqual(even.paid, [400n, 250n, 100n]);
  assert.deepEqual(settleDifferences(even), []);
  // One that buys more than it sells pays the difference from its own money.
  const more = buyFromEachOther([800n, 250n, 100n], [1_000n, 0n, 0n], [40n, 25n, 10n]);
  assert.deepEqual(more.paid, [800n, 250n, 100n]);
  const moved = settleDifferences(more).reduce((sum, [from, , amount]) => { assert.equal(from, 0); return sum + amount; }, 0n);
  assert.ok(800n - more.sold[0] - moved <= 2n);      // rounding
  // Without that money it buys less, and nobody pays what they do not have.
  const spare = [50n, 0n, 0n], short = buyFromEachOther([800n, 250n, 100n], spare, [40n, 25n, 10n]);
  assert.ok(short.paid[0] < 800n && short.paid[0] > 0n);
  short.paid.forEach((amount, i) => assert.ok(amount <= spare[i] + short.sold[i]));
});

test("firms earn a profit, renew their assets and pay owners, who spend it", { skip: !artifactsAvailable() }, async () => {
  const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
  const sim = new SavingsWorld({ session, identity: (await import("../src/identity.js")).default,
    artifacts: loadAnyArtifact, prices: json("core/js/artifacts/savings-prices.json"),
    urArtifact: json("alberta_buck/sim/artifacts/UniversalRouter.json"),
    sets: communitySettings({ ...growthSettings, "scenario.borrower": "", "scenario.operating_asset_books": 1,
      "scenario.operating_wage_share_pct": 70, "scenario.operating_firm_return_pct": 20, "scenario.operating_firm_repay_wear_pct": 100,
      "scenario.operating_sellers_spend_pct": 100, "scenario.operating_wages_follow_basket": 1 }) });
  await sim.boot();
  let row;
  while (sim.day <= 42) {
    row = await sim.step();
    assert.ok(BigInt(row.supply_breakdown.holders.other) < 100n && BigInt(row.supply_breakdown.issuers.other) < 100n);
  }
  const op = row.operating_economy, n = (key) => Number(op[key]) / 1e6;
  console.log(Object.fromEntries(Object.keys(op).filter((k) => /^(firm_|asset_|dividends)/.test(k) && /_buck$|_usdc$/.test(k)).map((k) => [k, Math.round(n(k))])));
  assert.ok(Math.abs(n("firm_sales_buck") - n("firm_wages_buck") - n("firm_wear_buck") - n("firm_insurance_buck") - n("firm_profit_buck"))
    < n("firm_sales_buck") * .02, "profit is what sales leave after wages, wear and insurance");
  assert.ok(n("firm_profit_buck") > 0 && n("firm_dividends_buck") > 0 && n("dividends_usdc") > 0);
  assert.ok(n("asset_renewed_buck") > n("asset_worn_buck") * .98);
  assert.ok(n("asset_own_buck") > 0 && n("asset_own_buck") < n("asset_bought_buck"));
  assert.equal(op.spending_arrears_usdc, "0");
  assert.equal(op.payroll_arrears_usdc, "0");
  assert.deepEqual(session.mismatches.filter((m) => m.tag !== "credit:issue"), []);
});
