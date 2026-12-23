import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { artifactsAvailable, loadAnyArtifact, nodeWebevmSession, repoRoot } from "../src/nodefs.js";
import { SavingsWorld, SAVINGS_NODE_OPTIONS } from "../src/scenarios/savings-world.js";
import { communitySettings, establishedOperatingSettings } from "../sandbox/src/savings/community.js";

const json = (file) => JSON.parse(readFileSync(join(repoRoot(), file)));

test("opening actors leave while owners and citizens take over their positions", { skip: !artifactsAvailable() }, async () => {
  const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
  const sim = new SavingsWorld({ session, identity: (await import("../src/identity.js")).default,
    artifacts: loadAnyArtifact, prices: json("core/js/artifacts/savings-prices.json"),
    urArtifact: json("alberta_buck/sim/artifacts/UniversalRouter.json"),
    sets: communitySettings({ ...establishedOperatingSettings, "scenario.ticks_per_day": 1, "scenario.borrower": "",
      "scenario.basket_opening_buck": 5_000_000, "deploy.k0": 0.5, "machine.accumulation_enabled": true,
      "scenario.owner_cohorts": 2, "scenario.bootstrap_exit_days": 14, "scenario.bootstrap_exit_start": 1,
      "scenario.bootstrap_floor_pct": 20, "scenario.operating_basket_saving_pct": 25 }) });
  await sim.boot();
  const { simlp, poolUB } = sim.world;
  const first = await sim.step();
  const depth = await session.call(poolUB, "liquidity");
  const issuers = (frame) => Object.fromEntries(Object.entries(frame.supply_breakdown.issuers).map(([k, v]) => [k, BigInt(v)]));
  assert.ok(issuers(first).simlp >= 14_000_000_000_000n);
  let last = first;
  while (sim.day <= 16) {
    last = await sim.step();
    // Every issuer and holder is known. A new wallet missing from the
    // breakdown would appear here.
    assert.ok(BigInt(last.supply_breakdown.holders.other) < 100n, `day ${last.day}`);
    assert.ok(BigInt(last.supply_breakdown.issuers.other) < 100n, `day ${last.day}`);
  }
  const exit = last.bootstrap_exit, before = issuers(first), after = issuers(last);
  assert.equal(before.simlp - after.simlp, BigInt(exit.retired_buck) - (18_000_000_000_000n - before.simlp));
  assert.ok(after.simlp < before.simlp);
  assert.ok(BigInt(exit.sold_position_usdc) > 0n);
  assert.ok(BigInt(exit.simlp_liquidity) < depth);
  // The buyers' position replaces nearly all the depth they paid for.
  assert.ok(await session.call(poolUB, "liquidity") > depth * 99n / 100n);
  // The seed deposit is down to its floor, give or take the integer slices.
  const shares = (frame) => BigInt(frame.basket_ownership.shares.deployer);
  const kept = Number(shares(last) * 10_000n / shares(first)) / 100;
  assert.ok(kept > 19 && kept < 21, `seed deposit kept ${kept}%`);
  assert.ok(BigInt(last.operating_economy.basket_saving_usdc) > 0n);
  assert.ok(BigInt(last.owner_cohorts.income_usdc) > 0n);
  assert.equal(await session.call(sim.world.credit, "balanceOf", [simlp.address]), 1n);
  assert.deepEqual(session.mismatches.filter((m) => m.tag !== "credit:issue"), []);
});
