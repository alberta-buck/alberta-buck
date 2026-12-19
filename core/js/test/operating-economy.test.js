import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeEventTopics, parseAbi } from "viem";
import { installHouseholdOps } from "../src/agents/household-ops.js";
import { OperatingEconomy } from "../src/agents/operating-economy.js";
import { operatingFrame } from "./business-settlements.js";

test("the example farm uses the large wallet and reconciled settlements", async () => {
  const baseline = await operatingFrame(undefined);
  const farm = await operatingFrame("true");
  const cohorts = farm.business_cohorts;
  assert.equal(cohorts.at(-1).label, "Example farm");
  assert.equal(cohorts.at(-1).businesses, 1);
  assert.equal(cohorts.at(-1).reserve_days, 56);
  assert.ok(BigInt(farm.payroll_arrears_buck) > 0n);
  assert.ok(BigInt(farm.spending_buck) > 0n);
  for (const [field, aggregate] of [
    ["buck", "business_buck"], ["payroll_buck", "payroll_buck"],
    ["payroll_arrears_buck", "payroll_arrears_buck"], ["spending_buck", "spending_buck"],
    ["supplier_paid_buck", "supplier_buck"], ["supplier_received_buck", "supplier_buck"],
  ]) {
    assert.equal(cohorts.reduce((sum, firm) => sum + BigInt(firm[field]), 0n), BigInt(farm[aggregate]));
  }
  assert.equal(baseline.business_cohorts.at(-1).label, "Large businesses");
  assert.equal(baseline.business_cohorts.at(-1).businesses, 4);
  farm.businesses = baseline.businesses;
  Object.assign(cohorts.at(-1), { label: "Large businesses", businesses: 4 });
  assert.deepEqual(farm, baseline);
});

test("citizen basket flows use the machine's BUCK basis", async () => {
  const address = (suffix) => `0x${suffix.padStart(40, "0")}`;
  const buck = { address: address("1"), abi: parseAbi(["function approve(address, uint256)"]) };
  const basket = { address: address("2"), abi: parseAbi([
    "function depositToken(address, uint256, uint256)",
    "event Deposited(address indexed who, uint256 indexed receiptId, address token, uint256 tokenAmount, uint256 buckMinted, uint128 liquidity)",
  ]) };
  const owner = address("3"), receiptId = 7n, basis = 20_000_000n;
  const logs = [{ address: basket.address, topics: encodeEventTopics({ abi: basket.abi,
    eventName: "Deposited", args: { who: owner, receiptId } }) }];
  const world = installHouseholdOps({
    accounting: "net", net: {}, netMarket: {}, netCreditOps: {},
    basketKind: "machine", buck, basket, receipts: 0,
    proxyFor: async () => ({ address: owner }), holderAddress: () => owner,
    spotUB: async () => 1_250_000n,
    session: {
      call: async (_, method) => ({ netBalanceOf: basis, balanceOf: basis,
        deposits: [basis, 0n, buck.address, 0n], holdings: [19_900_000n, basis] })[method],
      send: async () => ({ status: "success", blockNumber: 12n, logs }),
    },
  });
  const economy = new OperatingEconomy({ perHousehold: 0 }, 0);
  economy.savings = { key: { address: "operating:savings" }, address: owner };
  await economy.invest(world);
  assert.deepEqual(economy.receipts, [receiptId]);
  assert.equal(economy.flows.basket_buck, basis);
  assert.equal(economy.flows.basket_usdc, 25_000_000n);
});
