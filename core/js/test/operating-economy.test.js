import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeEventTopics, parseAbi } from "viem";
import { installHouseholdOps } from "../src/agents/household-ops.js";
import { HouseholdLivingVendors } from "../src/agents/household-calendar.js";
import { OperatingEconomy, operatingSettings } from "../src/agents/operating-economy.js";
import { operatingFrame } from "./business-settlements.js";

test("wealth wallets reconcile opening, entrants, and protected cash", async () => {
  const settings = operatingSettings({
    "scenario.citizens_per_household": 1, "scenario.citizen_arrival_rate": 5478.75,
    "scenario.operating_capital_usd": 1, "scenario.operating_wealth_usd": 1000,
    "scenario.operating_convert_pct": "25.00",
  }, {});
  const economy = new OperatingEconomy(settings, 75);
  const names = ["short", "mid", "saving", "small", "medium", "large"];
  const wallets = names.map((address) => ({ address, key: address }));
  [economy.citizen, economy.midTerm, economy.savings] = wallets;
  economy.businesses.forEach((firm, i) => { firm.wallet = wallets[i + 3]; });
  const balances = Object.fromEntries(names.map((name) => [name, 0n]));
  const world = {
    buck: "buck", usdc: "usdc",
    fiatIn: (address, amount) => { balances[address] += amount; },
    session: { call: (token, _, [address]) => token === "usdc" ? balances[address] : 0n },
  };
  await economy.fund(world, economy.opening, "opening");
  await economy.admit(world, 1);
  assert.equal(economy.arrived, 15);
  assert.equal(economy.opening, 75_000_000_000n);
  assert.equal(economy.flows.entrant_usdc, 15_000_000_000n);
  assert.deepEqual(balances, { short: 18_000_000_000n, mid: 18_000_000_000n, saving: 0n,
    small: 28_800_000_000n, medium: 18_000_000_000n, large: 7_200_000_000n });
  const frame = await economy.frame(world, 1);
  const expected = {
    citizen_checking_usdc: "18000000000", citizen_emergency_usdc: "18000000000",
    business_usdc: "54000000000", protected_usdc: "67500000000", convertible_usdc: "22500000000",
    banked_usdc: "90000000000",
  };
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map((key) => [key, frame[key]])), expected);
  balances.short = 100n;
  assert.equal(economy.protectedCash(economy.citizen, balances.short), 100n);
  const arrivalSettings = operatingSettings({ "scenario.citizens_per_household": 0,
    "scenario.citizen_arrival_rate": 365.25, "scenario.operating_wealth_usd": 1000 }, {});
  const arrivals = new OperatingEconomy(arrivalSettings, 0);
  arrivals.fund = async () => {};
  await arrivals.admit(null, 1);
  assert.equal(arrivals.flows.entrant_usdc, 1_000_000_000n);
});

test("wealth policy validates setting units", () => {
  for (const [field, value] of [
    ["operating_wealth_usd", 0], ["operating_wealth_usd", 2.5],
    ["operating_convert_pct", -1], ["operating_convert_pct", 100.01], ["operating_convert_pct", "0.125"],
  ]) {
    assert.throws(() => operatingSettings({ "scenario.citizen_arrival_rate": 0, [`scenario.${field}`]: value }, {}),
      new RegExp(field));
  }
});

test("portfolio marks at reference parity and freezes the funded target", async () => {
  const settings = operatingSettings({
    "scenario.operating_citizens": 75, "scenario.citizen_arrival_rate": 365.25,
    "scenario.operating_arrival_days": 1, "scenario.operating_convert_pct": 20,
    "scenario.operating_portfolio_pct": 50, "scenario.operating_portfolio_days": 2,
    "scenario.operating_conversion_days": 2, "scenario.operating_trade_diagnostics": true,
  }, {});
  const economy = new OperatingEconomy(settings, 200);
  economy.fund = async () => {};
  await economy.admit(null, 3);
  assert.equal(economy.initialCitizens, 75);
  assert.equal(economy.arrived, 1);
  const contract = (n) => ({ address: `0x${String(n).padStart(40, "0")}` });
  const [buck, usdc, pool, guard, parity, citizen, reserve] = [1, 2, 3, 4, 5, 6, 7].map(contract);
  economy.citizen = citizen;
  economy.midTerm = reserve;
  economy.businesses = [];
  economy.endowments.set(citizen.address, 10_000n);
  let held = 0n;
  const world = {
    accounting: "net", buck, usdc, machine: { parity },
    netMarket: { pool, guard, usdc, fee: 0, execute: (_, __, method, [address, amount, minimum, buyer]) => {
      assert.deepEqual([method, address, amount, minimum, buyer],
        ["buyExactInput", pool.address, 2500n, 2468n, citizen.address]);
      return { status: "reverted", transactionHash: "0x01" };
    } },
    session: {
      call: (_, method) => ({ netBalanceOf: held, balanceOf: 11_000n, fresh: true, valueUsdc: 2n * 10n ** 18n })[method],
      contractAt: () => contract(8),
      client: {
        getBlock: () => ({ number: 7n }),
        readContract: ({ functionName }) => ({
          token0: buck.address, token1: usdc.address, fee: 0, identity: contract(8).address,
          isVerified: true, isCarrying: true, slot0: [1n << 96n],
          liquidity: 1_000_000n, accountBalancesScaled: [1_000_000n, 1_000_000n],
        })[functionName],
      },
    },
  };
  await economy.markPortfolio(world, 0);
  assert.equal(economy.portfolioTargets.size, 0);
  await economy.markPortfolio(world, 1);
  assert.equal(economy.portfolioTargets.get(citizen.address), 1250n);
  await economy.reserve(world, citizen, 4000n, { portfolio: true });
  const buyTotals = () => Object.fromEntries(Object.entries(economy.flows).filter(([key]) => key.startsWith("buy_")));
  const totals = buyTotals();
  assert.deepEqual(totals, { buy_intended_usdc: 5250n, buy_cash_limited_usdc: 2250n, buy_depth_limited_usdc: 500n,
    buy_unquoted_usdc: 0n, buy_refused_usdc: 2500n, buy_filled_usdc: 0n, buy_unfilled_usdc: 0n,
    buy_quoted_buck: 2493n, buy_quoted_usdc: 2500n, buy_received_buck: 0n });
  held = 4750n;
  await economy.markPortfolio(world, 2);
  await economy.reserve(world, citizen, 4000n, { portfolio: true });
  assert.equal(economy.portfolioActive, false);
  assert.equal(economy.portfolioTargets.get(citizen.address), 750n);
  assert.deepEqual(buyTotals(), totals);
});

test("direct payroll and household sales reconcile cash by day", async () => {
  const settings = operatingSettings({
    "scenario.operating_citizens": 10, "scenario.citizen_arrival_rate": 0, "scenario.operating_wealth_usd": 1000,
    "scenario.operating_income_usd": 365, "scenario.operating_adoption_start_pct": 0,
    "scenario.operating_adoption_end_pct": 0, "scenario.operating_usdc_flows": true,
  }, {});
  const economy = new OperatingEconomy(settings, 0);
  const addresses = Array.from({ length: 6 }, (_, i) => `0x${String(i + 1).padStart(40, "0")}`);
  const wallets = addresses.map((address) => ({ address, key: address }));
  [economy.citizen, economy.midTerm, economy.savings] = wallets;
  economy.businesses.forEach((firm, i) => { firm.wallet = wallets[i + 3]; });
  economy.reserve = async () => {};
  const balances = Object.fromEntries(addresses.map((address) => [address, 0n]));
  const vendors = new HouseholdLivingVendors(addresses.slice(3));
  const world = {
    buck: "buck", usdc: "usdc", householdLivingVendors: vendors,
    fiatIn: (address, amount) => { balances[address] += amount; },
    session: { call: (token, _, [address]) => token === "usdc" ? balances[address] : 0n },
    netSettlementOps: { payExact: (sender, recipient, amount) => {
      assert.ok(amount <= balances[sender]);
      balances[sender] -= amount;
      balances[recipient] += amount;
    } },
  };
  await economy.fund(world, economy.opening, "opening");
  for (const [day, sale] of [10_000_000n, 20_000_000n].entries()) {
    const firm = economy.businesses[day].wallet.address;
    balances[firm] += sale;
    vendors.record(firm, sale);
    await economy.act(world, day, 0);
    const frame = await economy.frame(world, day);
    assert.deepEqual(await economy.frame(world, day), frame);
    assert.equal(BigInt(frame.banked_usdc), economy.opening + BigInt(frame.household_sales_usdc));
    assert.equal(BigInt(frame.daily_flows.household_sales_usdc), sale);
    assert.equal(BigInt(frame.daily_flows.payroll_usdc), 10_000_000n);
    assert.equal(BigInt(frame.daily_flows.spending_usdc), 9_000_000n);
    assert.equal(BigInt(frame.protected_usdc), BigInt(day + 1) * 1_000_000n);
    assert.equal(frame.business_cohorts.reduce((sum, firm) => sum + BigInt(firm.daily_flows.household_sales_usdc), 0n), sale);
  }
});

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
