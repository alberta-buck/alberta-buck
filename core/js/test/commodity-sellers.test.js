import assert from "node:assert/strict";
import { test } from "node:test";
import { CommoditySellers } from "../src/agents/commodity-sellers.js";

const USD = 1_000_000n;
const firms = [{ wallet: { key: "a" }, capitalBp: 7_000n }, { wallet: { key: "b" }, capitalBp: 3_000n }];
function world() {
  const received = { a: 0n, b: 0n };
  return { received, fiatIn: async (key, amount) => { received[key] += amount; } };
}

test("sellers spend what the basket paid them, over time and never more", async () => {
  const w = world(), sellers = new CommoditySellers(100);
  await sellers.step(w, firms, 300_000n * USD);
  assert.deepEqual(w.received, { a: 7_000n * USD, b: 3_000n * USD });
  for (let day = 0; day < 365; day++) await sellers.step(w, firms, 300_000n * USD);
  assert.ok(sellers.paid <= 300_000n * USD && sellers.paid > 295_000n * USD);
  assert.equal(w.received.a + w.received.b, sellers.paid);
});

test("a new local share applies only to later purchases", async () => {
  const w = world(), sellers = new CommoditySellers(0);
  await sellers.step(w, firms, 300_000n * USD);
  assert.equal(sellers.earned, 0n);
  sellers.pct = 50;
  await sellers.step(w, firms, 400_000n * USD);
  assert.equal(sellers.earned, 50_000n * USD);
});
