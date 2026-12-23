import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadAnyArtifact, artifactsAvailable, repoRoot, nodeWebevmSession } from "../src/nodefs.js";
import { SavingsWorld, SAVINGS_NODE_OPTIONS } from "../src/scenarios/savings-world.js";
import { OpeningDepositor } from "../src/scenarios/savings-depositor.js";
import { communitySettings, establishedOperatingSettings } from "../sandbox/src/savings/community.js";

const json = (file) => JSON.parse(readFileSync(join(repoRoot(), file)));
test("an unconfirmed withdrawal stops the plan and cannot be replayed", async (t) => {
  const depositor = new OpeningDepositor(0n);
  const order = { action: "withdraw", amount: "1000000", days: 3 };
  const world = { session: { call: async () => 100n } };
  depositor.proxy = {};
  t.mock.method(console, "warn", () => {});
  const withdraw = t.mock.method(depositor, "withdraw", async () => { throw new Error("receipt unavailable"); });
  depositor.schedule(order, {});
  await depositor.step(world, 1);
  assert.equal(depositor.plan, null);
  assert.match(depositor.last.status, /Unconfirmed/);
  assert.equal(depositor.last.paid, undefined);
  assert.throws(() => depositor.schedule(order, {}), /Unconfirmed/);
  await depositor.step(world, 2);
  assert.equal(withdraw.mock.callCount(), 1);
});

test("the opening depositor redeems into its own wallet and buys only on a funded discount", {
  skip: !artifactsAvailable(),
}, async () => {
  const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
  const sim = new SavingsWorld({ session, identity: (await import("../src/identity.js")).default,
    artifacts: loadAnyArtifact, prices: json("core/js/artifacts/savings-prices.json"),
    urArtifact: json("alberta_buck/sim/artifacts/UniversalRouter.json"),
    sets: communitySettings({ ...establishedOperatingSettings, "scenario.ticks_per_day": 1,
      "scenario.opening_depositor_usdc": 1200, "scenario.basket_opening_buck": 5000000,
      "deploy.k0": 0.5, "scenario.borrower": "custom", "machine.accumulation_enabled": true }) });
  await sim.boot();
  const first = (await sim.step()).opening_depositor;
  const request = async (order) => {
    const [reply] = await sim.rpc([{ id: 1, method: "sim_opening_depositor", params: [order] }]);
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  };
  assert.equal(first.positions.length, 5);
  assert.equal(first.cashUsdc, "1200000000");
  assert.equal(first.cashBuck, "0");
  assert.equal(sim.depositor.proxy, null);
  const order = { action: "withdraw", amount: "1000000000", days: 2 };
  await assert.rejects(request({ ...order, days: 0 }), /Invalid/);
  await request(order);
  await assert.rejects(request(order), /Cancel/);
  const day1 = await sim.step();
  const a = day1.opening_depositor;
  assert.match(a.last.supplyDelta, /^-?\d+$/);
  assert.equal(a.plan.days, 1);
  assert.equal(a.last.paid, order.amount);
  assert.equal(BigInt(first.shares) - BigInt(a.shares), BigInt(order.amount));
  assert.ok(BigInt(a.withdrawnBuck) > 0n);
  assert.equal(a.shares, day1.basket_ownership.shares.deployer);
  assert.equal(a.cashBuck, day1.supply_breakdown.holders.opening_depositor);
  assert.ok(BigInt(a.cashBuck) > 0n);
  assert.equal((await request({ action: "cancel" })).plan, null);
  const buy = { action: "buy", amount: "1000000000", discountBp: 9900, days: 1 };
  await request(buy);
  const b = (await sim.step()).opening_depositor;
  assert.equal(b.plan, null);
  assert.equal(b.last.paid, "0");
  assert.equal(b.cashUsdc, first.cashUsdc);
  assert.equal(b.shares, a.shares);
  sim.shock.arm("sell", 500000, 1);
  await request({ ...buy, discountBp: 200 });
  const day3 = await sim.step();
  const c = day3.opening_depositor;
  assert.equal(c.last.supplyDelta, "0");
  assert.ok(BigInt(c.spentUsdc) > 0n && BigInt(c.spentUsdc) <= BigInt(buy.amount));
  assert.equal(BigInt(c.cashUsdc) + BigInt(c.spentUsdc), BigInt(first.cashUsdc));
  assert.ok(BigInt(c.boughtBuck) > 0n);
  assert.equal(c.cashBuck, day3.supply_breakdown.holders.opening_depositor);
  assert.equal(c.shares, a.shares);
  const reference = await session.call(sim.world.machine.parity, "valueUsdc");
  assert.ok(BigInt(c.spentUsdc) * 10n ** 18n * 100n <= BigInt(c.boughtBuck) * reference * 98n);
  assert.equal(BigInt(c.netWorthUsdc), BigInt(c.cashUsdc)
    + (BigInt(c.cashBuck) + BigInt(c.markBuck)) * BigInt(day3.buck_usd) / 1_000_000n);
  assert.equal(session.mismatches.length, 0);
});
