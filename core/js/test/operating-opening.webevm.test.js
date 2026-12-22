import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { settleOperatingOpening } from "../src/agents/operating-opening.js";
import { nodeWebevmSession } from "../src/nodefs.js";
import { buildEquilibriumWorld } from "../src/scenarios/eqworld.js";

let identity;
try { identity = await import("../src/identity.js"); } catch { /* node kernel not built */ }
const bundle = new URL("../artifacts/bundle.mjs", import.meta.url);
const skip = !identity ? "identity kernel not built" : !existsSync(bundle) ? "sandbox artifacts not built" : false;
const RAW = 1_000_000n;
const WAD = 10n ** 18n;

async function buildWorld() {
  const { artifact } = await import(bundle);
  const session = await nodeWebevmSession({ blockSeconds: 1 });
  const urArtifact = JSON.parse(readFileSync(new URL("../../../alberta_buck/sim/artifacts/UniversalRouter.json", import.meta.url)));
  return buildEquilibriumWorld(session, artifact, { identity, urArtifact, withDesk: true,
    params: { k0: 62n * WAD / 100n }, targetBuck: 10_000_000n * RAW });
}

async function order(world, label, buck, usdc, cash = usdc) {
  const key = { address: `operating:${label}` };
  const proxy = await world.proxyFor(key);
  await world.fiatIn(key, cash);
  return { wallet: { key, address: proxy.address }, buck, usdc };
}

test("a mature opening settles 14M BUCK through insured issuance and matched USDC", { skip }, async () => {
  const world = await buildWorld();
  const { session, buck, usdc, credit } = world;
  const reference = { num: 999n, den: 1000n, basis: "opening parity test" };
  const orders = [
    await order(world, "citizens", 9_000_000n * RAW, 8_991_000n * RAW, 10_000_000n * RAW),
    await order(world, "firm", 5_000_000n * RAW + 1n, 4_995_000n * RAW + 1n, 6_000_000n * RAW),
  ];
  const pools = [world.poolUB, ...world.tokens.flatMap((token) => [token.poolBuck, token.poolUsdc])];
  const depth = () => Promise.all(pools.map(async (pool) => [
    await session.call(pool, "slot0"), await session.call(pool, "liquidity"),
    await session.call(buck, "balanceOf", [pool.address]),
    await session.call(usdc, "balanceOf", [pool.address]),
  ]));
  const [poolBefore, usdcSupplyBefore] = await Promise.all([depth(), session.call(usdc, "totalSupply")]);
  const result = await settleOperatingOpening(world, orders, { reference });
  assert.equal(result.settled_buck, String(14_000_000n * RAW + 1n));
  assert.equal(result.settled_usdc, String(13_986_000n * RAW + 1n));
  assert.equal(result.unfilled_buck, "0");
  const { issuer, funding } = result;
  const face = BigInt(issuer.face_buck), premium = BigInt(issuer.premium_buck), liability = BigInt(issuer.liability_buck);
  assert.notEqual(BigInt(issuer.k_wad), WAD / 2n);
  assert.equal(issuer.activated_buck, issuer.face_buck);
  assert.ok(premium > 0n);
  assert.equal(liability, BigInt(result.settled_buck) + premium);
  assert.ok(liability <= face * BigInt(issuer.k_wad) / WAD);
  assert.equal((await session.call(credit, "issuanceOf", [BigInt(issuer.credit_id)]))[0], liability);
  assert.equal(await session.call(buck, "premiumPrincipal", [BigInt(issuer.credit_id)]), premium);
  assert.equal(issuer.buck_balance, "0");
  assert.equal(issuer.usdc_balance, result.settled_usdc);

  assert.ok(BigInt(funding.advanced_buck) > 0n);
  assert.equal(funding.advanced_buck, funding.required_buck);
  assert.equal(funding.returned_buck, funding.advanced_buck);
  assert.equal(funding.source_after_buck, funding.source_before_buck);
  assert.equal(BigInt(result.supply_after_buck) - BigInt(result.supply_before_buck), liability);
  assert.deepEqual(await depth(), poolBefore);
  assert.equal(await session.call(usdc, "totalSupply"), usdcSupplyBefore);
  for (const row of result.settlements) {
    assert.equal(BigInt(row.buck_after) - BigInt(row.buck_before), BigInt(row.buck));
    assert.equal(BigInt(row.usdc_before) - BigInt(row.usdc_after), BigInt(row.usdc));
  }
  await assert.rejects(settleOperatingOpening(world, orders, { reference }), /already started/);
  const beforeMine = await session.client.getBlock();
  await session.webevm.request({ method: "evm_mine" });
  assert.equal((await session.client.getBlock()).timestamp, beforeMine.timestamp + 1n);
});

test("a tiny opening can settle when the premium rounds to zero", { skip }, async () => {
  const world = await buildWorld();
  const purchase = await order(world, "citizens", 1n, 1n);
  const result = await settleOperatingOpening(world, [purchase], { reference: { num: 1n, den: 1n } });
  assert.equal(result.issuer.premium_buck, "0");
  assert.equal(result.issued_buck, "1");
  assert.equal(result.settled_usdc, "1");
});

test("a shortage in existing BUCK funding leaves a funded USDC order unfilled", { skip }, async () => {
  const world = await buildWorld();
  const { session, buck, credit, usdc } = world;
  const orderSize = 1_000_000_000n * RAW;
  const purchase = await order(world, "citizens", orderSize, orderSize);
  const initialCreditSupply = await session.call(credit, "totalSupply");
  const result = await settleOperatingOpening(world, [purchase], { reference: { num: 1n, den: 1n } });
  assert.ok(BigInt(result.funding.shortfall_buck) > 0n);
  assert.equal(result.funding.advanced_buck, "0");
  assert.equal(result.unfilled_buck, String(orderSize));
  assert.equal(result.settled_usdc, "0");
  assert.equal(result.issued_buck, "0");
  assert.equal(await session.call(credit, "totalSupply"), initialCreditSupply);
  assert.equal(await session.call(buck, "balanceOf", [purchase.wallet.address]), 0n);
  assert.equal(await session.call(usdc, "balanceOf", [purchase.wallet.address]), orderSize);
});
