import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { settleOperatingOpening } from "../src/agents/operating-opening.js";
import { LegacyPropertyOwner } from "../src/agents/operating-owner.js";
import { advanceTime } from "../src/buckworld.js";
import { observeNetMarket } from "../src/net-market-quote.js";
import { nodeWebevmSession } from "../src/nodefs.js";
import { buildEquilibriumWorld } from "../src/scenarios/eqworld.js";

let identity;
try { identity = await import("../src/identity.js"); } catch { /* node kernel not built */ }
const bundle = new URL("../artifacts/bundle.mjs", import.meta.url);
const skip = !identity ? "identity kernel not built" : !existsSync(bundle) ? "sandbox artifacts not built" : false;
const RAW = 1_000_000n;

test("an active opening owner spends its retained proceeds and retires insured principal", { skip }, async () => {
  const { artifact } = await import(bundle);
  const s = await nodeWebevmSession({ blockSeconds: 1 });
  const urArtifact = JSON.parse(readFileSync(new URL("../../../alberta_buck/sim/artifacts/UniversalRouter.json", import.meta.url)));
  const world = await buildEquilibriumWorld(s, artifact, { identity, urArtifact, withDesk: true,
    params: { k0: 620_000_000_000_000_000n }, targetBuck: 10_000_000n * RAW,
  });
  const { buck, usdc, netCreditOps, poolUB, fees, machine: { parity } } = world;
  const key = { address: "operating:legacy-property-buyer" };
  const { address } = await world.proxyFor(key);
  const opening = 6_000_000n * RAW;
  await world.fiatIn(key, opening);
  const settlement = await settleOperatingOpening(world, [{
    wallet: { key, address }, buck: opening, usdc: opening,
  }], { reference: { num: 1n, den: 1n } });

  const passive = new LegacyPropertyOwner(settlement, 0);
  assert.equal((await passive.step(world, 1)).status, "passive");

  const active = new LegacyPropertyOwner(settlement, 10);
  const owner = active.snapshot();
  const cash = () => s.call(usdc, "balanceOf", [owner.address]);
  const supply = () => s.call(buck, "totalSupply");
  const issued = () => netCreditOps.facility(owner.credit_id).then((facility) => facility.issued);
  assert.equal(owner.initial_reserve_usdc, opening / 10n);
  assert.equal(owner.encumbered_usdc, opening - owner.initial_reserve_usdc);
  const principal = await issued();
  const chainSupply = await supply();
  const quote = await observeNetMarket(s, buck, usdc, poolUB, fees.ub);
  const sold = quote.reserve_buck / 12n;
  assert.ok(sold < opening);
  await world.sellBuck(sold, key, { tag: "test:discount" });
  // Let the reference's TWAP catch up, and publish the fresh dollar book.
  await advanceTime(world, Number(await s.call(world.basket, "twapWindow")) + 1);
  await s.send(parity, "observe");
  assert.ok(await s.call(parity, "fresh"));
  assert.ok(await s.call(parity, "valueUsdc") > 0n);

  const quoteReduction = netCreditOps.quoteReduction;
  netCreditOps.quoteReduction = async (...args) => {
    const [relief, liquidity] = await quoteReduction(...args);
    return [relief, liquidity, true];
  };
  try {
    assert.equal((await active.step(world, 1)).spent_usdc, 0n);
  } finally {
    netCreditOps.quoteReduction = quoteReduction;
  }
  assert.equal(await cash(), opening);
  assert.equal(await issued(), principal);

  // The pool purchase succeeds while the settlement planner briefly blocks.
  // The owner must retry with the purchased inventory before bidding again.
  const retireHousehold = netCreditOps.retireHousehold;
  netCreditOps.retireHousehold = async () => ({ status: "fund-liquidity", retired: 0n, settlements: [] });
  let funded;
  try {
    funded = await active.step(world, 2);
  } finally {
    netCreditOps.retireHousehold = retireHousehold;
  }
  assert.equal(funded.retired_buck, 0n);
  assert.ok(funded.working_buck > 0n);
  assert.equal(await issued(), principal);
  assert.deepEqual(await active.step(world, 2), funded);

  const result = await active.step(world, 3);
  assert.equal(result.status, "retired", JSON.stringify(result, (_, x) => typeof x === "bigint" ? String(x) : x));
  assert.ok(result.spent_usdc > 0n && result.spent_usdc <= owner.initial_reserve_usdc / 30n);
  assert.equal(result.spent_usdc, funded.spent_usdc);
  assert.equal(result.bought_buck, funded.bought_buck);
  assert.ok(result.spent_usdc * result.reference.den * 100n <= result.bought_buck * result.reference.num * 98n);
  assert.ok(result.retired_buck > 0n);
  assert.equal(result.spent_usdc, opening - await cash());
  assert.equal(result.retired_buck, principal - await issued());
  assert.equal(chainSupply - await supply(), result.retired_buck);
  assert.equal(await s.call(usdc, "balanceOf", [owner.address]), owner.encumbered_usdc + result.remaining_reserve_usdc);
  assert.deepEqual(await active.step(world, 3), result);

  await advanceTime(world, Number(await s.call(parity, "maxAge")) + 1);
  const stale = await active.step(world, 4);
  assert.equal(stale.status, "reference-unavailable");
  assert.equal(stale.spent_usdc, result.spent_usdc);
});
