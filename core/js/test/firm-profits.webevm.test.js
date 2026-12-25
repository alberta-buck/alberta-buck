import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buyFromEachOther, settleDifferences } from "../src/agents/amounts.js";
import { FirmProfits } from "../src/agents/firm-profits.js";
import { OperatingEconomy } from "../src/agents/operating-economy.js";
import { FirmTurnover } from "../src/agents/firm-turnover.js";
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

test("losing firms close, faster in hard times, and leave the better ones", () => {
  const costs = .8, year = (firms, at) => Array.from({ length: 52 }, () => firms.step(at)).reduce((a, b) => a + b, 0);
  const steady = new FirmTurnover({ spreadPct: 25, switchPct: 50, costs });
  const closing = year(steady, costs);
  assert.ok(closing > .03 && closing < .07, `${closing} of assets close a year`);
  assert.ok(Math.abs(steady.productivity - 1) < .001, "output starts level");
  const hard = new FirmTurnover({ spreadPct: 25, switchPct: 50, costs });
  assert.ok(year(hard, .95) > closing * 1.5 && hard.productivity > 1);
  assert.equal(year(new FirmTurnover({ spreadPct: 0, switchPct: 50, costs }), costs), 0);
});

test("firms sell abroad what is left and bring in what is missing", async () => {
  const profits = new FirmProfits({ wagePct: 70, trade: true }), firm = { wallet: { key: "firm", address: "0x1" } };
  let cash = 1_000n;
  const world = { usdc: {}, fiatIn: async (key, amount) => { cash += amount; },
    netSettlementOps: { payExact: async (from, to, amount) => { cash -= amount; } } };
  const economy = { balance: async () => cash }, fair = { num: 1n, den: 1n }, row = { unsold: 1_300n };
  await profits.tradeAbroad(world, economy, firm, row, fair, 500n);
  assert.deepEqual([cash, row.unsold, profits.exported], [1_100n, 1_200n, 100n]);
  row.unsold = -13_000n;            // a firm keeps its wage money
  await profits.tradeAbroad(world, economy, firm, row, fair, 500n);
  assert.deepEqual([cash, row.unsold, profits.imported], [500n, -12_400n, 600n]);
});

test("citizens set savings aside weekly until their BUCK cushion is full", async () => {
  const released = [], economy = Object.assign(Object.create(OperatingEconomy.prototype), { cushionSavings: 0n, citizen: {}, midTerm: { address: "mid" },
    usdcFlows: { release: async (world, from, to, amount) => { released.push(amount); return amount; } },
    protectedCash: () => 40n, balance: async (world, wallet, token) => token ? 50n : held });
  Object.defineProperty(economy, "midTarget", { value: 1_400n });
  let held = 100n;
  const quote = async () => ({ price_num: 1n, price_den: 1n });
  await economy.fillCushion({ usdc: {} }, quote);
  assert.deepEqual([released, economy.cushionSavings], [[90n], 90n]);     // a 13th of the gap, less cash already waiting
  held = 1_400n;
  await economy.fillCushion({ usdc: {} }, quote);
  assert.equal(released.length, 1);
});

test("firms earn a profit, renew their assets and pay owners, who spend it", { skip: !artifactsAvailable() }, async () => {
  const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
  const sim = new SavingsWorld({ session, identity: (await import("../src/identity.js")).default,
    artifacts: loadAnyArtifact, prices: json("core/js/artifacts/savings-prices.json"),
    urArtifact: json("alberta_buck/sim/artifacts/UniversalRouter.json"),
    sets: communitySettings({ ...growthSettings, "scenario.borrower": "", "scenario.operating_asset_books": 1,
      "scenario.operating_wage_share_pct": 70, "scenario.operating_firm_spread_pct": 25, "scenario.operating_outside_trade": 1, "scenario.operating_firm_return_pct": 20, "scenario.operating_firm_repay_wear_pct": 100,
      "scenario.operating_sellers_spend_pct": 100, "scenario.operating_wages_follow_basket": 1 }) });
  await sim.boot();
  let row;
  while (sim.day <= 42) {
    row = await sim.step();
    assert.ok(BigInt(row.supply_breakdown.holders.other) < 100n && BigInt(row.supply_breakdown.issuers.other) < 100n);
  }
  const op = row.operating_economy, n = (key) => Number(op[key]) / 1e6;
  console.log(Object.fromEntries(Object.keys(op).filter((k) => /^(firm|asset_|closed|scrap|dividends)/.test(k) && /_buck$|_usdc$|_ppm$/.test(k)).map((k) => [k, Math.round(n(k))])));
  assert.ok(Math.abs(n("firm_output_buck") - n("firm_wages_buck") - n("firm_wear_buck") - n("firm_insurance_buck") - n("firm_profit_buck"))
    < n("firm_output_buck") * .03, "profit is what output leaves after wages, wear and insurance");
  // What people earn comes back as sales of about what firms made.
  assert.ok(Math.abs(n("firm_sales_buck") / n("firm_output_buck") - 1) < .15, `${n("firm_sales_buck")} sold of ${n("firm_output_buck")}`);
  assert.ok(n("firm_profit_buck") > 0 && n("firm_dividends_buck") > 0 && n("dividends_usdc") > 0);
  // Only losing firms let their assets run down, and some of them close.
  const renewed = n("asset_renewed_buck") / n("asset_worn_buck");
  assert.ok(renewed > .8 && renewed < 1, `${renewed} of wear renewed`);
  assert.ok(n("closed_assets_buck") > 0 && n("scrapped_assets_buck") < n("closed_assets_buck"));
  assert.ok(n("closed_owed_buck") > 0 && n("closed_owed_buck") < n("firm_debt_buck") * .05);
  assert.ok(n("asset_own_buck") > 0 && n("asset_own_buck") < n("asset_bought_buck"));
  assert.ok(n("exports_usdc") + n("imports_usdc") < n("firm_output_buck") * .1);
  assert.equal(op.spending_arrears_usdc, "0");
  assert.equal(op.payroll_arrears_usdc, "0");
  assert.deepEqual(session.mismatches.filter((m) => m.tag !== "credit:issue"), []);
});
