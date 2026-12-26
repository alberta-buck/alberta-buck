import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { shareSplit } from "../src/agents/firm-shares.js";
import { artifactsAvailable, loadAnyArtifact, nodeWebevmSession, repoRoot } from "../src/nodefs.js";
import { SavingsWorld, SAVINGS_NODE_OPTIONS } from "../src/scenarios/savings-world.js";
import { communitySettings, growthSettings } from "../sandbox/src/savings/community.js";

const json = (file) => JSON.parse(readFileSync(join(repoRoot(), file)));

test("new share capital goes where firms lack it, and to every firm by size otherwise", () => {
  assert.deepEqual(shareSplit(100n, [{ size: 3n, lacks: 30n }, { size: 1n, lacks: 10n }]), [75n, 25n]);
  assert.deepEqual(shareSplit(101n, [{ size: 1n, lacks: 0n }, { size: 1n, lacks: 0n }]), [50n, 51n]);
  assert.deepEqual(shareSplit(100n, [{ size: 1n, lacks: 0n }, { size: 1n, lacks: 5n }]), [0n, 100n]);
});

test("citizens buy shares with spare BUCKs, and firms retire what they issued and pay a yield", { skip: !artifactsAvailable() }, async () => {
  const run = async (sets, days) => {
    const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
    const sim = new SavingsWorld({ session, identity: (await import("../src/identity.js")).default,
      artifacts: loadAnyArtifact, prices: json("core/js/artifacts/savings-prices.json"),
      urArtifact: json("alberta_buck/sim/artifacts/UniversalRouter.json"),
      sets: communitySettings({ ...growthSettings, "scenario.borrower": "", "scenario.operating_firm_credit_days": 60,
        // Citizens open with their reserves full, so what they save is spare.
        "scenario.operating_adoption_start_pct": 20, "scenario.operating_portfolio_pct": 0, "scenario.operating_mid_days": 0,
        // Without asset books, firms issue only to cover bills.
        ...Object.fromEntries(["asset_books", "yield_homes_pct", "outside_trade", "firm_spread_pct", "share_saving_pct", "expecting"].map((key) => [`scenario.operating_${key}`, 0])),
        "scenario.operating_wage_share_pct": 100, ...sets }) });
    await sim.boot();
    const rows = [];
    while (sim.day <= days) {
      const row = await sim.step();
      assert.ok(BigInt(row.supply_breakdown.holders.other) < 100n && BigInt(row.supply_breakdown.issuers.other) < 100n);
      rows.push(row.operating_economy);
    }
    assert.deepEqual(session.mismatches.filter((m) => m.tag !== "credit:issue"), []);
    return rows;
  };
  const days = 35, plain = (await run({}, days)).at(-1);
  const rows = await run({ "scenario.operating_share_saving_pct": 100, "scenario.operating_share_yield_pct": 20,
    "scenario.operating_firm_repay_pct": 100 }, days), last = rows.at(-1);
  // Firms no longer draw and repay the same BUCKs day after day.
  assert.ok(BigInt(plain.firm_issued_buck) < 5n * (BigInt(plain.firm_debt_buck) + BigInt(plain.business_target_buck)));
  assert.equal(plain.shares_bought_buck, undefined);
  assert.ok(BigInt(last.shares_bought_buck) > 0n);
  assert.ok(BigInt(last.shares_paid_buck) > 0n);
  assert.ok(BigInt(last.firm_repaid_buck) >= BigInt(last.shares_retired_buck));
  assert.ok(BigInt(last.firm_debt_buck) < BigInt(plain.firm_debt_buck));
});
