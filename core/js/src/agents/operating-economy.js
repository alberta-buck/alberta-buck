// Representative wallets for the payment economy around the individually
// modeled households. Opening and entrant capital are the only external funding.
import { buyBuck, openTrading, sellBuck } from "../market.js";
import { netPurchaseExpected, netSaleExpected, observeNetMarket } from "../net-market-quote.js";
import { netTransferValue } from "../net-world.js";
import { TransactionReverted } from "../session.js";

const USD = 1_000_000n;
const BP = 10_000n;
const YEAR_QUARTER_DAYS = 1461n;
const DEFAULT_CITIZENS_PER_HOUSEHOLD = 10;
const DEFAULT_CITIZEN_CAPITAL = 50n * USD;
const min = (a, b) => a < b ? a : b;
const max = (a, b) => a > b ? a : b;

export function defaultCitizenArrivalRate(perHousehold, population) {
  return perHousehold * (population.debtor_rate + population.investor_rate);
}

export function operatingSettings(sets, population) {
  const perHousehold = Number(sets["scenario.citizens_per_household"] ?? DEFAULT_CITIZENS_PER_HOUSEHOLD);
  if (!Number.isSafeInteger(perHousehold) || perHousehold < 0 || perHousehold > 100_000) {
    throw new Error("Citizens per household must be a whole number from 0 to 100,000");
  }
  const arrivalSetting = sets["scenario.citizen_arrival_rate"];
  const annual = arrivalSetting === undefined || arrivalSetting === ""
    ? defaultCitizenArrivalRate(perHousehold, population)
    : Number(arrivalSetting);
  if (!Number.isFinite(annual) || annual < 0 || annual > 10_000_000) {
    throw new Error("Citizen arrivals must be between 0 and 10,000,000 per year");
  }
  const annualMicros = BigInt(Math.round(annual * Number(USD)));
  if (!perHousehold && !annualMicros) return null;
  const startDay = Number(sets["scenario.operating_start_day"] ?? 0);
  if (!Number.isSafeInteger(startDay) || startDay < 0) {
    throw new Error("The operating economy start day must be a nonnegative integer");
  }
  const reserveCurrency = sets["scenario.operating_reserve_currency"] ?? "BUCK";
  if (!["BUCK", "USDC"].includes(reserveCurrency)) throw new Error("Operating reserves must use BUCK or USDC");
  const farmSetting = sets["scenario.operating_farm"] ?? false;
  if (![true, false, "true", "false"].includes(farmSetting)) throw new Error("Operating farm must be true or false");
  const farm = farmSetting === true || farmSetting === "true";
  const setting = sets["scenario.operating_capital_usd"];
  if (setting === undefined || setting === "") return { perHousehold, annualMicros, reserveCurrency, startDay, farm };
  const usd = Number(setting);
  if (!Number.isFinite(usd) || usd < 1 || usd > 100_000_000) {
    throw new Error("Opening operating capital must be between 1 and 100,000,000 USD");
  }
  return { perHousehold, annualMicros, reserveCurrency, startDay, farm, capital: BigInt(Math.round(usd * Number(USD))) };
}

// Businesses differ in capital share, reserve duration and settlement cadence.
// Wage and supplier amounts scale with operating capital, aggregating recurring
// invoices and staggered paydays into a bounded number of transfers per day.
const BUSINESSES = [
  { label: "Small businesses", capitalBp: 4000n, payDays: 7, reserveDays: 21, peoplePerFirm: 8 },
  { label: "Medium businesses", capitalBp: 2500n, payDays: 14, reserveDays: 35, peoplePerFirm: 50 },
  { label: "Large businesses", capitalBp: 1000n, payDays: 28, reserveDays: 56, peoplePerFirm: 250 },
];
const BUSINESS_BP = BUSINESSES.reduce((sum, firm) => sum + firm.capitalBp, 0n);
const MID_TERM_SHARE_BP = 4000n;
// Pilot assumptions: 90% of wages for spending, 7% for mid-term reserves,
// and 3% for long-term savings. Funded working cash bridges gaps between paydays.
const SPENDING_BP = 9000n;
const MID_REFILL_BP = 700n;
const LONG_SAVING_BP = 300n;
const MAX_PAY_DAYS = BigInt(Math.max(...BUSINESSES.map((firm) => firm.payDays)));

function plannedSpending(capital) {
  const wages = BUSINESSES.reduce((sum, firm) => sum + capital * firm.capitalBp / (365n * BP), 0n);
  return wages * SPENDING_BP / BP;
}

export class OperatingEconomy {
  constructor(settings, householdCount) {
    this.initialCitizens = settings.perHousehold * householdCount;
    this.annualMicros = settings.annualMicros;
    this.startDay = settings.startDay;
    this.reserveCurrency = settings.reserveCurrency;
    this.arrived = 0;
    this.businesses = BUSINESSES.map((firm, index) => ({
      ...firm, farm: settings.farm && index === BUSINESSES.length - 1,
      wageDue: 0n, wageArrears: 0n, payroll: 0n, spending: 0n, supplierPaid: 0n, supplierReceived: 0n,
    }));
    this.opening = settings.capital ?? BigInt(this.initialCitizens) * DEFAULT_CITIZEN_CAPITAL;
    this.earnedSpendingBudget = 0n;
    this.flows = {
      entrant_usdc: 0n, bought_usdc: 0n, sold_usdc: 0n, payroll_buck: 0n, spending_buck: 0n,
      payroll_accrual_buck: 0n,
      planned_spending_buck: 0n, spending_gap_buck: 0n, funded_cash_spent_buck: 0n, reserve_funded_spending_buck: 0n,
      supplier_buck: 0n, reserve_release_buck: 0n, reserve_refill_buck: 0n, savings_transfer_buck: 0n,
      basket_buck: 0n, basket_usdc: 0n,
    };
    this.priorFlows = { ...this.flows };
    this.receipts = [];
  }

  get citizens() { return this.initialCitizens + this.arrived; }
  get fundedCapital() { return this.opening + this.flows.entrant_usdc; }
  get dailySpending() { return plannedSpending(this.fundedCapital); }
  get shortTarget() { return 14n * this.dailySpending; }
  get midTarget() { return 45n * this.dailySpending; }

  async setup(world) {
    // Public ordinary proxies take part in the same market as the household wallets.
    // They have no BuckCredit facilities and cannot issue BUCKs.
    const account = async (name, trading = true) => {
      const key = { address: `operating:${name}` };
      const proxy = await world.proxyFor(key);
      if (trading) await openTrading(world, world.netMarket, proxy);
      return { key, address: proxy.address };
    };
    for (const [i, firm] of this.businesses.entries()) {
      firm.wallet = await account(`business:${i}`);
    }
    this.citizen = await account("citizens");
    this.midTerm = await account("citizen-reserve");
    this.savings = await account("savings", false);
    await this.fund(world, this.opening, "opening-capital");
  }

  async fund(world, capital, reason) {
    const tag = `operating:${reason}`;
    let remaining = capital;
    for (const firm of this.businesses) {
      const amount = capital * firm.capitalBp / BP;
      if (amount) await world.fiatIn(firm.wallet.key, amount, { tag });
      remaining -= amount;
    }
    const mid = remaining * MID_TERM_SHARE_BP / BP;
    if (mid) await world.fiatIn(this.midTerm.key, mid, { tag });
    if (remaining > mid) await world.fiatIn(this.citizen.key, remaining - mid, { tag });
  }

  async admit(world, day) {
    // Integer microcitizens per year keep fractional schedules reproducible.
    // The first elapsed calendar day is day 1, after opening closes.
    const due = BigInt(day) * this.annualMicros * 4n / (USD * YEAR_QUARTER_DAYS);
    if (due <= BigInt(this.arrived)) return;
    const capital = this.initialCitizens
      ? this.opening * due / BigInt(this.initialCitizens) : DEFAULT_CITIZEN_CAPITAL * due;
    await this.fund(world, capital - this.flows.entrant_usdc, "entrant-capital");
    this.arrived = Number(due);
    this.flows.entrant_usdc = capital;
  }

  balance(world, wallet, token = world.buck) {
    return world.session.call(token, token === world.buck ? "netBalanceOf" : "balanceOf", [wallet.address]);
  }

  async transfer(world, from, to, requested, tag) {
    if (requested === 0n) return 0n;
    // Leave one basis point in the wallet for accrual before mining.
    let available = await this.balance(world, from);
    if (this.reserveCurrency === "USDC" && available < requested * BP / 9999n + 1n) {
      await this.reserve(world, from, requested * 101n / 100n + 2n);
      available = await this.balance(world, from);
    }
    const amount = min(requested, available * 9999n / BP);
    if (amount === 0n) return 0n;
    const receipt = await world.netMarket.execute(from, world.buck, "transfer", [to.address, amount],
      { tag: `operating:${tag}` });
    const received = netTransferValue(world.buck, receipt, from.address, to.address);
    if (received.count !== 1 || received.nominal !== amount) throw new Error(`Operating ${tag} transfer evidence mismatch`);
    return received.netScaled / (10n ** 36n);
  }

  async reserve(world, wallet, target) {
    const market = world.netMarket;
    const [buck, cash] = await Promise.all([this.balance(world, wallet), this.balance(world, wallet, world.usdc)]);
    if (buck >= target && buck <= target * 5n / 4n + 1n) return;
    const quote = await observeNetMarket(world.session, world.buck, world.usdc, market.pool, market.fee);
    try {
      if (buck < target) {
        const amount = min(cash, min(quote.reserve_usdc / 400n, (target - buck) * quote.price_num / quote.price_den));
        const minOut = netPurchaseExpected(quote, amount) * 99n / 100n;
        if (minOut > 0n) this.flows.bought_usdc += (await buyBuck(world, market, wallet, amount, { minOut })).paid;
      } else {
        const amount = min(quote.reserve_buck / 400n, (buck - target) * 9999n / BP);
        const minOut = netSaleExpected(quote, amount) * 99n / 100n;
        if (minOut > 0n) this.flows.sold_usdc += (await sellBuck(world, market, wallet, amount, { minOut })).received;
      }
    } catch (error) {
      // A confirmed market refusal moves no funds. An unknown result requires reconciliation.
      if (!(error instanceof TransactionReverted)) throw error;
    }
  }

  async act(world, day, tick) {
    if (tick) return;
    this.priorFlows = { ...this.flows };
    const elapsed = day - this.startDay;
    await this.admit(world, elapsed);
    if (!this.fundedCapital) return;
    let wages = 0n;
    for (const [i, firm] of this.businesses.entries()) {
      const wage = this.fundedCapital * firm.capitalBp / (BP * 365n);
      const invoice = this.fundedCapital * firm.capitalBp / (BP * 730n);
      firm.wageDue += wage;
      this.flows.payroll_accrual_buck += wage;
      if (this.reserveCurrency === "BUCK") {
        await this.reserve(world, firm.wallet, (wage + invoice) * BigInt(firm.reserveDays) + firm.wageArrears);
      }
      if ((elapsed + 1) % firm.payDays === 0) {
        const paid = await this.transfer(world, firm.wallet, this.citizen, firm.wageDue, "payroll");
        wages += paid;
        firm.payroll += paid;
        this.flows.payroll_buck += paid;
        firm.wageDue -= paid;
        firm.wageArrears = firm.wageDue;
      }
      const vendor = this.businesses[(i + 1) % this.businesses.length];
      const delivered = await this.transfer(world, firm.wallet, vendor.wallet, invoice, "supplier");
      // Count the same delivered value for both parties.
      firm.supplierPaid += delivered;
      vendor.supplierReceived += delivered;
      this.flows.supplier_buck += delivered;
    }
    if (!elapsed && this.reserveCurrency === "BUCK") {
      await this.reserve(world, this.citizen, this.shortTarget);
      await this.reserve(world, this.midTerm, this.midTarget);
    }
    await this.citizenBudget(world, wages);
    if (this.reserveCurrency === "BUCK") {
      await this.reserve(world, this.citizen, this.shortTarget);
      await this.reserve(world, this.midTerm, this.midTarget);
    } else {
      for (const wallet of [...this.businesses.map((firm) => firm.wallet), this.citizen, this.midTerm]) {
        await this.reserve(world, wallet, 0n);
      }
    }
    if (elapsed % 14 === 0) await this.invest(world);
  }

  async operatingBalance(world, wallet) {
    const buck = await this.balance(world, wallet);
    if (this.reserveCurrency === "BUCK") return buck;
    const price = await world.spotUB();
    return buck + (price ? await this.balance(world, wallet, world.usdc) * USD / price : 0n);
  }

  async citizenBudget(world, wages) {
    const spending = this.dailySpending;
    const shortTarget = this.shortTarget;
    const earned = wages * SPENDING_BP / BP;
    this.earnedSpendingBudget = min(this.earnedSpendingBudget + earned, MAX_PAY_DAYS * spending);
    // The cumulative allowance grows only with external funding and is used once.
    const workingCash = max(0n, shortTarget - this.flows.funded_cash_spent_buck);
    const held = await this.operatingBalance(world, this.citizen);
    // A reserve draw can authorize only today's purchases.
    const need = max(0n, spending - min(held, this.earnedSpendingBudget + workingCash));
    const draw = need > 0n
      ? await this.transfer(world, this.midTerm, this.citizen, need, "reserve-release") : 0n;
    const budget = min(spending, this.earnedSpendingBudget + workingCash + draw);
    let paid = 0n;
    let remaining = budget;
    for (const [i, firm] of this.businesses.entries()) {
      const amount = i === this.businesses.length - 1 ? remaining : budget * firm.capitalBp / BUSINESS_BP;
      const delivered = await this.transfer(world, this.citizen, firm.wallet, amount, "spending");
      paid += delivered;
      firm.spending += delivered;
      this.flows.spending_buck += delivered;
      remaining -= amount;
    }
    const earnedUsed = min(this.earnedSpendingBudget, paid);
    this.earnedSpendingBudget -= earnedUsed;
    const workingUsed = min(workingCash, paid - earnedUsed);
    this.flows.planned_spending_buck += spending;
    this.flows.spending_gap_buck += spending - paid;
    this.flows.funded_cash_spent_buck += workingUsed;
    this.flows.reserve_release_buck += draw;
    this.flows.reserve_funded_spending_buck += paid - earnedUsed - workingUsed;

    const surplus = max(0n, await this.operatingBalance(world, this.citizen) - shortTarget);
    if (surplus && wages) {
      const midGap = max(0n, this.midTarget - await this.operatingBalance(world, this.midTerm));
      const refill = await this.transfer(world, this.citizen, this.midTerm,
        min(surplus, min(midGap, wages * MID_REFILL_BP / BP)), "reserve-refill");
      this.flows.reserve_refill_buck += refill;
      this.flows.savings_transfer_buck += await this.transfer(world, this.citizen, this.savings,
        min(surplus - refill, wages * LONG_SAVING_BP / BP), "long-term-saving");
    }
  }

  async invest(world) {
    const before = await this.balance(world, this.savings);
    if (before < 10n * USD) return;
    // Reuse the verified household deposit path, which halves a refused deposit
    // and leaves any undispatched savings in the wallet.
    const result = await world.households.depositBuck({ account: this.savings.key });
    if (result.rid === undefined) return;
    this.receipts.push(result.rid);
    this.flows.basket_buck += result.amount;
    this.flows.basket_usdc += result.amount * (await world.spotUB()) / USD;
  }

  async frame(world, day) {
    const [citizen, mid, pending, ...firms] = await Promise.all([this.citizen, this.midTerm, this.savings,
      ...this.businesses.map((firm) => firm.wallet)]
      .map(async (wallet) => ({ buck: await this.balance(world, wallet), usdc: await this.balance(world, wallet, world.usdc) })));
    const cohorts = this.businesses.map((firm, i) => ({
      label: firm.farm ? "Example farm" : firm.label,
      businesses: firm.farm ? 1 : Math.ceil(this.citizens * Number(firm.capitalBp) / Number(BP) / firm.peoplePerFirm),
      reserve_days: firm.reserveDays, buck: String(firms[i].buck), usdc: String(firms[i].usdc),
      payroll_buck: String(firm.payroll), payroll_arrears_buck: String(firm.wageArrears),
      spending_buck: String(firm.spending), supplier_paid_buck: String(firm.supplierPaid),
      supplier_received_buck: String(firm.supplierReceived),
    }));
    const businessBuck = firms.reduce((sum, firm) => sum + firm.buck, 0n);
    const spending = this.dailySpending;
    const daily = Object.fromEntries(Object.entries(this.flows).map(([key, value]) =>
      [key, String(value - this.priorFlows[key])]));
    const midReserve = this.reserveCurrency === "USDC" ? await this.operatingBalance(world, this.midTerm) : mid.buck;
    daily.opening_usdc = String(day === this.startDay ? this.opening : 0n);
    return {
      reserve_currency: this.reserveCurrency,
      citizen_mid_reserve_buck_equivalent: String(midReserve),
      citizens: this.citizens,
      initial_citizens: this.initialCitizens,
      arrived_citizens: this.arrived,
      businesses: cohorts.reduce((sum, firm) => sum + firm.businesses, 0),
      opening_usdc: String(this.opening),
      citizen_buck: String(citizen.buck + mid.buck),
      citizen_short_buck: String(citizen.buck),
      citizen_mid_buck: String(mid.buck),
      citizen_daily_spending_target_buck: String(spending),
      citizen_short_target_buck: String(this.shortTarget),
      citizen_mid_target_buck: String(this.midTarget),
      citizen_mid_shortfall_buck: String(max(0n, this.midTarget - midReserve)),
      citizen_mid_days_of_spending: spending ? Number(midReserve * 100n / spending) / 100 : null,
      citizen_net_saving_buck: String(this.flows.payroll_buck - this.flows.spending_buck),
      payroll_accrued_unpaid_buck: String(this.businesses.reduce((sum, firm) => sum + firm.wageDue, 0n)),
      payroll_arrears_buck: String(this.businesses.reduce((sum, firm) => sum + firm.wageArrears, 0n)),
      business_buck: String(businessBuck),
      liquid_operating_buck: String(citizen.buck + mid.buck + businessBuck),
      pending_savings_buck: String(pending.buck),
      banked_usdc: String([citizen, mid, pending, ...firms].reduce((sum, wallet) => sum + wallet.usdc, 0n)),
      basket_receipts: this.receipts.length,
      business_cohorts: cohorts,
      daily_flows: daily,
      ...Object.fromEntries(Object.entries(this.flows).map(([key, value]) => [key, String(value)])),
    };
  }
}
