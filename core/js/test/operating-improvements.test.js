import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { OperatingUsdcFlows } from "../src/agents/operating-usdc.js";
import { TransactionReceiptPending } from "../src/session.js";

const vector = JSON.parse(readFileSync(new URL("../../../test/vectors/operating-improvements.json", import.meta.url)));

test("prior retained payroll funds home improvements with exact receipt reconciliation", async () => {
  const [first, second, citizen] = ["first", "second", "citizen"].map((address) => ({ address }));
  const firms = [first, second], shares = vector.business_shares.map(BigInt);
  const wallets = [...firms, citizen];
  const balances = new Map(wallets.map(({ address }, i) => [address, BigInt(vector.opening_balances[i])]));
  const transfer = (from, to, amount) => {
    assert.ok(amount > 0n && amount <= balances.get(from));
    balances.set(from, balances.get(from) - amount);
    balances.set(to, balances.get(to) + amount);
  };
  const hash = "0x01";
  let pendingAfter, receipt;
  const world = {
    session: {
      call: (_, method, [address]) => {
        assert.equal(method, "balanceOf");
        return balances.get(address);
      },
      client: { getTransactionReceipt: ({ hash: requested }) => {
        assert.equal(requested, hash);
        return receipt;
      } },
    },
    netSettlementOps: {
      payExact: (from, to, amount) => {
        transfer(from, to, amount);
        if (from === citizen.address && --pendingAfter === 0) {
          receipt = { transactionHash: hash, status: "success", evidence: [from, to, amount] };
          throw new TransactionReceiptPending(hash);
        }
      },
      paymentFromReceipt: (from, to, amount, result, expectedHash) => {
        assert.equal(result, receipt);
        assert.equal(expectedHash, hash);
        assert.deepEqual(result.evidence, [from, to, amount]);
      },
    },
  };
  const flows = new OperatingUsdcFlows(vector.improvement_pct);
  for (const row of vector.days) {
    pendingAfter = row.pending_after_citizen_payment ?? 0;
    if (row.prior_cash_draw) transfer(citizen.address, first.address, BigInt(row.prior_cash_draw));
    const act = () => flows.act(world, firms, citizen, shares, BigInt(row.payroll), row.day);
    if (pendingAfter) {
      await assert.rejects(act, TransactionReceiptPending);
      assert.equal(flows.frame().improvements_usdc, "0");
    }
    await act();
    await act();
    const frame = flows.frame();
    assert.deepEqual(wallets.map(({ address }) => balances.get(address)), row.balances.map(BigInt));
    assert.deepEqual(frame.firms.map((firm) => Number(firm.improvements_usdc)), row.improvements);
    assert.equal(Number(frame.improvements_usdc), row.improvements.reduce((a, b) => a + b));
    assert.equal(frame.spending_usdc, String(row.ordinary_spending));
    assert.equal(frame.saved_usdc, String(row.saved));
    const arrears = row.ordinary_arrears ?? 0;
    assert.equal(frame.spending_arrears_usdc, String(arrears));
    assert.equal(flows.reservedCash, BigInt(row.saved + arrears));
  }
});
