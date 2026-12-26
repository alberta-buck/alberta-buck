import assert from "node:assert/strict";
import { test } from "node:test";
import { OperatingUsdcFlows } from "../src/agents/operating-usdc.js";
import { LocalLender } from "../src/agents/local-lender.js";

test("the lender only lends money it was repaid", async () => {
  const held = new Map([["owner", 1_000n], ["lender", 0n], ["buyer", 0n], ["firm", 0n]]);
  const world = { usdc: {}, proxyFor: async () => ({ address: "lender" }),
    session: { call: async (token, name, [who]) => held.get(who) },
    netSettlementOps: { payExact: async (from, to, amount) => {
      assert.ok(held.get(from) >= amount);
      held.set(from, held.get(from) - amount);
      held.set(to, held.get(to) + amount);
    } } };
  const lender = new LocalLender();
  await lender.setup(world);
  assert.equal(await lender.buyer(world, "buyer", 50n), 0n);
  await lender.receive(world, "owner", 600n);
  assert.equal(await lender.buyer(world, "buyer", 300n), 300n);
  assert.equal(await lender.buyer(world, "buyer", 1_000n), 300n);
  assert.equal(await lender.buyer(world, "buyer", 1_000n), 0n);
  assert.equal((await lender.frame(world)).cash_usdc, "0");
  held.set("lender", 1n);
  await assert.rejects(lender.frame(world), /reconcile/);
});

test("money nobody borrows goes back to savers over a quarter", async () => {
  const lender = new LocalLender(), paid = [];
  lender.wallet = { address: "lender" };
  const world = { netSettlementOps: { payExact: async (from, to, amount) => { paid.push([to, amount]); } } };
  lender.deposited(1_300n);
  assert.equal(await lender.giveBack(world, "savers"), 100n);
  assert.deepEqual(paid, [["savers", 100n]]);
  assert.equal(lender.cash, 1_200n);
});

test("deposits become loanable cash", async () => {
  const lender = new LocalLender();
  lender.deposited(500n);
  assert.equal(lender.cash, 500n);
});

test("proceeds from surplus BUCK wages join savings and can be paid out", async () => {
  const held = new Map([["firm", 1_000n], ["citizen", 0n], ["other", 0n]]);
  const world = { usdc: {}, session: { call: async (token, name, [who]) => held.get(who) },
    netSettlementOps: { payExact: async (from, to, amount) => {
      held.set(from, held.get(from) - amount);
      held.set(to, held.get(to) + amount);
    } } };
  const firm = { address: "firm" }, citizen = { address: "citizen" }, other = { address: "other" };
  const flows = new OperatingUsdcFlows(100);
  await flows.act(world, [firm], citizen, [1n], 1_000n, 0);
  assert.equal(flows.reservedCash, 100n);
  held.set("citizen", held.get("citizen") + 50n);
  flows.creditProceeds(50n);
  assert.equal(flows.reservedCash, 150n);
  assert.equal(await flows.release(world, citizen, other, 1_000n), 150n);
  assert.equal(held.get("citizen"), 0n);
  const frame = flows.frame();
  assert.equal(frame.saved_usdc, "0");
  assert.equal(frame.sale_proceeds_usdc, "50");
  assert.throws(() => flows.creditProceeds(-1n));
});
