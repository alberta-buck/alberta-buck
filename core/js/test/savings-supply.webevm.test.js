import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadAnyArtifact, artifactsAvailable, repoRoot, nodeWebevmSession } from "../src/nodefs.js";
import { SavingsWorld, SAVINGS_NODE_OPTIONS } from "../src/scenarios/savings-world.js";
import { communitySettings, establishedOperatingSettings } from "../sandbox/src/savings/community.js";
import { row } from "../sandbox/src/savings/model.js";
import { savingsDiagnostics } from "../sandbox/src/savings/diagnostics.js";

const json = (file) => JSON.parse(readFileSync(join(repoRoot(), file)));
test("Savings assigns principal and net balances once, including the passive opening and a supply shock",
  { skip: !artifactsAvailable() }, async () => {
    const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
    const sim = new SavingsWorld({ session, identity: (await import("../src/identity.js")).default,
      artifacts: loadAnyArtifact, prices: json("core/js/artifacts/savings-prices.json"),
      urArtifact: json("alberta_buck/sim/artifacts/UniversalRouter.json"),
      sets: communitySettings({ ...establishedOperatingSettings, "scenario.ticks_per_day": 1,
        "deploy.k0": 0.5, "scenario.borrower": "custom", "machine.accumulation_enabled": true }) });
    await sim.boot();
    const frames = [await sim.step()];
    sim.shock.arm("sell", 50000, 1);
    frames.push(await sim.step());
    for (const frame of frames) {
      const { issuers, holders } = frame.supply_breakdown;
      const { shares, receipts, totalShares, equityBuck } = frame.basket_ownership;
      assert.equal(totalShares, frame.sv.N);
      assert.equal(equityBuck, frame.sv.E);
      assert.equal(shares.treasury, frame.sv.NT);
      assert.equal(receipts.deployer, 5);
      assert.equal(receipts.jubilee_fund, 1);
      assert.equal(receipts.simlp, undefined);
      assert.equal(receipts.treasury, undefined);
      assert.equal(shares.other, undefined);
      assert.equal(Object.values(shares).reduce((sum, n) => sum + BigInt(n), 0n), BigInt(totalShares));
      assert.ok(BigInt(shares.deployer) * 100n > 99n * BigInt(totalShares));
      for (const partition of [issuers, holders]) {
        assert.equal(Object.values(partition).reduce((a, b) => a + BigInt(b), 0n), BigInt(frame.supply));
      }
      assert.equal(issuers.other, "0");
      assert.ok(BigInt(holders.other) < 100n);
      assert.equal(issuers.simlp, "18000000000000");
      assert.equal(issuers.opening_property, frame.operating_economy.mature_opening.settlement.issuer.liability_buck);
      assert.equal(issuers.basket, frame.sv.L);
      assert.equal(BigInt(holders.pool_buck_usdc) + BigInt(holders.pools_token_buck), BigInt(frame.market_diagnostics.pooled_net_buck));
      assert.equal(holders.citizens, frame.operating_economy.citizen_buck);
      assert.equal(holders.businesses, frame.operating_economy.business_buck);
    }
    assert.equal(frames[0].supply_breakdown.issuers.shock, "0");
    assert.ok(BigInt(frames[1].supply_breakdown.issuers.shock) > 0n);
    const report = savingsDiagnostics({ rows: frames.map(row) });
    assert.deepEqual(report.daily[1].basketOwnership, frames[1].basket_ownership);
    assert.deepEqual(report.daily[1].supplyBreakdown, frames[1].supply_breakdown);
  });
