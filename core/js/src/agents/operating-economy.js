// Representative wallets for the payment economy around the individually
// modeled households. The opening USDC budget is the only external funding.
import { buyBuck, openTrading, sellBuck } from "../market.js";
import { netPurchaseExpected, netSaleExpected, observeNetMarket } from "../net-market-quote.js";
import { netTransferValue } from "../net-world.js";
import { TransactionReverted } from "../session.js";

const USD = 1_000_000n;
const BP = 10_000n;
const min = (a, b) => a < b ? a : b;

export function operatingSettings(sets) {
  const perHousehold = Number(sets["scenario.citizens_per_household"] ?? 0);
  if (!Number.isSafeInteger(perHousehold) || perHousehold < 0 || perHousehold > 100_000) {
    throw new Error("Citizens per household must be a whole number from 0 to 100,000");
  }
  if (!perHousehold) return null;
  const setting = sets["scenario.operating_capital_usd"];
  if (setting === undefined || setting === "") return { perHousehold };
  const usd = Number(setting);
  if (!Number.isFinite(usd) || usd < 1 || usd > 100_000_000) {
    throw new Error("Opening operating capital must be between 1 and 100,000,000 USD");
  }
  return { perHousehold, capital: BigInt(Math.round(usd * Number(USD))) };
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

export class OperatingEconomy {
  constructor(settings, householdCount) {
    this.citizens = settings.perHousehold * Math.max(1, householdCount);
    const capital = settings.capital ?? BigInt(this.citizens) * 50n * USD;
    this.businesses = BUSINESSES.map((firm) => ({
      ...firm, count: Math.ceil(this.citizens * Number(firm.capitalBp) / Number(BP) / firm.peoplePerFirm),
      wage: capital * firm.capitalBp / (BP * 365n), invoice: capital * firm.capitalBp / (BP * 730n),
    }));
    this.opening = capital;
    this.bought = this.sold = this.payroll = this.spending = this.suppliers = this.basketUsd = 0n;
    this.pendingSavings = 0n;
    this.receipts = [];
  }

  async setup(world) {
    // Public ordinary proxies take part in the same market as the household wallets.
    // They have no BuckCredit facilities and cannot issue BUCKs.
    const account = async (name, capital, trading = true) => {
      const key = { address: `operating:${name}` };
      const proxy = await world.proxyFor(key);
      if (capital) await world.fiatIn(key, capital, { tag: "operating:opening-capital" });
      if (trading) await openTrading(world, world.netMarket, proxy);
      return { key, address: proxy.address };
    };
    for (const [i, firm] of this.businesses.entries()) {
      firm.wallet = await account(`business:${i}`, this.opening * firm.capitalBp / BP);
    }
    const businessCapital = this.businesses.reduce((sum, firm) => sum + this.opening * firm.capitalBp / BP, 0n);
    this.citizen = await account("citizens", this.opening - businessCapital);
    this.savings = await account("savings", 0n, false);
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
    let wages = 0n;
    for (const [i, firm] of this.businesses.entries()) {
      await this.reserve(world, firm.wallet, (firm.wage + firm.invoice) * BigInt(firm.reserveDays));
      if (day % firm.payDays === 0) {
        wages += await this.transfer(world, firm.wallet, this.citizen,
          firm.wage * BigInt(firm.payDays), "payroll");
      }
      const vendor = this.businesses[(i + 1) % this.businesses.length];
      this.suppliers += await this.transfer(world, firm.wallet, vendor.wallet, firm.invoice, "supplier");
    }
    this.payroll += wages;
    this.pendingSavings += wages * 3n / 100n;
    const spending = this.opening * CITIZEN_CAPITAL_BP / (100n * BP);
    for (const firm of this.businesses) {
      this.spending += await this.transfer(world, this.citizen, firm.wallet,
        spending * firm.capitalBp / (BP - CITIZEN_CAPITAL_BP), "spending");
    }
    // Reserve pending long-term contributions above a short-term spending buffer.
    // Send actual wage receipts to a separate funded proxy before investing them.
    const target = 14n * spending;
    const held = await this.balance(world, this.citizen);
    if (held > target && this.pendingSavings > 0n) {
      this.pendingSavings -= await this.transfer(world, this.citizen, this.savings,
        min(held - target, this.pendingSavings), "long-term-saving");
    }
    await this.reserve(world, this.citizen, target);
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
    const [citizen, pending, ...firms] = await Promise.all([this.citizen, this.savings, ...this.businesses.map((firm) => firm.wallet)]
      .map(async (wallet) => ({ buck: await this.balance(world, wallet), usdc: await this.balance(world, wallet, world.usdc) })));
    return {
      citizens: this.citizens,
      businesses: this.businesses.reduce((sum, firm) => sum + firm.count, 0),
      opening_usdc: String(this.opening),
      citizen_buck: String(citizen.buck),
      business_buck: String(firms.reduce((sum, firm) => sum + firm.buck, 0n)),
      pending_savings_buck: String(pending.buck),
      banked_usdc: String([citizen, pending, ...firms].reduce((sum, wallet) => sum + wallet.usdc, 0n)),
      bought_usdc: String(this.bought), sold_usdc: String(this.sold),
      payroll_buck: String(this.payroll), spending_buck: String(this.spending), supplier_buck: String(this.suppliers),
      basket_usdc: String(this.basketUsd),
      business_cohorts: this.businesses.map((firm, i) => ({
        label: firm.label, businesses: firm.count, buck: String(firms[i].buck), reserve_days: firm.reserveDays,
      })),
    };
  }
}
