import assert from "node:assert/strict";
import { OperatingEconomy, operatingSettings } from "../src/agents/operating-economy.js";

export async function operatingFrame(farm, trace = [], { scenario = {}, frames } = {}) {
  const settings = operatingSettings(Object.fromEntries(Object.entries({
    citizens_per_household: 10, citizen_arrival_rate: 0,
    operating_capital_usd: 7300, operating_farm: farm, ...scenario,
  }).map(([key, value]) => [`scenario.${key}`, value])), {});
  const economy = new OperatingEconomy(settings, 1000);
  const names = ["small", "medium", "large"];
  const wallet = (address) => ({ key: address, address });
  economy.businesses.forEach((firm, index) => { firm.wallet = wallet(names[index]); });
  economy.citizen = wallet("citizens");
  economy.midTerm = wallet("reserve");
  economy.savings = wallet("savings");
  const buck = { small: 6_000_000n, medium: 15_000_000n, large: 20_000_000n,
    citizens: 1_000_000_000n, reserve: 1_000_000_000n, savings: 0n };
  const usdc = Object.fromEntries(Object.keys(buck).map((address) => [address, 0n]));
  const receipts = [];
  const world = {
    buck: "buck", usdc: "usdc",
    fiatIn: (address, amount) => { usdc[address] += amount; },
    session: { call: (token, _, [address]) => (token === "usdc" ? usdc : buck)[address] },
  };
  economy.transfer = async (_, from, to, requested, tag) => {
    const sender = from.address, recipient = to.address;
    const delivered = buck[sender] < requested ? buck[sender] : requested;
    buck[sender] -= delivered;
    buck[recipient] += delivered;
    trace.push([sender, recipient, tag, Number(requested), Number(delivered)]);
    receipts.push({ sender, recipient, tag, requested, delivered });
    return delivered;
  };
  economy.reserve = async () => {};
  economy.invest = async () => {};
  await economy.fund(world, economy.opening, "test-opening");
  assert.equal(usdc.large, economy.opening / 10n);
  const lastDay = settings.startDay + 27;
  for (let day = settings.startDay; day <= lastDay; day++) {
    await economy.act(world, day, 0);
    if (frames) frames.push(await economy.frame(world, day));
  }
  const frame = frames?.at(-1) ?? await economy.frame(world, lastDay);
  for (const [i, firm] of frame.business_cohorts.entries()) {
    const name = names[i];
    assert.equal(firm.buck, String(buck[name]));
    assert.equal(firm.usdc, String(usdc[name]));
    for (const [field, tag, party] of [
      ["payroll_buck", "payroll", "sender"], ["spending_buck", "spending", "recipient"],
      ["supplier_paid_buck", "supplier", "sender"], ["supplier_received_buck", "supplier", "recipient"],
    ]) {
      const total = receipts.filter((receipt) => receipt.tag === tag && receipt[party] === name)
        .reduce((sum, receipt) => sum + receipt.delivered, 0n);
      assert.equal(firm[field], String(total));
    }
    const lastPayroll = receipts.filter((receipt) => receipt.tag === "payroll" && receipt.sender === name).at(-1);
    assert.equal(firm.payroll_arrears_buck, String(lastPayroll ? lastPayroll.requested - lastPayroll.delivered : 0n));
  }
  return frame;
}
