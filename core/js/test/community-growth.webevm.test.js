import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { liquidityStep } from "../src/agents/community-liquidity.js";
import { OwnerCohorts, ownerCohortSettings } from "../src/agents/owner-cohorts.js";
import { artifactsAvailable, loadAnyArtifact, nodeWebevmSession, repoRoot } from "../src/nodefs.js";
import { SavingsWorld, SAVINGS_NODE_OPTIONS } from "../src/scenarios/savings-world.js";
import { trimHistory } from "../src/webevm.js";
import { communitySettings, growthSettings } from "../sandbox/src/savings/community.js";

const json = (file) => JSON.parse(readFileSync(join(repoRoot(), file)));

test("trading depth closes its gap slowly and never shrinks", () => {
  assert.equal(liquidityStep({ dailyWages: 10n, days: 30, reserve: 400n }), 0n);
  assert.equal(liquidityStep({ dailyWages: 10_100n, days: 10, reserve: 100_000n }), 33n);
  assert.equal(liquidityStep({ dailyWages: 1_000_000n, days: 30, reserve: 100_000n }), 1_000n);
});

test("a new citizen brings the chosen share of a founder's mortgage", () => {
  const owners = new OwnerCohorts(ownerCohortSettings({ "scenario.owner_cohorts": 4, "scenario.owner_newcomer_loan_pct": 50 }));
  owners.operating = { initialCitizens: 10_000 };
  assert.equal(owners.newcomerLoan(), 2_000_000_000n);      // half of 40M over 10,000 citizens
  assert.equal(owners.newcomerLoan(100), 4_000_000_000n);
});

test("firms draw on their assets, citizens deepen the pool and old blocks are dropped", { skip: !artifactsAvailable() }, async () => {
  const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
  const sim = new SavingsWorld({ session, identity: (await import("../src/identity.js")).default,
    artifacts: loadAnyArtifact, prices: json("core/js/artifacts/savings-prices.json"),
    urArtifact: json("alberta_buck/sim/artifacts/UniversalRouter.json"),
    sets: communitySettings({ ...growthSettings, "scenario.borrower": "", "scenario.bootstrap_exit_days": 14,
      "scenario.bootstrap_exit_start": 1, "scenario.operating_firm_assets_pct": 100, "scenario.operating_firm_credit_days": 60,
      "scenario.operating_adoption_end_pct": 60, "scenario.operating_adoption_days": 5,
      "scenario.liquidity_wage_days": 90, "scenario.owner_newcomer_loan_pct": 100 }) });
  await sim.boot();
  const { poolUB } = sim.world;
  let last, depth;
  while (sim.day <= 21) {
    if (sim.day === 16) depth = await session.call(poolUB, "liquidity");
    last = await sim.step();
    assert.ok(BigInt(last.supply_breakdown.holders.other) < 100n, `day ${last.day}`);
    assert.ok(BigInt(last.supply_breakdown.issuers.other) < 100n, `day ${last.day}`);
  }
  const op = last.operating_economy;
  assert.ok(BigInt(op.firm_issued_buck) > 0n);
  assert.equal(last.supply_breakdown.issuers.businesses, op.firm_debt_buck);
  assert.ok(BigInt(op.firm_debt_buck) <= BigInt(op.firm_pledged_buck));
  assert.ok(await session.call(poolUB, "liquidity") > depth);
  assert.ok(BigInt(last.community_liquidity.savings_usdc) > 0n);
  assert.ok(BigInt(last.owner_cohorts.arrived_loans_usdc) > 0n);
  assert.deepEqual(session.mismatches.filter((m) => m.tag !== "credit:issue"), []);

  // Genesis and the last week stay readable. The rest is gone.
  const block = (n) => session.client.getBlock({ blockNumber: n });
  const head = await session.client.getBlockNumber();
  assert.equal((await block(0n)).timestamp, SAVINGS_NODE_OPTIONS.genesisTimestamp);
  await assert.rejects(block(5n));
  const before = await sim.frame(sim.day - 1);
  await trimHistory(session, Number(head));
  assert.deepEqual(await sim.frame(sim.day - 1), before);
  assert.equal((await block(head)).number, head);
  await assert.rejects(block(head - 1n));
  await sim.step();
});
