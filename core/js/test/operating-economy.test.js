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
    ["operating_payroll_buffer_days", -1], ["operating_payroll_buffer_days", 365.01],
    ["operating_payroll_buffer_days", "0.5"], ["operating_payroll_buffer_days", true],
    ["operating_improvement_pct", -1], ["operating_improvement_pct", 101],
    ["operating_improvement_pct", "0.5"], ["operating_improvement_pct", true],
  ]) {
    assert.throws(() => operatingSettings({ "scenario.citizen_arrival_rate": 0, [`scenario.${field}`]: value }, {}),
      new RegExp(field));
  }
  assert.throws(() => operatingSettings({ "scenario.citizen_arrival_rate": 0, "scenario.operating_improvement_pct": 50 }, {}),
    /operating_improvement_pct requires scenario.operating_usdc_flows/);
});

test("the mature opening uses existing cash and prioritizes each wallet's reserves", async () => {
  const knobs = {
    "scenario.operating_citizens": 16_000, "scenario.citizen_arrival_rate": 0,
    "scenario.operating_mature_opening": true, "scenario.operating_usdc_flows": true,
    "scenario.operating_wealth_usd": 5000, "scenario.operating_income_usd": 37_500,
    "scenario.operating_convert_pct": 25, "scenario.operating_portfolio_pct": 5,
    "scenario.operating_portfolio_days": 30, "scenario.operating_payroll_buffer_days": 1,
  };
  for (const [key, value] of [
    ["operating_mature_opening", "yes"], ["operating_usdc_flows", false],
    ["operating_start_day", 1], ["operating_reserve_currency", "USDC"],
  ]) {
    assert.throws(() => operatingSettings({ ...knobs, [`scenario.${key}`]: value }, {}), /operating_mature_opening/);
  }
  for (const [percent, citizens] of [[25, 16_000], [0, 16_000], [0, 0]]) {
    const settings = operatingSettings({ ...knobs, "scenario.operating_convert_pct": percent,
      "scenario.operating_citizens": citizens, "scenario.citizen_arrival_rate": 365.25 }, {});
    const economy = new OperatingEconomy(settings, 0);
    const names = ["short", "emergency", "savings", "small", "medium", "large"];
    const wallets = names.map((address) => ({ address, key: { address } }));
    [economy.citizen, economy.midTerm, economy.savings] = wallets;
    economy.businesses.forEach((firm, i) => { firm.wallet = wallets[i + 3]; });
    const cash = Object.fromEntries(names.map((name) => [name, 0n]));
    const world = {
      buck: "buck", usdc: "usdc", householdLivingVendors: { received: () => 0n },
      fiatIn: ({ address }, amount) => { cash[address] += amount; },
      session: { call: (token, _, [address]) => token === "usdc" ? cash[address] : 0n },
    };
    await economy.fund(world, economy.opening, "opening-capital");
    const plan = await economy.matureOpeningPlan(world);
    assert.equal(plan.reduce((sum, row) => sum + row.portfolio, 0n), citizens ? 4_000_000_000_000n : 0n);
    assert.equal(plan.reduce((sum, row) => sum + row.reserve, 0n), citizens ? 9_764_383_561_464n : 0n);
    assert.equal(plan.reduce((sum, row) => sum + row.convertible, 0n), BigInt(percent) * 800_000_000_000n);
    assert.ok(plan.every((row) => row.amount === (percent ? row.reserve + row.portfolio : 0n)));
    if (!percent) {
      const opening = await economy.setupMatureOpening(world);
      assert.equal(opening.reserve_shortfall_buck, opening.reserve_target_buck);
      assert.equal(opening.portfolio_shortfall_buck, opening.portfolio_target_buck);
      assert.equal(opening.received_buck, "0");
      assert.equal(opening.paid_usdc, "0");
      assert.equal(economy.flows.bought_usdc, 0n);
      const frame = await economy.frame(world, 0);
      assert.equal(frame.daily_flows.opening_usdc, "0");
      assert.deepEqual(frame.mature_opening, opening);
    }
    if (!citizens) {
      await economy.admit(world, 1);
      assert.equal(economy.citizens, 1);
      assert.equal(economy.flows.entrant_usdc, 5_000_000_000n);
    }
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
  // A firm may use cash above its USDC wage floor: 11,000 less 7,000 here.
  economy.firmCashFloors.set(citizen.address, 7_000n);
  const priorFlows = { ...economy.flows };
  await economy.reserve(world, citizen, 4000n, { portfolio: true });
  assert.equal(buyTotals().buy_cash_limited_usdc - totals.buy_cash_limited_usdc, 1250n);
  economy.firmCashFloors.clear();
  economy.flows = priorFlows;
  held = 4750n;
  await economy.markPortfolio(world, 2);
  await economy.reserve(world, citizen, 4000n, { portfolio: true });
  assert.equal(economy.portfolioActive, false);
  assert.equal(economy.portfolioTargets.get(citizen.address), 750n);
  assert.deepEqual(buyTotals(), totals);

  // Existing capital starts fully invested. The ramp applies to entrant wealth.
  economy.matureOpening = {};
  economy.portfolioOpeningEndowments = new Map([[citizen.address, 8000n]]);
  economy.portfolioFrozen = false;
  economy.portfolioTargets.set(citizen.address, 4000n);
  await economy.markPortfolio(world, 0);
  assert.equal(economy.portfolioTargets.get(citizen.address), 4000n);
  await economy.markPortfolio(world, 1);
  assert.equal(economy.portfolioTargets.get(citizen.address), 2250n);
});

for (const improvementPct of [0, 50]) test(`direct payroll and household sales reconcile cash by day (improvements ${improvementPct}%)`, async () => {
  const settings = operatingSettings({
    "scenario.operating_citizens": 10, "scenario.citizen_arrival_rate": 0, "scenario.operating_wealth_usd": 1000,
    "scenario.operating_income_usd": 365, "scenario.operating_adoption_start_pct": 0,
    "scenario.operating_adoption_end_pct": 0, "scenario.operating_usdc_flows": true,
    "scenario.operating_improvement_pct": improvementPct,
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
  const sales = [10_000_000n, 20_000_000n];
  for (let day = 0; day < (improvementPct ? 32 : 2); day++) {
    const sale = sales[day] ?? 0n;
    if (sale) {
      const firm = economy.businesses[day].wallet.address;
      balances[firm] += sale;
      vendors.record(firm, sale);
    }
    await economy.act(world, day, 0);
    const frame = await economy.frame(world, day);
    assert.deepEqual(await economy.frame(world, day), frame);
    assert.equal(BigInt(frame.banked_usdc), economy.opening + BigInt(frame.household_sales_usdc));
    assert.equal(BigInt(frame.daily_flows.household_sales_usdc), sale);
    assert.equal(BigInt(frame.daily_flows.payroll_usdc), 10_000_000n);
    assert.equal(BigInt(frame.daily_flows.spending_usdc), 9_000_000n);
    const improvements = day >= 30 ? 15_000_000n : 0n;
    assert.equal(BigInt(frame.protected_usdc), BigInt(day + 1) * 1_000_000n - improvements);
    assert.equal(frame.business_cohorts.reduce((sum, firm) => sum + BigInt(firm.daily_flows.household_sales_usdc), 0n), sale);
    if (improvementPct) {
      assert.equal(frame.improvements_usdc, String(improvements));
      assert.equal(frame.daily_flows.improvements_usdc, day === 30 ? String(improvements) : "0");
      assert.equal(frame.business_cohorts.reduce((sum, firm) => sum + BigInt(firm.improvements_usdc), 0n), improvements);
    } else {
      assert.equal(frame.improvements_usdc, undefined);
      assert.equal(frame.daily_flows.improvements_usdc, undefined);
    }
  }
});

test("citizen reserves are funded before spending opens on a zero-adoption ramp", async () => {
  for (const [start, firstSpendingDay] of [[0, 2], [1, 0]]) {
    const settings = operatingSettings({ "scenario.operating_citizens": 10, "scenario.citizen_arrival_rate": 0,
      "scenario.operating_income_usd": 365, "scenario.operating_adoption_start_pct": start,
      "scenario.operating_adoption_end_pct": 1, "scenario.operating_adoption_days": 200 }, {});
    const economy = new OperatingEconomy(settings, 0);
    const accounts = ["short", "mid", "savings", "small", "medium", "large"];
    const wallets = accounts.map((address) => ({ address }));
    [economy.citizen, economy.midTerm, economy.savings] = wallets;
    economy.businesses.forEach((firm, i) => { firm.wallet = wallets[i + 3]; });
    const balances = Object.fromEntries(accounts.map((address) => [address, 0n]));
    const trace = [];
    economy.balance = async (_, wallet) => balances[wallet.address];
    economy.reserve = async (_, wallet, target) => {
      if (wallet !== economy.citizen && wallet !== economy.midTerm) return;
      trace.push(wallet.address);
      if (balances[wallet.address] < target) balances[wallet.address] = target;
    };
    economy.transfer = async (_, from, to, requested, tag) => {
      if (tag === "spending") trace.push(tag);
      const delivered = balances[from.address] < requested ? balances[from.address] : requested;
      balances[from.address] -= delivered;
      balances[to.address] += delivered;
      return delivered;
    };

    for (let day = 0; day <= firstSpendingDay + 1; day++) {
      trace.length = 0;
      const spent = economy.flows.spending_buck;
      await economy.act(null, day, 0);
      assert.equal(economy.dailySpending > 0n, day >= firstSpendingDay);
      const prefill = day === 0 || day === firstSpendingDay ? ["short", "mid"] : [];
      assert.deepEqual(trace, [...prefill, "spending", "spending", "spending", "short", "mid"]);
      assert.equal(economy.flows.spending_buck - spent, economy.dailySpending);
      assert.equal(economy.flows.spending_gap_buck, 0n);
    }
  }
});

test("firm conversion protects the larger cash floor and exactly allocated payroll buffer", async () => {
  const knobs = { "scenario.operating_citizens": 1, "scenario.citizen_arrival_rate": 0,
    "scenario.operating_income_usd": 1, "scenario.operating_adoption_start_pct": 10,
    "scenario.operating_adoption_end_pct": 50, "scenario.operating_adoption_days": 1,
    "scenario.operating_convert_pct": 50, "scenario.operating_portfolio_pct": 5 };
  const contract = (i) => ({ address: `0x${String(i).padStart(40, "0")}` });
  const wallets = Array.from({ length: 6 }, (_, i) => contract(i + 1));
  const [citizen, mid, savings, small, medium, large] = wallets;
  const [buck, usdc, pool, guard, registry] = [7, 8, 9, 10, 11].map(contract);
  const setup = (flows, days) => {
    const settings = operatingSettings({ ...knobs, "scenario.operating_usdc_flows": flows,
      "scenario.operating_payroll_buffer_days": days }, {});
    const economy = new OperatingEconomy(settings, 0);
    Object.assign(economy, { citizen, midTerm: mid, savings });
    economy.businesses.forEach((firm, i) => { firm.wallet = wallets[i + 3]; });
    economy.reserve = async () => {};
    economy.markPortfolio = async () => {};
    for (const [wallet, opening] of [[citizen, 1000n], [small, 3000n], [medium, 6000n]]) {
      economy.endowments.set(wallet.address, opening);
    }
    return economy;
  };
  const economy = setup(true, 2);
  const balances = Object.fromEntries(wallets.map((wallet, i) => [wallet.address, [1000n, 0n, 0n, 5000n, 8000n, 100n][i]]));
  const buys = [];
  const world = {
    accounting: "net", buck, usdc, householdLivingVendors: new HouseholdLivingVendors([small, medium, large].map((w) => w.address)),
    netMarket: { pool, guard, usdc, fee: 0, execute: (_, __, method, [address, amount, _minimum, buyer]) => {
      assert.deepEqual([method, address], ["buyExactInput", pool.address]);
      buys.push([buyer, amount]);
      return { status: "reverted", transactionHash: "0x01" };
    } },
    session: {
      call: (token, _, [address]) => token === usdc ? balances[address] : 0n,
      contractAt: () => registry,
      client: {
        getBlock: () => ({ number: 7n }),
        readContract: ({ functionName }) => ({
          token0: buck.address, token1: usdc.address, fee: 0, identity: registry.address,
          isVerified: true, isCarrying: true, slot0: [1n << 96n], liquidity: 4_000_000n,
          accountBalancesScaled: [1_000_000n, 1_000_000n],
        })[functionName],
      },
    },
    netSettlementOps: { payExact: (sender, recipient, amount) => {
      assert.ok(amount <= balances[sender]);
      balances[sender] -= amount;
      balances[recipient] += amount;
    } },
  };
  await economy.act(world, 0, 0);
  const day0 = await economy.frame(world, 0);
  assert.equal(day0.payroll_usdc, "2235");
  assert.deepEqual(day0.business_cohorts.map((firm) => firm.payroll_due_usdc), ["1314", "821", "330"]);
  assert.equal(day0.payroll_buffer_usdc, "5160");
  assert.equal(day0.payroll_buffer_gap_usdc, "621");
  assert.equal(day0.protected_usdc, "6621");
  assert.equal(economy.protectedCash(small, balances[small.address]), 2628n);
  assert.equal(economy.protectedCash(medium, balances[medium.address]), 3000n);
  assert.equal(economy.protectedCash(large, balances[large.address]), 269n);

  economy.portfolioActive = true;
  for (const firm of [small, medium, large]) {
    economy.portfolioTargets.set(firm.address, 9000n);
    await OperatingEconomy.prototype.reserve.call(economy, world, firm, 0n, { portfolio: true });
  }
  assert.deepEqual(buys, [[small.address, 2130n], [medium.address, 4849n]]);
  await economy.act(world, 1, 0);
  const day1 = await economy.frame(world, 1);
  assert.equal(day1.payroll_buffer_usdc, "2882");
  assert.equal(day1.payroll_buffer_gap_usdc, "334");
  for (const [flows, days, expected] of [[true, 0, "2235"], [false, 2, undefined]]) {
    const baseline = setup(flows, days);
    for (const [i, wallet] of wallets.entries()) balances[wallet.address] = [1000n, 0n, 0n, 5000n, 8000n, 100n][i];
    await baseline.act(world, 0, 0);
    const frame = await baseline.frame(world, 0);
    assert.equal(frame.payroll_usdc, expected);
    assert.equal(frame.payroll_buffer_usdc, undefined);
    assert.equal(baseline.protectedCash(small, balances[small.address]), 1500n);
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
