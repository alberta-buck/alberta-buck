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

export function operatingSettings(sets, population) {
  const perHousehold = Number(sets["scenario.citizens_per_household"] ?? DEFAULT_CITIZENS_PER_HOUSEHOLD);
  if (!Number.isSafeInteger(perHousehold) || perHousehold < 0 || perHousehold > 100_000) {
    throw new Error("Citizens per household must be a whole number from 0 to 100,000");
  }
  const arrivalSetting = sets["scenario.citizen_arrival_rate"];
  const annual = arrivalSetting === undefined || arrivalSetting === ""
    ? (perHousehold ? DEFAULT_CITIZENS_PER_HOUSEHOLD * (population.debtor_rate + population.investor_rate) : 0)
    : Number(arrivalSetting);
  if (!Number.isFinite(annual) || annual < 0 || annual > 10_000_000) {
    throw new Error("Citizen arrivals must be between 0 and 10,000,000 per year");
  }
  const annualMicros = BigInt(Math.round(annual * Number(USD)));
  if (!perHousehold && !annualMicros) return null;
  const setting = sets["scenario.operating_capital_usd"];
  if (setting === undefined || setting === "") return { perHousehold, annualMicros };
  const usd = Number(setting);
  if (!Number.isFinite(usd) || usd < 1 || usd > 100_000_000) {
    throw new Error("Opening operating capital must be between 1 and 100,000,000 USD");
  }
  return { perHousehold, annualMicros, capital: BigInt(Math.round(usd * Number(USD))) };
}

// Businesses differ in capital share, reserve duration and settlement cadence.
// Wage and supplier amounts scale with operating capital, aggregating recurring
// invoices and staggered paydays into a bounded number of transfers per day.
const BUSINESSES = [
  { label: "Small businesses", capitalBp: 4000n, payDays: 7, reserveDays: 21, peoplePerFirm: 8 },
  { label: "Medium businesses", capitalBp: 2500n, payDays: 14, reserveDays: 35, peoplePerFirm: 50 },
  { label: "Large businesses", capitalBp: 1000n, payDays: 28, reserveDays: 56, peoplePerFirm: 250 },
];
const CITIZEN_CAPITAL_BP = BP - BUSINESSES.reduce((sum, firm) => sum + firm.capitalBp, 0n);
const MID_TERM_SHARE_BP = 4000n;

export class OperatingEconomy {
  constructor(settings, householdCount) {
    this.initialCitizens = settings.perHousehold * householdCount;
    this.annualMicros = settings.annualMicros;
    this.arrived = 0;
    this.businesses = BUSINESSES.map((firm) => ({ ...firm }));
    this.opening = settings.capital ?? BigInt(this.initialCitizens) * DEFAULT_CITIZEN_CAPITAL;
    this.entrantCapital = 0n;
    this.bought = this.sold = this.payroll = this.spending = this.suppliers = this.basketUsd = 0n;
    this.pendingSavings = 0n;
    this.receipts = [];
  }

  get citizens() { return this.initialCitizens + this.arrived; }
  get fundedCapital() { return this.opening + this.entrantCapital; }
  get dailySpending() { return this.fundedCapital * CITIZEN_CAPITAL_BP / (100n * BP); }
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
    await this.fund(world, capital - this.entrantCapital, "entrant-capital");
    this.arrived = Number(due);
    this.entrantCapital = capital;
  }

  balance(world, wallet, token = world.buck) {
    return world.session.call(token, token === world.buck ? "netBalanceOf" : "balanceOf", [wallet.address]);
  }

  async transfer(world, from, to, requested, tag) {
    // Leave one basis point in the wallet for accrual before mining.
    const available = await this.balance(world, from);
    const amount = min(requested, available * 9999n / BP);
    if (amount === 0n) return 0n;
    const receipt = await world.netMarket.execute(from, world.buck, "transfer", [to.address, amount],
      { tag: `operating:${tag}` });
    const received = netTransferValue(world.buck, receipt, from.address, to.address);
    if (received.count !== 1) throw new Error(`Missing operating transfer: ${tag}`);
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
        if (minOut > 0n) this.bought += (await buyBuck(world, market, wallet, amount, { minOut })).paid;
      } else {
        const amount = min(quote.reserve_buck / 400n, (buck - target) * 9999n / BP);
        const minOut = netSaleExpected(quote, amount) * 99n / 100n;
        if (minOut > 0n) this.sold += (await sellBuck(world, market, wallet, amount, { minOut })).received;
      }
    } catch (error) {
      // A confirmed market refusal moves no funds. An unknown result requires reconciliation.
      if (!(error instanceof TransactionReverted)) throw error;
    }
  }

  async act(world, day, tick) {
    if (tick) return;
    await this.admit(world, day);
    if (!this.fundedCapital) return;
    let wages = 0n;
    for (const [i, firm] of this.businesses.entries()) {
      const wage = this.fundedCapital * firm.capitalBp / (BP * 365n);
      const invoice = this.fundedCapital * firm.capitalBp / (BP * 730n);
      await this.reserve(world, firm.wallet, (wage + invoice) * BigInt(firm.reserveDays));
      if (day % firm.payDays === 0) {
        wages += await this.transfer(world, firm.wallet, this.citizen,
          wage * BigInt(firm.payDays), "payroll");
      }
      const vendor = this.businesses[(i + 1) % this.businesses.length];
      this.suppliers += await this.transfer(world, firm.wallet, vendor.wallet, invoice, "supplier");
    }
    this.payroll += wages;
    this.pendingSavings += wages * 3n / 100n;
    const spending = this.dailySpending;
    const before = await this.balance(world, this.citizen);
    const draw = before < this.shortTarget / 2n
      ? await this.transfer(world, this.midTerm, this.citizen, this.shortTarget - before, "reserve-release")
      : 0n;
    for (const firm of this.businesses) {
      this.spending += await this.transfer(world, this.citizen, firm.wallet,
        spending * firm.capitalBp / (BP - CITIZEN_CAPITAL_BP), "spending");
    }
    // Reserve pending long-term contributions above the spending buffer.
    // Send actual wage receipts to a separate funded proxy before investing them.
    const held = await this.balance(world, this.citizen);
    if (held > this.shortTarget && this.pendingSavings > 0n) {
      this.pendingSavings -= await this.transfer(world, this.citizen, this.savings,
        min(held - this.shortTarget, this.pendingSavings), "long-term-saving");
    }
    await this.reserve(world, this.citizen, this.shortTarget);
    if (!draw) await this.reserve(world, this.midTerm, this.midTarget);
    if (day % 14 === 0) await this.invest(world);
  }

  async invest(world) {
    const before = await this.balance(world, this.savings);
    if (before < 10n * USD) return;
    // Reuse the verified household deposit path, which halves a refused deposit
    // and leaves any undispatched savings in the wallet.
    const result = await world.households.depositBuck({ account: this.savings.key });
    if (result.rid === undefined) return;
    this.receipts.push(result.rid);
    this.basketUsd += (before - await this.balance(world, this.savings)) * (await world.spotUB()) / USD;
  }

  async frame(world) {
    const [citizen, mid, pending, ...firms] = await Promise.all([this.citizen, this.midTerm, this.savings,
      ...this.businesses.map((firm) => firm.wallet)]
      .map(async (wallet) => ({ buck: await this.balance(world, wallet), usdc: await this.balance(world, wallet, world.usdc) })));
    const cohorts = this.businesses.map((firm, i) => ({
      label: firm.label, businesses: Math.ceil(this.citizens * Number(firm.capitalBp) / Number(BP) / firm.peoplePerFirm),
      buck: String(firms[i].buck), reserve_days: firm.reserveDays,
    }));
    return {
      citizens: this.citizens,
      initial_citizens: this.initialCitizens,
      arrived_citizens: this.arrived,
      businesses: cohorts.reduce((sum, firm) => sum + firm.businesses, 0),
      opening_usdc: String(this.opening),
      entrant_usdc: String(this.entrantCapital),
      citizen_buck: String(citizen.buck + mid.buck),
      citizen_short_buck: String(citizen.buck),
      citizen_mid_buck: String(mid.buck),
      citizen_short_target_buck: String(this.shortTarget),
      citizen_mid_target_buck: String(this.midTarget),
      business_buck: String(firms.reduce((sum, firm) => sum + firm.buck, 0n)),
      pending_savings_buck: String(pending.buck),
      banked_usdc: String([citizen, mid, pending, ...firms].reduce((sum, wallet) => sum + wallet.usdc, 0n)),
      bought_usdc: String(this.bought), sold_usdc: String(this.sold),
      payroll_buck: String(this.payroll), spending_buck: String(this.spending), supplier_buck: String(this.suppliers),
      basket_usdc: String(this.basketUsd),
      business_cohorts: cohorts,
    };
  }
}
