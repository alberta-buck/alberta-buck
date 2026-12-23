import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadAnyArtifact, artifactsAvailable, repoRoot, nodeWebevmSession } from "../src/nodefs.js";
import { SavingsWorld, SAVINGS_NODE_OPTIONS } from "../src/scenarios/savings-world.js";
import { communitySettings, establishedOperatingSettings } from "../sandbox/src/savings/community.js";

const json = (file) => JSON.parse(readFileSync(join(repoRoot(), file)));
let identity;
try { identity = (await import("../src/identity.js")).default; } catch { /* kernel unavailable */ }
const skip = !identity || !artifactsAvailable() ? "build kernels and contract artifacts first" : false;

test("opening basket BUCK scales only deployer TOKEN deposits across mature WebEVM starts", { skip }, async () => {
  async function start(openingBuck) {
    const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
    const sets = communitySettings({ ...establishedOperatingSettings, "scenario.ticks_per_day": 1,
      "scenario.borrower": "custom", "scenario.basket_opening_buck": openingBuck });
    const sim = new SavingsWorld({ session, identity, artifacts: loadAnyArtifact,
      prices: json("core/js/artifacts/savings-prices.json"),
      urArtifact: json("alberta_buck/sim/artifacts/UniversalRouter.json"), sets });
    await sim.boot();
    const info = await sim.info();
    const frame = await sim.step();
    const seed = sim.world.tokens.map((t) => t.seedTok);
    const referenceDepths = await Promise.all(sim.world.tokens.map((t) => session.call(t.poolUsdc, "liquidity")));
    return { info, frame, seed, referenceDepths };
  }

  const normal = await start(undefined);
  const smaller = await start(5_000_000);
  assert.equal(normal.info.basket_opening_buck, 50_000_000);
  assert.equal(smaller.info.basket_opening_buck, 5_000_000);

  const normalShares = BigInt(normal.frame.basket_ownership.shares.deployer);
  const smallerShares = BigInt(smaller.frame.basket_ownership.shares.deployer);
  assert.ok(normalShares > 0n && smallerShares > 0n);
  const ratio = Number(normalShares) / Number(smallerShares);
  assert.ok(ratio > 9.5 && ratio < 10.5, `deployer shares should scale about 10:1, got ${ratio}`);

  assert.equal(normal.frame.supply_breakdown.issuers.simlp, "18000000000000");
  assert.equal(smaller.frame.supply_breakdown.issuers.simlp, "18000000000000");
  assert.equal(normal.frame.market_diagnostics.pool_liquidity, smaller.frame.market_diagnostics.pool_liquidity);
  assert.deepEqual(normal.referenceDepths, smaller.referenceDepths);
  for (const [i, amount] of normal.seed.entries()) {
    const remainder = amount - 10n * smaller.seed[i];
    assert.ok(remainder >= 0n && remainder < 10n);
  }
});

test("invalid basket opening BUCK settings fail at construction", () => {
  const base = { prices: { start: "2020-01-01", tokens: [{ sym: "FOOD" }],
    series: { history: [[1]], revert: [[1]] } } };
  for (const value of [0, -1, 5_000_000.5]) {
    assert.throws(() => new SavingsWorld({ ...base, sets: { "scenario.basket_opening_buck": value } }),
      /Opening basket deposit must be a positive whole number of BUCK/);
  }
});
