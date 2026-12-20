import assert from "node:assert/strict";
import { test } from "node:test";
import { OperatingCustomers } from "../src/agents/operating-customers.js";
import { TransactionReverted } from "../src/session.js";

const shares = [4000n, 2500n, 1000n];

function fixture({ payment } = {}) {
  const wallet = (address) => ({ address, key: { address } });
  const customer = wallet("customer"), firms = ["small", "medium", "large"].map(wallet);
  const balances = { customer: 0n, small: 10n, medium: 20n, large: 30n };
  const funding = [], transfers = [];
  const world = {
    usdc: "USDC",
    fiatIn(key, amount) {
      assert.equal(key, customer.key);
      funding.push(amount);
      balances.customer += amount;
    },
    session: {
      call(token, method, [address]) {
        assert.equal(token, "USDC");
        assert.equal(method, "balanceOf");
        return balances[address];
      },
    },
    netMarket: {
      execute(from, token, method, [address, amount]) {
        assert.equal(from, customer);
        assert.equal(token, "USDC");
        assert.equal(method, "transfer");
        const [debit, credit] = payment?.(address, amount) ?? [amount, amount];
        transfers.push({ address, amount });
        balances.customer -= debit;
        balances[address] += credit;
      },
    },
  };
  return { world, customer, firms, balances, funding, transfers };
}

test("external customers spend once-funded USDC on the exact schedule", async () => {
  const { world, customer, firms, balances, funding, transfers } = fixture();
  const buyers = new OperatingCustomers(10_003n, 3);
  await buyers.setup(world, customer);
  await assert.rejects(buyers.setup(world, customer), /already attempted/);
  assert.deepEqual(funding, [10_003n]);

  for (const [day, paid] of [3334n, 6668n, 10_003n, 10_003n].entries()) {
    await buyers.act(world, firms, shares, day);
    assert.equal(buyers.paid, paid);
    assert.equal(buyers.remaining, balances.customer);
  }
  assert.deepEqual(buyers.receipts, [5334n, 3333n, 1336n]);
  assert.deepEqual(balances, { customer: 0n, small: 5344n, medium: 3353n, large: 1366n });
  assert.equal(transfers.length, 9);
  assert.deepEqual(funding, [10_003n]);
});

test("external customers retry only the unfilled legs after a confirmed revert", async () => {
  let reject = true;
  const { world, customer, firms, transfers } = fixture({
    payment(address, amount) {
      if (address === "medium" && reject) {
        reject = false;
        throw new TransactionReverted("transfer", "test revert", { status: "reverted" });
      }
      return [amount, amount];
    },
  });
  const buyers = new OperatingCustomers(3334n, 1);
  await buyers.setup(world, customer);
  await assert.rejects(buyers.act(world, firms, shares, 0), TransactionReverted);
  assert.equal(buyers.paid, 1778n);
  await buyers.act(world, firms, shares, 0);
  assert.deepEqual(buyers.receipts, [1778n, 1111n, 445n]);
  assert.deepEqual(transfers.map(({ address }) => address), ["small", "medium", "large"]);
});

for (const side of [0, 1]) {
  test(`external customers halt on a mismatch in the ${side ? "firm" : "customer"} balance`, async () => {
    const { world, customer, firms, transfers } = fixture({
      payment(_address, amount) {
        const values = [amount, amount];
        values[side] -= 1n;
        return values;
      },
    });
    const buyers = new OperatingCustomers(3334n, 1);
    await buyers.setup(world, customer);
    await assert.rejects(buyers.act(world, firms, shares, 0), /transfer balance mismatch/);
    assert.equal(buyers.paid, 0n);
    await assert.rejects(buyers.act(world, firms, shares, 0), /not ready/);
    assert.equal(transfers.length, 1);
  });
}
