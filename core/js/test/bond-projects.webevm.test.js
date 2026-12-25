import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { launchPace } from "../src/agents/bond-projects.js";
import { artifactsAvailable, loadAnyArtifact, nodeWebevmSession, repoRoot } from "../src/nodefs.js";
import { SavingsWorld, SAVINGS_NODE_OPTIONS } from "../src/scenarios/savings-world.js";
import { communitySettings, growthSettings } from "../sandbox/src/savings/community.js";

const json = (file) => JSON.parse(readFileSync(join(repoRoot(), file)));

test("projects start faster while the BUCK is cheap", () => {
  assert.equal(launchPace(-10_000n, 100), 2_000_000n);     // 1% cheap doubles the pace
  assert.equal(launchPace(10_000n, 100), 0n);
  assert.equal(launchPace(-90_000n, 100), 3_000_000n);
  assert.equal(launchPace(-90_000n, 0), 1_000_000n);
});

test("projects raise dollars, buy BUCKs, pay for the work and sell the homes", { skip: !artifactsAvailable() }, async () => {
  const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
  const sim = new SavingsWorld({ session, identity: (await import("../src/identity.js")).default,
    artifacts: loadAnyArtifact, prices: json("core/js/artifacts/savings-prices.json"),
    urArtifact: json("alberta_buck/sim/artifacts/UniversalRouter.json"),
    sets: communitySettings({ ...growthSettings, "scenario.borrower": "", "scenario.operating_asset_books": 1,
      "scenario.operating_wage_share_pct": 70, "scenario.operating_firm_return_pct": 30, "scenario.operating_wages_follow_basket": 1,
      "scenario.operating_project_pct": 1, "scenario.operating_project_weeks": 4 }) });
  await sim.boot();
  let row;
  while (sim.day <= 63) {
    row = await sim.step();
    assert.ok(BigInt(row.supply_breakdown.holders.other) < 100n);
  }
  const n = (key) => Number(row.operating_economy[`projects_${key}`]) / 1e6;
  assert.ok(n("raised_usdc") > 0 && n("bought_buck") > 0 && n("finished_buck") > 0);
  assert.ok(Math.abs(n("raised_usdc") - n("bought_usdc") - n("waiting_usdc")) < .01);
  assert.ok(n("paid_buck") <= n("bought_buck") && n("paid_buck") >= n("finished_buck") * .99);
  assert.ok(Math.abs(n("launched_buck") - n("unpaid_buck") - n("paid_buck")) < n("paid_buck") * .001);
  assert.equal(row.operating_economy.payroll_arrears_usdc, "0");
  assert.deepEqual(session.mismatches.filter((m) => m.tag !== "credit:issue"), []);
});
