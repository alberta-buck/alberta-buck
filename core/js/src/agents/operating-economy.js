// Representative wallets for the payment economy around the individually
// modeled households. Optional outside buyers have a separate finite budget.
import { OperatingCustomers } from "./operating-customers.js";
import { bestConversionRoute, setupConversionRoutes } from "./conversion-routes.js";
import { HouseholdLivingVendors } from "./household-calendar.js";
import { settleOperatingOpening } from "./operating-opening.js";
import { OperatingUsdcFlows } from "./operating-usdc.js";
import { AssetBooks, FIRM_WEAR } from "./asset-books.js";
import { SavingsMarket } from "./savings-market.js";
import { BondProjects } from "./bond-projects.js";
import { CommoditySellers } from "./commodity-sellers.js";
import { FirmCredit } from "./firm-credit.js";
import { FirmProfits } from "./firm-profits.js";
import { FirmShares } from "./firm-shares.js";
import { fairUsdc } from "./net-household.js";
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
const ORDER_FIELDS = {
  buy: ["usdc", ["intended", "cash_limited", "depth_limited", "unquoted", "refused", "filled", "unfilled"]],
  sell: ["buck", ["intended", "depth_limited", "unquoted", "refused", "filled", "unfilled"]],
};
const ROUTE_STAGES = ["filled", "partial", "refused", "unquoted"];
const USDC_CUMULATIVE = ["payroll_due_usdc", "payroll_usdc", "planned_spending_usdc", "spending_usdc"];
const USDC_MISSES = ["payroll_misses", "spending_misses"];

export function defaultCitizenArrivalRate(perHousehold, population) {
  return perHousehold * (population.debtor_rate + population.investor_rate);
}

function policySetting(sets, name, fallback, low, high, scale = 1) {
  const key = `scenario.${name}`;
  const value = sets[key] ?? fallback;
  const decimal = typeof value === "number" || (typeof value === "string" &&
    /^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i.test(value.trim()));
  const number = decimal ? Number(value) : NaN;
  // Check the round trip so decimal percentages such as 0.29 yield exact basis points.
  const units = Math.round(number * scale);
  if (!(number >= low && number <= high && units / scale === number)) {
    const precision = scale === 1 ? "a whole number" : "a percentage with at most two decimal places";
    throw new Error(`${key} must be ${precision} from ${low} to ${high}`);
  }
  return units || 0;
}

function incomePolicy(sets) {
  const income = sets["scenario.operating_income_usd"];
  if (income == null || (typeof income === "string" && !income.trim())) return null;
  return {
    incomeUsd: policySetting(sets, "operating_income_usd", undefined, 1, 1_000_000),
    startBp: policySetting(sets, "operating_adoption_start_pct", 10, 0, 100, 100),
    endBp: policySetting(sets, "operating_adoption_end_pct", 10, 0, 100, 100),
    adoptionDays: policySetting(sets, "operating_adoption_days", 0, 0, 36_500),
    trustPct: policySetting(sets, "operating_trust_pct", 0, 0, 500),
    expecting: policySetting(sets, "operating_expecting", 0, 0, 30),
    shortDays: policySetting(sets, "operating_short_days", 14, 1, 365),
    midDays: policySetting(sets, "operating_mid_days", 7, 0, 365),
    businessDays: policySetting(sets, "operating_business_days", 27, 1, 365),
    externalBudgetUsd: policySetting(sets, "operating_external_budget_usd", 0, 0, 100_000_000),
    externalDays: policySetting(sets, "operating_external_days", 365, 1, 36_500),
  };
}

/** BUCK's share of pay after a week, in basis points. It spreads by example, a
 *  half-share fastest, while the price is within 3% of the basket. Trust is
 *  lost up to three times faster than that when it is not. */
export function trustedBp(bp, bvib, yearlyPct) {
  const share = bp / 10_000, steady = Math.max(-3, 1 - Math.abs(bvib - 1) / .03);
  return Math.min(10_000, Math.max(200, bp + 10_000 * yearlyPct / 100 * share * (1.02 - share) * steady * 7 / 365));
}

const PPM = 1_000_000n;

/** What people and firms hold beside their bills, in ppm of what they would at one
 *  basket. They expect the BUCK back there, so they wait while it is dear and
 *  stock up while it is cheap. `expecting` is the % they shed for each 1%. */
export function heldPpm(bvib, expecting) {
  return BigInt(Math.round(1e6 * Math.exp(Math.min(1.5, expecting * (bvib - 1)))));
}

/** How much of their usual issuing firms do at this price, when they expect the
 *  BUCK back at one basket: less as it gets cheap, and nothing at 3%. */
export function firmsIssuing(bvib) {
  return Math.min(1, Math.max(0, 1 - (bvib - 1) / .03));
}

export function adoptionBp(policy, elapsed) {
  const { startBp, endBp, adoptionDays } = policy;
  const days = Math.max(0, elapsed - (policy.rampFrom ?? 0));
  if (days >= adoptionDays) return endBp;
  return Math.floor((startBp * (adoptionDays - days) + endBp * days) / adoptionDays);
}

function optionalWhole(sets, name, low, high) {
  const value = sets[`scenario.${name}`];
  return value == null || (typeof value === "string" && !value.trim()) ? null
    : policySetting(sets, name, undefined, low, high);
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
  const policy = incomePolicy(sets);
  const wealthUsd = optionalWhole(sets, "operating_wealth_usd", 1, Number.MAX_SAFE_INTEGER);
  const convertBp = BigInt(policySetting(sets, "operating_convert_pct", 100, 0, 100, 100));
  const portfolioBp = BigInt(policySetting(sets, "operating_portfolio_pct", 0, 0, 100, 100));
  const portfolioDays = policySetting(sets, "operating_portfolio_days", 0, 0, 36_500);
  const conversionDays = optionalWhole(sets, "operating_conversion_days", 0, 36_500);
  const arrivalDays = optionalWhole(sets, "operating_arrival_days", 0, 36_500);
  const openingSetting = sets["scenario.operating_mature_opening"] ?? false;
  if (![true, false, "true", "false"].includes(openingSetting)) {
    throw new Error("scenario.operating_mature_opening must be true or false");
  }
  const matureOpening = openingSetting === true || openingSetting === "true";
  const initialCitizens = optionalWhole(sets, "operating_citizens", matureOpening ? 0 : 1, 10_000_000);
  const diagnostics = sets["scenario.operating_trade_diagnostics"] ?? false;
  if (![true, false, "true", "false"].includes(diagnostics)) {
    throw new Error("scenario.operating_trade_diagnostics must be true or false");
  }
  const conversionRoute = sets["scenario.operating_conversion_route"] ?? "direct";
  if (!["direct", "routed", "best"].includes(conversionRoute)) {
    throw new Error("scenario.operating_conversion_route must be direct, routed or best");
  }
  const usdcSetting = sets["scenario.operating_usdc_flows"] ?? false;
  if (![true, false, "true", "false"].includes(usdcSetting)) {
    throw new Error("scenario.operating_usdc_flows must be true or false");
  }
  const usdcFlows = usdcSetting === true || usdcSetting === "true";
  if (usdcFlows && !policy) throw new Error("scenario.operating_usdc_flows requires scenario.operating_income_usd");
  const improvementPct = policySetting(sets, "operating_improvement_pct", 0, 0, 100);
  if (improvementPct && !usdcFlows) throw new Error("scenario.operating_improvement_pct requires scenario.operating_usdc_flows");
  const wagesFirst = sets["scenario.operating_wages_first"] ?? false;
  if (![true, false, "true", "false"].includes(wagesFirst)) throw new Error("scenario.operating_wages_first must be true or false");
  const saveProceeds = sets["scenario.operating_save_buck_proceeds"] ?? false;
  if (![true, false, "true", "false"].includes(saveProceeds)) throw new Error("scenario.operating_save_buck_proceeds must be true or false");
  if (String(saveProceeds) === "true" && !usdcFlows) throw new Error("scenario.operating_save_buck_proceeds requires scenario.operating_usdc_flows");
  const firmCashDays = optionalWhole(sets, "operating_firm_cash_days", 0, 365) ?? 0;
  if (firmCashDays && !usdcFlows) throw new Error("scenario.operating_firm_cash_days requires scenario.operating_usdc_flows");
  const basketSavingPct = policySetting(sets, "operating_basket_saving_pct", 0, 0, 100);
  if (basketSavingPct && !usdcFlows) throw new Error("scenario.operating_basket_saving_pct requires scenario.operating_usdc_flows");
  const cushionFromSavings = policySetting(sets, "operating_cushion_from_savings", 0, 0, 1) === 1;
  if (cushionFromSavings && !usdcFlows) throw new Error("scenario.operating_cushion_from_savings requires scenario.operating_usdc_flows");
  const usualPayDays = optionalWhole(sets, "operating_usual_pay_days", 0, 3650) ?? 0;
  const projectPct = policySetting(sets, "operating_project_pct", 0, 0, 20);
  if (projectPct && !usdcFlows) throw new Error("scenario.operating_project_pct requires scenario.operating_usdc_flows");
  const projects = projectPct ? { pct: projectPct, timingPct: policySetting(sets, "operating_project_timing_pct", 0, 0, 500),
    weeks: policySetting(sets, "operating_project_weeks", 52, 4, 520) } : null;
  const firmAssetsPct = optionalWhole(sets, "operating_firm_assets_pct", 0, 1000) ?? 0;
  if (firmAssetsPct && !policy) throw new Error("scenario.operating_firm_assets_pct requires scenario.operating_income_usd");
  const firmCreditDays = optionalWhole(sets, "operating_firm_credit_days", 0, 365) ?? 14;
  const firmRepayPct = policySetting(sets, "operating_firm_repay_pct", 0, 0, 100);
  const firmRepayWearPct = policySetting(sets, "operating_firm_repay_wear_pct", 0, 0, 300);
  const shareSavingPct = policySetting(sets, "operating_share_saving_pct", 0, 0, 100);
  if (shareSavingPct && !policy) throw new Error("scenario.operating_share_saving_pct requires scenario.operating_income_usd");
  const shareYieldPct = policySetting(sets, "operating_share_yield_pct", 5, 0, 20);
  const assetBooks = policySetting(sets, "operating_asset_books", 0, 0, 1) ? {
    insuredPct: policySetting(sets, "operating_asset_insured_pct", 20, 0, 100),
    renewalPct: policySetting(sets, "operating_firm_renewal_pct", 100, 0, 200),
    technologyPct: policySetting(sets, "operating_technology_pct", 0, 0, 10) } : null;
  if (assetBooks && (!policy || !usdcFlows)) throw new Error("scenario.operating_asset_books requires income and USDC flows");
  const wagePct = policySetting(sets, "operating_wage_share_pct", 100, 40, 100);
  if (wagePct < 100 && !assetBooks) throw new Error("scenario.operating_wage_share_pct requires scenario.operating_asset_books");
  const firmSpreadPct = policySetting(sets, "operating_firm_spread_pct", 0, 0, 60);
  const customerSwitchPct = policySetting(sets, "operating_customer_switch_pct", 50, 0, 300);
  // With asset books, saved dollars go to whoever pays the yield. This share of pay is spent on homes at the usual one.
  const homesPct = policySetting(sets, "operating_yield_homes_pct", 0, 0, 20);
  if (homesPct && !assetBooks) throw new Error("scenario.operating_yield_homes_pct requires scenario.operating_asset_books");
  if (improvementPct && assetBooks) throw new Error("scenario.operating_yield_homes_pct replaces scenario.operating_improvement_pct with asset books");
  const outsideTrade = policySetting(sets, "operating_outside_trade", 0, 0, 1) === 1;
  if (outsideTrade && wagePct === 100) throw new Error("scenario.operating_outside_trade requires scenario.operating_wage_share_pct below 100");
  if (firmSpreadPct && wagePct === 100) throw new Error("scenario.operating_firm_spread_pct requires scenario.operating_wage_share_pct below 100");
  const sellersSpendPct = policySetting(sets, "operating_sellers_spend_pct", 0, 0, 100);
  const wagesFollowBasket = policySetting(sets, "operating_wages_follow_basket", 0, 0, 1) === 1;
  const payrollBufferDays = optionalWhole(sets, "operating_payroll_buffer_days", 0, 365) ?? 0;
  if (!matureOpening && !perHousehold && !annualMicros && initialCitizens === null) return null;
  const startDay = Number(sets["scenario.operating_start_day"] ?? 0);
  if (!Number.isSafeInteger(startDay) || startDay < 0) {
    throw new Error("The operating economy start day must be a nonnegative integer");
  }
  const reserveCurrency = sets["scenario.operating_reserve_currency"] ?? "BUCK";
  if (!["BUCK", "USDC"].includes(reserveCurrency)) throw new Error("Operating reserves must use BUCK or USDC");
  if (matureOpening && (!usdcFlows || startDay !== 0 || reserveCurrency !== "BUCK")) {
    throw new Error("scenario.operating_mature_opening requires funded USDC books, BUCK reserves, and operating start day zero");
  }
  const farmSetting = sets["scenario.operating_farm"] ?? false;
  if (![true, false, "true", "false"].includes(farmSetting)) throw new Error("Operating farm must be true or false");
  const farm = farmSetting === true || farmSetting === "true";
  const settings = { perHousehold, annualMicros, reserveCurrency, startDay, farm, wealthUsd, convertBp,
    portfolioBp, portfolioDays, conversionDays, arrivalDays, initialCitizens,
    tradeDiagnostics: diagnostics === true || diagnostics === "true", usdcFlows, conversionRoute, payrollBufferDays,
    matureOpening, improvementPct, basketSavingPct,
    wagesFirst: String(wagesFirst) === "true", saveProceeds: String(saveProceeds) === "true",
    firmCashDays, firmAssetsPct, firmCreditDays, firmRepayPct, firmRepayWearPct, shareSavingPct, shareYieldPct, assetBooks, wagePct, firmSpreadPct, customerSwitchPct, outsideTrade, wagesFollowBasket, sellersSpendPct, cushionFromSavings, usualPayDays, projects, homesPct };
  if (policy) settings.incomePolicy = policy;
  const setting = sets["scenario.operating_capital_usd"];
  if (wealthUsd !== null || setting === undefined || setting === "") return settings;
  const usd = Number(setting);
  if (!Number.isFinite(usd) || usd < 1 || usd > 100_000_000) {
    throw new Error("Opening operating capital must be between 1 and 100,000,000 USD");
  }
  return { ...settings, capital: BigInt(Math.round(usd * Number(USD))) };
}

// Businesses differ in capital share, reserve duration and settlement cadence.
// Recurring invoices and staggered paydays use a bounded number of transfers per day.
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
const CUSHION_WEEKS = 13n;            // time citizens take to fill their BUCK cushion from savings
const MAX_PAY_DAYS = BigInt(Math.max(...BUSINESSES.map((firm) => firm.payDays)));

// Approximate the aggregate reserve target before a roster has been built.
// The actual agent rounds daily wages and supplier invoices to micro-BUCK.
export function reservePerCitizen(income, adoptionPct, shortDays, midDays, businessDays) {
  const payroll = income * adoptionPct / 100 / 365;
  return payroll * (Number(SPENDING_BP) / Number(BP) * (shortDays + midDays) + 1.5 * businessDays);
}

export class OperatingEconomy {
  constructor(settings, householdCount) {
    this.initialCitizens = settings.initialCitizens ?? settings.perHousehold * householdCount;
    this.annualMicros = settings.annualMicros;
    this.startDay = settings.startDay;
    this.reserveCurrency = settings.reserveCurrency;
    this.wealth = settings.wealthUsd == null ? null : BigInt(settings.wealthUsd) * USD;
    this.convertBp = settings.convertBp ?? BP;
    this.endowments = new Map();
    this.portfolioBp = settings.portfolioBp ?? 0n;
    this.portfolioDays = settings.portfolioDays ?? 0;
    this.conversionDays = settings.conversionDays;
    this.arrivalDays = settings.arrivalDays;
    this.portfolioTargets = new Map();
    this.matureOpeningEnabled = settings.matureOpening ?? false;
    this.portfolioActive = false;
    this.portfolioFrozen = false;
    this.ordinaryTargets = new Map();
    this.usdcFlows = settings.usdcFlows ? new OperatingUsdcFlows(settings.improvementPct) : null;
    // Firms may spend protected opening cash on the coming pay period's BUCK.
    this.wagesFirst = settings.wagesFirst ?? false;
    this.saveProceeds = settings.saveProceeds ?? false;
    this.firmCashDays = settings.firmCashDays ?? 0;
    this.firmCashFloors = new Map();
    this.firmCredit = new FirmCredit({ assetsPct: settings.firmAssetsPct ?? 0, days: settings.firmCreditDays ?? 14,
      repayPct: settings.firmRepayPct ?? 0, wearPct: settings.firmRepayWearPct ?? 0, wearRate: FIRM_WEAR });
    this.firmShares = new FirmShares({ pct: settings.shareSavingPct ?? 0, yieldPct: settings.shareYieldPct ?? 5 });
    this.assetBooks = settings.assetBooks ? new AssetBooks(settings.assetBooks) : null;
    // Below 100% firms keep the rest as profit. At 100% they have none, as before.
    this.profits = (settings.wagePct ?? 100) < 100 ? new FirmProfits({ wagePct: settings.wagePct,
      spreadPct: settings.firmSpreadPct ?? 0, switchPct: settings.customerSwitchPct ?? 0, trade: settings.outsideTrade ?? false }) : null;
    this.market = settings.assetBooks ? new SavingsMarket({ homesPct: settings.homesPct ?? 0 }) : null;
    this.projects = settings.projects ? new BondProjects(settings.projects) : null;
    this.otherSales = new Map();
    this.sellers = new CommoditySellers(settings.sellersSpendPct ?? 0);
    // Dollar wages keep their buying power when this is on. BUCK wages always do.
    this.wagesFollowBasket = settings.wagesFollowBasket ?? false;
    this.fair = { num: 1n, den: 1n };
    this.held = PPM;
    this.firmsIssue = 1;
    // Adopters move this share of retained USDC wages into the basket.
    this.basketSavingPct = BigInt(settings.basketSavingPct ?? 0);
    this.basketSavings = 0n;
    this.usualPayDays = settings.usualPayDays ?? 0;       // 0: reserves follow the latest pay
    this.usualPay = null;
    this.cushionFromSavings = settings.cushionFromSavings ?? false;
    this.cushionSavings = 0n;             // dollars moved from savings to buy the BUCK cushion
    this.basketSavingBase = 0n;
    this.basketSavingDue = 0n;
    this.priorUsdc = this.usdcFlows?.frame();
    this.priorUsdcDay = null;
    this.payrollBufferDays = this.usdcFlows ? BigInt(settings.payrollBufferDays ?? 0) : 0n;
    this.payrollBuffers = new Map();
    this.householdSalesDay = null;
    this.householdSalesClosing = this.householdSalesPrior = BUSINESSES.map(() => 0n);
    this.incomePolicy = settings.incomePolicy;
    if (this.incomePolicy?.externalBudgetUsd) {
      this.customers = new OperatingCustomers(BigInt(this.incomePolicy.externalBudgetUsd) * USD,
        this.incomePolicy.externalDays);
    }
    this.adoptionBp = this.incomePolicy ? adoptionBp(this.incomePolicy, 0) : 0;
    this.arrived = 0;
    this.arrivalOffset = 0n;
    this.businesses = BUSINESSES.map((firm, index) => ({
      ...firm, farm: settings.farm && index === BUSINESSES.length - 1,
      reserveDays: this.incomePolicy?.businessDays ?? firm.reserveDays,
      wageDue: 0n, wageArrears: 0n, payroll: 0n, spending: 0n, supplierPaid: 0n, supplierReceived: 0n,
      supplierAccrual: 0n, supplierArrears: 0n,
    }));
    this.opening = this.wealth === null
      ? settings.capital ?? BigInt(this.initialCitizens) * DEFAULT_CITIZEN_CAPITAL
      : BigInt(this.initialCitizens) * this.wealth;
    this.earnedSpendingBudget = 0n;
    this.flows = {
      entrant_usdc: 0n, bought_usdc: 0n, sold_usdc: 0n, payroll_buck: 0n, spending_buck: 0n,
      payroll_accrual_buck: 0n,
      planned_spending_buck: 0n, spending_gap_buck: 0n, funded_cash_spent_buck: 0n, reserve_funded_spending_buck: 0n,
      supplier_buck: 0n, reserve_release_buck: 0n, reserve_refill_buck: 0n, savings_transfer_buck: 0n,
      basket_buck: 0n, basket_usdc: 0n,
    };
    if (this.incomePolicy) {
      this.flows.supplier_accrual_buck = 0n;
      this.flows.external_sales_usdc = 0n;
    }
    this.conversionRoute = settings.conversionRoute ?? "direct";
    if (settings.tradeDiagnostics || this.portfolioBp || this.conversionRoute !== "direct") {
      for (const [side, [unit, stages]] of Object.entries(ORDER_FIELDS)) {
        for (const stage of stages) this.flows[`${side}_${stage}_${unit}`] = 0n;
      }
    }
    if (settings.tradeDiagnostics || this.conversionRoute !== "direct") {
      Object.assign(this.flows, { buy_quoted_usdc: 0n, buy_quoted_buck: 0n, buy_received_buck: 0n,
        sell_quoted_buck: 0n, sell_quoted_usdc: 0n, sell_received_usdc: 0n });
    }
    if (this.conversionRoute !== "direct") {
      Object.assign(this.flows, { buy_partial_usdc: 0n, sell_partial_buck: 0n,
        buy_approval_stalled_usdc: 0n, sell_approval_stalled_buck: 0n });
      this.conversionTrades = [];
      this.conversionCommodity = new Map();
      for (const side of ["buy", "sell"]) {
        for (const stage of ROUTE_STAGES) this.flows[`route_${side}_${stage}_orders`] = 0n;
        this.flows[`route_${side}_approval_stalled_orders`] = 0n;
      }
    }
    this.priorFlows = { ...this.flows };
    this.receipts = [];
  }

  get citizens() { return this.initialCitizens + this.arrived; }
  get fundedCapital() { return this.opening + this.flows.entrant_usdc; }
  /** A citizen's yearly wages, in BUCKs of constant buying power. */
  get income() { return BigInt(this.incomePolicy.incomeUsd) * (this.assetBooks?.output ?? USD) * BigInt(this.profits?.wagePct ?? 100) / 100n; }
  /** Dollars a firm took from owners who build or pay local interest. */
  recordSale(address, amount) { this.otherSales.set(address, (this.otherSales.get(address) ?? 0n) + amount); }
  get annualPayroll() { return BigInt(this.citizens) * this.income * BigInt(this.adoptionBp) / BP; }
  /** What a firm's people make a year at the opening output, in both currencies. */
  openingYearlyWages(firm) {
    return BigInt(this.citizens) * BigInt(this.incomePolicy.incomeUsd) * USD * firm.capitalBp / BUSINESS_BP;
  }
  spendingFrom(otherPay) {
    const wages = this.businesses.reduce((sum, firm) => sum + this.dailyWage(firm), 0n);
    return (wages + otherPay) * SPENDING_BP / BP;
  }
  get dailySpending() { return this.spendingFrom(this.profits?.dailyBuck ?? 0n); }
  /** Daily spending on usual pay. Reserves follow it, not one busy week. */
  get usualSpending() { return this.usualPay == null ? this.dailySpending : this.spendingFrom(this.usualPay); }
  get shortTarget() { return BigInt(this.incomePolicy?.shortDays ?? 14) * this.usualSpending; }
  get midTarget() { return BigInt(this.incomePolicy?.midDays ?? 45) * this.usualSpending * this.held / PPM; }

  dailyWage(firm) {
    if (this.incomePolicy) return this.annualPayroll * firm.capitalBp / (BUSINESS_BP * 365n);
    return this.fundedCapital * firm.capitalBp / (BP * 365n);
  }

  dailySettlements() {
    const wages = this.businesses.map((firm) => this.dailyWage(firm));
    const invoice = wages.reduce((sum, wage) => sum + wage, 0n) / (2n * BigInt(wages.length));
    return wages.map((wage) => ({ wage, invoice: this.incomePolicy ? invoice : wage / 2n }));
  }

  businessTarget(firm, wage, invoice) {
    return (wage + invoice) * BigInt(firm.reserveDays) * this.held / PPM;
  }

  dailyUsdcPayroll() {
    const dollars = this.wagesFollowBasket ? this.income * this.fair.num / this.fair.den : this.income;
    return BigInt(this.citizens) * dollars * (BP - BigInt(this.adoptionBp)) / (BP * 365n);
  }

  markPayrollBuffers(dollars) {
    if (!this.payrollBufferDays && !this.firmCashDays) return;
    const { firms } = this.usdcFlows.frame();
    let remaining = dollars;
    for (const [i, firm] of this.businesses.entries()) {
      const dailyWage = i === this.businesses.length - 1 ? remaining : dollars * firm.capitalBp / BUSINESS_BP;
      remaining -= dailyWage;
      const arrears = BigInt(firms[i]?.payroll_arrears_usdc ?? 0);
      if (this.payrollBufferDays) this.payrollBuffers.set(firm.wallet.address, arrears + dailyWage * this.payrollBufferDays);
      if (this.firmCashDays) this.firmCashFloors.set(firm.wallet.address, arrears + dailyWage * BigInt(this.firmCashDays));
    }
  }

  async setup(world, artifacts) {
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
    this.savings = await account("savings", this.basketSavingPct > 0n);
    if (this.projects) this.projects.wallet = await account("projects");
    await this.fund(world, this.opening, "opening-capital");
    if (this.customers) await this.customers.setup(world, await account("external-customers", false));
    if (this.usdcFlows) {
      world.householdLivingVendors = new HouseholdLivingVendors(this.businesses.map((firm) => firm.wallet.address));
    }
    await this.setupRoutes(world, artifacts);
  }

  balanceOpeningFirmEndowments(firms) {
    // Reassign opening cash only within the firm sector. Entrant endowments
    // and the allocation of wages and sales still use their original shares.
    const reserveShare = this.convertBp - this.portfolioBp;
    if (reserveShare <= 0n) return;
    const cashShare = BP - this.portfolioBp;
    const cashFor = (amount, share) => (amount * BP + share - 1n) / share;
    this.markPayrollBuffers(this.dailyUsdcPayroll());
    const minimums = this.dailySettlements().map(({ wage, invoice }, i) => {
      const firm = this.businesses[i];
      const reserve = this.businessTarget(firm, wage, invoice);
      const payroll = this.payrollBuffers.get(firm.wallet.address) ?? 0n;
      return max(cashFor(reserve, reserveShare), cashFor(reserve + payroll, cashShare));
    });
    if (firms.reduce((surplus, cash, i) => surplus + cash - minimums[i], 0n) < 0n) return;
    for (const [i, minimum] of minimums.entries()) {
      for (const [j, floor] of minimums.entries()) {
        const transfer = min(max(0n, minimum - firms[i]), max(0n, firms[j] - floor));
        firms[j] -= transfer;
        firms[i] += transfer;
      }
    }
  }

  async matureOpeningPlan(world) {
    this.markPayrollBuffers(this.dailyUsdcPayroll());
    const firms = this.dailySettlements().map(({ wage, invoice }, i) => {
      const firm = this.businesses[i];
      return { name: firm.wallet.key.address, wallet: firm.wallet, reserve: this.businessTarget(firm, wage, invoice) };
    });
    const wallets = [...firms,
      { name: this.citizen.key.address, wallet: this.citizen, reserve: this.shortTarget },
      { name: this.midTerm.key.address, wallet: this.midTerm, reserve: this.midTarget }];
    return Promise.all(wallets.map(async ({ name, wallet, reserve }) => {
      const opening = this.endowments.get(wallet.address) ?? 0n;
      const cash = await this.balance(world, wallet, world.usdc);
      const protectedCash = this.protectedCash(wallet, cash);
      const convertible = cash - protectedCash;
      // At 1 USDC per BUCK the two currencies share the same micro-unit size.
      const portfolio = opening * this.portfolioBp / BP;
      return { name, wallet, opening, cash, reserve, portfolio, priorBuck: await this.balance(world, wallet),
        protectedCash, convertible, amount: min(reserve + portfolio, convertible) };
    }));
  }

  async setupMatureOpening(world) {
    if (!this.matureOpeningEnabled || this.matureOpening) return this.matureOpening;
    if (!this.citizen || (this.opening && !this.endowments.size)) {
      throw new Error("Fund the operating wallets before settling the mature opening");
    }
    const plan = await this.matureOpeningPlan(world);
    const orders = plan.filter(({ amount }) => amount > 0n)
      .map(({ wallet, amount }) => ({ wallet, buck: amount, usdc: amount }));
    const settlement = await settleOperatingOpening(world, orders, {
      reference: { num: 1n, den: 1n, basis: "Opening reference of 1 USDC per BUCK" },
    });
    const amounts = await Promise.all(plan.map(async (row) => {
      const { wallet, amount } = row;
      const paid = row.cash - await this.balance(world, wallet, world.usdc);
      const received = await this.balance(world, wallet) - row.priorBuck;
      if (paid < 0n || paid > amount || received !== paid) {
        throw new Error("Mature operating opening wallet settlement mismatch");
      }
      const reserveGap = max(0n, row.reserve - received);
      const portfolioGap = max(0n, row.portfolio - max(0n, received - row.reserve));
      return { opening_usdc: row.opening, protected_usdc: row.protectedCash,
        payroll_floor_usdc: this.payrollBuffers.get(wallet.address) ?? 0n, convertible_usdc: row.convertible,
        reserve_target_buck: row.reserve, portfolio_target_buck: row.portfolio, paid_usdc: paid, received_buck: received,
        reserve_shortfall_buck: reserveGap, portfolio_shortfall_buck: portfolioGap };
    }));
    this.portfolioOpeningEndowments = new Map(this.endowments);
    this.portfolioActive = this.portfolioBp > 0n;
    plan.forEach(({ wallet, reserve, portfolio }) => {
      this.ordinaryTargets.set(wallet.address, reserve);
      this.portfolioTargets.set(wallet.address, portfolio);
    });
    const totals = Object.fromEntries(Object.keys(amounts[0]).map((key) =>
      [key, String(amounts.reduce((sum, row) => sum + row[key], 0n))]));
    const wallets = plan.map(({ name, wallet }, i) => ({
      name, address: wallet.address,
      ...Object.fromEntries(Object.entries(amounts[i]).map(([key, amount]) => [key, String(amount)])),
    }));
    this.matureOpening = { ...totals, wallets, settlement };
    return this.matureOpening;
  }

  async fund(world, capital, reason) {
    const tag = `operating:${reason}`;
    let firms, citizens, mid;
    if (this.wealth === null) {
      firms = this.businesses.map((firm) => capital * firm.capitalBp / BP);
      citizens = capital - firms.reduce((sum, amount) => sum + amount, 0n);
      mid = citizens * MID_TERM_SHARE_BP / BP;
    } else {
      mid = capital / 5n;
      citizens = 2n * mid;
      const business = capital - citizens;
      firms = this.businesses.map((firm) => business * firm.capitalBp / BUSINESS_BP);
      firms[firms.length - 1] += business - firms.reduce((sum, amount) => sum + amount, 0n);
    }
    if (this.matureOpeningEnabled && reason === "opening-capital") this.balanceOpeningFirmEndowments(firms);
    const amounts = [...firms, mid, citizens - mid];
    const wallets = [...this.businesses.map((firm) => firm.wallet), this.midTerm, this.citizen];
    for (const [i, wallet] of wallets.entries()) {
      const amount = amounts[i];
      if (amount > 0n) {
        await world.fiatIn(wallet.key, amount, { tag });
        this.endowments.set(wallet.address, (this.endowments.get(wallet.address) ?? 0n) + amount);
      }
    }
  }

  protectedCash(wallet, cash) {
    const endowment = this.endowments.get(wallet.address) ?? 0n;
    const earned = this.usdcFlows && wallet === this.citizen ? this.usdcFlows.reservedCash : 0n;
    const protectedOpening = endowment - endowment * this.convertBp / BP + earned;
    return min(cash, max(protectedOpening, this.payrollBuffers.get(wallet.address) ?? 0n));
  }

  /** Change the arrival rate from this day on. Citizens already here stay. */
  setArrivals(annual, elapsed) {
    const day = this.arrivalDays == null ? elapsed : Math.min(elapsed, this.arrivalDays);
    const micros = BigInt(Math.round(annual * Number(USD)));
    this.arrivalOffset += BigInt(day) * (this.annualMicros - micros);
    this.annualMicros = micros;
  }

  async admit(world, day) {
    // Integer microcitizens per year keep fractional schedules reproducible.
    // The first elapsed calendar day is day 1, after opening closes.
    const elapsed = this.arrivalDays == null ? day : Math.min(day, this.arrivalDays);
    const due = (BigInt(elapsed) * this.annualMicros + this.arrivalOffset) * 4n / (USD * YEAR_QUARTER_DAYS);
    if (due <= BigInt(this.arrived)) return;
    const capital = this.wealth === null
      ? (this.initialCitizens ? this.opening * due / BigInt(this.initialCitizens) : DEFAULT_CITIZEN_CAPITAL * due)
      : this.wealth * due;
    await this.fund(world, capital - this.flows.entrant_usdc, "entrant-capital");
    this.arrived = Number(due);
    this.flows.entrant_usdc = capital;
  }

  balance(world, wallet, token = world.buck) {
    return world.session.call(token, token === world.buck ? "netBalanceOf" : "balanceOf", [wallet.address]);
  }

  async markPortfolio(world, elapsed) {
    if (!this.portfolioBp || this.portfolioFrozen) return;
    const wallets = [...this.businesses.map((firm) => firm.wallet), this.citizen, this.midTerm];
    this.portfolioActive = this.conversionDays == null || elapsed < this.conversionDays;
    if (!this.portfolioActive) {
      // Carry only BUCK already held above the ordinary reserve through the cutoff.
      for (const wallet of wallets) {
        const address = wallet.address;
        const desired = this.portfolioTargets.get(address) ?? 0n;
        if (desired) {
          const excess = max(0n, await this.balance(world, wallet) - (this.ordinaryTargets.get(address) ?? 0n));
          this.portfolioTargets.set(address, min(desired, excess));
        }
      }
      this.portfolioFrozen = true;
      return;
    }
    const duration = this.portfolioDays || 1;
    const progress = this.portfolioDays ? Math.min(Math.max(0, elapsed), duration) : 1;
    if (this.matureOpening && !elapsed) return;
    if (!progress || !this.endowments.size) return;
    const { session, netMarket, buck, usdc } = world;
    const quote = await observeNetMarket(session, buck, usdc, netMarket.pool, netMarket.fee);
    const { num, den } = await fairUsdc(world,
      (contract, method, args) => session.call(contract, method, args, { blockNumber: quote.block_number }), quote);
    if (num <= 0n) throw new Error("Operating portfolio requires a positive reference parity price");
    for (const [address, endowment] of this.endowments) {
      // Only wealth arriving after the opening follows the acquisition ramp.
      const opening = this.portfolioOpeningEndowments?.get(address) ?? 0n;
      const capital = opening * BigInt(duration) + (endowment - opening) * BigInt(progress);
      this.portfolioTargets.set(address, capital * this.portfolioBp * den /
        (BP * BigInt(duration) * num));
    }
  }

  orderFlow(field, amount) {
    if (field in this.flows) this.flows[field] += amount;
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

  async setupRoutes(world, artifacts) {
    if (this.conversionRoute !== "direct") {
      const wallets = [...this.businesses.map((firm) => firm.wallet), this.citizen, this.midTerm];
      this.conversionRoutes = await setupConversionRoutes(world, wallets, artifacts);
    }
  }

  async routedConversion(wallet, route, trade, unit, outputUnit) {
    const { side, amount, symbol } = route;
    const result = await this.conversionRoutes.execute(wallet, route);
    this.orderFlow(`route_${side}_${result.status}_orders`, 1n);
    if (result.approvalStalled === "second") this.orderFlow(`route_${side}_approval_stalled_orders`, 1n);
    if (result.status === "approval_stalled") {
      this.orderFlow(`${side}_approval_stalled_${unit}`, amount);
    } else if (result.status === "refused") {
      this.orderFlow(`${side}_refused_${unit}`, amount);
    } else {
      // Allocate the input cost by commodity actually used for final output.
      const filled = result.nominalPaid * (result.intermediate - result.residual) / result.intermediate;
      this.orderFlow(`${side}_filled_${unit}`, filled);
      this.orderFlow(`${side}_partial_${unit}`, result.nominalPaid - filled);
      this.orderFlow(`${side}_unfilled_${unit}`, amount - result.nominalPaid);
      this.orderFlow(`${side}_received_${outputUnit}`, result.received);
      if (side === "buy") this.flows.bought_usdc += filled;
      else this.flows.sold_usdc += result.received;
      if (result.residual) {
        this.conversionCommodity.set(symbol, (this.conversionCommodity.get(symbol) ?? 0n) + result.residual);
      }
    }
    Object.assign(trade, { status: result.status, paid: String(result.paid), received: String(result.received),
      intermediate: String(result.intermediate), residual: String(result.residual), hashes: result.hashes });
    if (result.refusal) trade.refusal = result.refusal;
    if (result.approvalStalled) trade.approval_stalled = result.approvalStalled;
  }

  async reserve(world, wallet, target, { portfolio = false, due = 0n } = {}) {
    let buyTarget = target, sellTarget = target;
    if (portfolio && this.portfolioBp) {
      this.ordinaryTargets.set(wallet.address, target);
      const desired = this.portfolioTargets.get(wallet.address) ?? 0n;
      sellTarget += desired;
      if (this.portfolioActive) buyTarget += desired;
    }
    const market = world.netMarket;
    const [buck, cash] = await Promise.all([this.balance(world, wallet), this.balance(world, wallet, world.usdc)]);
    if (buck >= buyTarget && buck <= sellTarget * 5n / 4n + 1n) return;
    const quote = await observeNetMarket(world.session, world.buck, world.usdc, market.pool, market.fee);
    let side, intended, funded, cap;
    if (buck < buyTarget) {
      side = "buy";
      intended = (buyTarget - buck) * quote.price_num / quote.price_den;
      funded = min(intended, cash - this.protectedCash(wallet, cash));
      if (due > buck) {
        // Bills due outrank the opening conversion floor, never USDC wages.
        const free = max(0n, cash - (this.payrollBuffers.get(wallet.address) ?? 0n));
        funded = max(funded, min(intended, min(free, (due - buck) * quote.price_num / quote.price_den)));
      }
      // Firms fill their BUCK reserve from cash beyond the USDC wages they keep.
      const floor = this.firmCashFloors.get(wallet.address);
      if (floor !== undefined) funded = max(funded, min(intended, max(0n, cash - floor)));
      this.orderFlow("buy_cash_limited_usdc", intended - funded);
      // A cushion bought from savings may use the depth property owners do.
      cap = quote.reserve_usdc / (this.cushionFromSavings && wallet === this.midTerm ? 200n : 400n);
    } else {
      side = "sell";
      intended = (buck - sellTarget) * 9999n / BP;
      funded = intended;
      cap = quote.reserve_buck / 400n;
    }
    const [unit, outputUnit] = side === "buy" ? ["usdc", "buck"] : ["buck", "usdc"];
    let amount = min(funded, cap);
    const directExpected = (side === "buy" ? netPurchaseExpected : netSaleExpected)(quote, amount);
    let expected = directExpected, route, trade;
    if (this.conversionRoutes && amount > 0n) {
      const candidates = await this.conversionRoutes.quote(side, amount, quote);
      route = bestConversionRoute(candidates, this.conversionRoute === "best" ? directExpected : 0n);
      trade = { side, wallet: wallet.key.address, block: String(quote.block_number), intended: String(intended),
        direct_input: String(amount), direct_expected: String(directExpected),
        candidates: candidates.map((candidate) => ({ symbol: candidate.symbol, input: String(candidate.amount),
          expected: String(candidate.expected), direct_expected: String(candidate.directExpected) })),
        route: route?.symbol ?? (this.conversionRoute === "best" ? "direct" : null) };
      this.conversionTrades.push(trade);
      if (route) {
        amount = route.amount;
        expected = route.expected;
        trade.minimum_intermediate = String(route.minimumIntermediate);
      } else if (this.conversionRoute === "routed") {
        this.orderFlow(`route_${side}_unquoted_orders`, 1n);
        expected = 0n;
      }
    }
    const minimum = route?.minimum ?? expected * 99n / 100n;
    this.orderFlow(`${side}_depth_limited_${unit}`, funded - amount);
    this.orderFlow(`${side}_intended_${unit}`, intended);
    if (!minimum) {
      this.orderFlow(`${side}_unquoted_${unit}`, amount);
      if (trade) trade.status = "unquoted";
      return;
    }
    this.orderFlow(`${side}_quoted_${unit}`, amount);
    this.orderFlow(`${side}_quoted_${outputUnit}`, expected);
    if (trade) trade.minimum = String(minimum);
    if (route) return this.routedConversion(wallet, route, trade, unit, outputUnit);
    let filled, result;
    try {
      if (side === "buy") {
        result = await buyBuck(world, market, wallet, amount, { minOut: minimum });
        filled = result.paid;
        this.flows.bought_usdc += filled;
      } else {
        result = await sellBuck(world, market, wallet, amount, { minOut: minimum });
        filled = result.nominalPaid;
        this.flows.sold_usdc += result.received;
        if (this.saveProceeds && wallet.address === this.citizen.address) this.usdcFlows.creditProceeds(result.received);
      }
    } catch (error) {
      // A confirmed market refusal moves no funds. An unknown result requires reconciliation.
      if (!(error instanceof TransactionReverted)) throw error;
      this.orderFlow(`${side}_refused_${unit}`, amount);
      if (trade) Object.assign(trade, { status: "refused", hashes: [error.transactionHash] });
      return;
    }
    if (trade) Object.assign(trade, { status: filled === amount ? "filled" : "partial", paid: String(filled),
      received: String(result.received), hashes: [result.transactionHash] });
    this.orderFlow(`${side}_filled_${unit}`, filled);
    this.orderFlow(`${side}_unfilled_${unit}`, amount - filled);
    this.orderFlow(`${side}_received_${outputUnit}`, result.received);
  }

  /** People fill their reserves, and firms issue, at any price again. */
  stopWaiting() {
    this.held = PPM;
    this.firmsIssue = 1;
    this.seenBvib = undefined;
  }

  async act(world, day, tick) {
    if (tick) return;
    if (this.matureOpeningEnabled && !this.matureOpening) throw new Error("Settle the mature opening before operating activity");
    this.priorFlows = { ...this.flows };
    if (this.conversionRoutes) this.conversionTrades = [];
    const elapsed = day - this.startDay;
    if (this.incomePolicy) {
      const planned = adoptionBp(this.incomePolicy, elapsed), { trustPct, adoptionDays } = this.incomePolicy;
      if (!trustPct || elapsed <= adoptionDays) this.adoptionBp = planned;
      else if (elapsed % 7 === 0 && day !== this.trustedDay) {
        this.trustedDay = day;
        this.trusted = trustedBp(this.trusted ?? this.adoptionBp, Number(await world.bvib()) / 1e18, trustPct);
        this.adoptionBp = Math.round(this.trusted);
      }
    }
    if (this.incomePolicy?.expecting && day !== this.pricedDay) {
      this.pricedDay = day;
      const bvib = Number(await world.bvib()) / 1e18;
      this.seenBvib = (this.seenBvib ?? bvib) * .8 + bvib * .2;       // about a week's prices
      this.held = heldPpm(this.seenBvib, this.incomePolicy.expecting);
      this.firmsIssue = firmsIssuing(this.seenBvib);
    }
    await this.admit(world, elapsed);
    if (this.customers) {
      await this.customers.act(world, this.businesses.map((f) => f.wallet),
        this.businesses.map((f) => f.capitalBp), elapsed);
      this.flows.external_sales_usdc = this.customers.paid;
    }
    if (!this.fundedCapital && (!this.incomePolicy || !this.citizens)) return;
    if (this.incomePolicy) await this.sellers.step(world, this.businesses, this.flows.basket_usdc);
    let earned = 0n;            // dividends and pay for making assets, spent like wages
    if ((this.assetBooks || this.wagesFollowBasket || this.projects) && day !== this.markedDay) {
      // Prices and output change once a day, before wages fall due.
      this.markedDay = day;
      const { session, netMarket, buck, usdc } = world;
      const quote = await observeNetMarket(session, buck, usdc, netMarket.pool, netMarket.fee);
      this.fair = await fairUsdc(world, (contract, method, args) => session.call(contract, method, args, { blockNumber: quote.block_number }), quote);
      this.assetBooks?.mark(this);
      await this.assetBooks?.step(world, this, elapsed, this.fair);
      if (this.projects) {
        await this.projects.step(world, this, elapsed, this.fair);
        earned += elapsed % 7 ? 0n : this.projects.wagesPaid;
      }
      if (this.market && elapsed > 0 && elapsed % 7 === 0) await this.market.close(world, this);
      if (this.profits) {
        const paid = await this.profits.step(world, this, elapsed, this.fair);
        earned += paid + (elapsed % 7 ? 0n : this.assetBooks.wagesPaid ?? 0n);
        if (this.usualPayDays) {
          this.usualPay ??= this.profits.dailyBuck;
          this.usualPay += (this.profits.dailyBuck - this.usualPay) / BigInt(this.usualPayDays);
        }
      }
    }
    if (this.usdcFlows) {
      if (day !== this.priorUsdcDay) {
        this.priorUsdc = this.usdcFlows.frame();
        this.priorUsdcDay = day;
      }
      const dollars = this.dailyUsdcPayroll();
      await this.usdcFlows.act(world, this.businesses.map((firm) => firm.wallet), this.citizen,
        this.businesses.map((firm) => firm.capitalBp), dollars, elapsed);
      this.markPayrollBuffers(dollars);
    }
    await this.markPortfolio(world, elapsed);
    const settlements = this.dailySettlements();
    let wages = 0n;
    for (const [i, firm] of this.businesses.entries()) {
      const { wage, invoice } = settlements[i];
      const priorSupplierArrears = firm.supplierArrears;
      firm.wageDue += wage;
      this.flows.payroll_accrual_buck += wage;
      if (this.incomePolicy) {
        firm.supplierAccrual += invoice;
        firm.supplierArrears += invoice;
        this.flows.supplier_accrual_buck += invoice;
      }
      if (this.reserveCurrency === "BUCK") {
        const target = this.businessTarget(firm, wage, invoice) + firm.wageArrears + priorSupplierArrears;
        // Falling adoption shrinks buffers while accrued obligations still come due.
        const required = this.incomePolicy ? max(target, firm.wageDue + firm.supplierArrears) : target;
        const due = this.wagesFirst ? firm.wageDue + firm.supplierArrears + (wage + invoice) * BigInt(firm.payDays) : 0n;
        await this.reserve(world, firm.wallet, required, { portfolio: true, due });
        if (this.incomePolicy) {
          await this.firmCredit.step(world, firm, { bills: firm.wageDue + firm.supplierArrears, daily: wage + invoice,
            target: required, wages: wage * 365n,
            fullWages: this.openingYearlyWages(firm), insured: this.assetBooks?.insured(firm) });
        }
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
      const due = this.incomePolicy ? firm.supplierArrears : invoice;
      const delivered = await this.transfer(world, firm.wallet, vendor.wallet, due, "supplier");
      if (this.incomePolicy) firm.supplierArrears -= delivered;
      // Count the same delivered value for both parties.
      firm.supplierPaid += delivered;
      vendor.supplierReceived += delivered;
      this.flows.supplier_buck += delivered;
    }
    if (this.reserveCurrency === "BUCK" && (!elapsed || (!this.flows.planned_spending_buck && this.dailySpending > 0n))) {
      await this.reserve(world, this.citizen, this.shortTarget, { portfolio: true });
      await this.reserve(world, this.midTerm, this.midTarget, { portfolio: true });
    }
    if (this.cushionFromSavings && elapsed > 0 && elapsed % 7 === 0) await this.fillCushion(world);
    await this.citizenBudget(world, wages + earned);
    if (this.incomePolicy && this.reserveCurrency === "BUCK") await this.firmShares.step(world, this, elapsed);
    if (this.reserveCurrency === "BUCK") {
      await this.reserve(world, this.citizen, this.shortTarget, { portfolio: true });
      await this.reserve(world, this.midTerm, this.midTarget, { portfolio: true });
    } else {
      for (const wallet of [...this.businesses.map((firm) => firm.wallet), this.citizen, this.midTerm]) {
        await this.reserve(world, wallet, 0n, { portfolio: true });
      }
    }
    if (this.basketSavingPct) await this.saveIntoBasket(world, elapsed);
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
    // The funded working-cash allowance is consumed once across pay cycles.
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

  /** Weekly: set aside saved dollars for the BUCKs citizens want to keep and do
   *  not have. The gap closes over about a quarter, as the market allows. */
  async fillCushion(world, observe = () => observeNetMarket(world.session, world.buck, world.usdc, world.netMarket.pool, world.netMarket.fee)) {
    const gap = max(0n, this.midTarget - await this.balance(world, this.midTerm));
    if (!gap) return;
    const quote = await observe();
    const cash = await this.balance(world, this.midTerm, world.usdc);
    const waiting = cash - this.protectedCash(this.midTerm, cash);
    const wanted = max(0n, gap * quote.price_num / quote.price_den / CUSHION_WEEKS - waiting);
    this.cushionSavings += await this.usdcFlows.release(world, this.citizen, this.midTerm, wanted);
  }

  retainedWages() {
    const usdc = this.usdcFlows.frame(), payroll = BigInt(usdc.payroll_usdc) + BigInt(usdc.dividends_usdc ?? 0);
    return payroll - payroll * SPENDING_BP / BP;
  }

  /** Basket saving that starts late applies only to wages saved from now on. */
  markBasketSaving() { this.basketSavingBase = this.retainedWages(); }

  /** Weekly transfer of retained USDC wages, daily depth-limited BUCK purchases,
   *  then the ordinary fortnightly deposit. */
  async saveIntoBasket(world, elapsed) {
    const retained = this.retainedWages();
    this.basketSavingDue += (retained - this.basketSavingBase) * this.basketSavingPct * BigInt(this.adoptionBp) / (100n * BP);
    this.basketSavingBase = retained;
    if (elapsed % 7 === 0 && this.basketSavingDue > 0n) {
      const moved = await this.usdcFlows.release(world, this.citizen, this.savings, this.basketSavingDue);
      this.basketSavingDue -= moved;
      this.basketSavings += moved;
    }
    const cash = await this.balance(world, this.savings, world.usdc);
    if (cash < 100n * USD) return;
    const market = world.netMarket;
    const quote = await observeNetMarket(world.session, world.buck, world.usdc, market.pool, market.fee);
    const amount = min(cash, quote.reserve_usdc / 400n);
    try {
      const { paid } = await buyBuck(world, market, this.savings, amount,
        { minOut: netPurchaseExpected(quote, amount) * 99n / 100n });
      this.flows.bought_usdc += paid;
    } catch (error) {
      if (!(error instanceof TransactionReverted)) throw error;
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
    const wallets = [this.citizen, this.midTerm, this.savings, ...this.businesses.map((firm) => firm.wallet)];
    const balances = await Promise.all(wallets.map(async (wallet) =>
      ({ buck: await this.balance(world, wallet), usdc: await this.balance(world, wallet, world.usdc) })));
    const [citizen, mid, pending, ...firms] = balances;
    const daily = Object.fromEntries(Object.entries(this.flows).map(([key, value]) =>
      [key, String(value - this.priorFlows[key])]));
    const dailySupplierAccrual = this.incomePolicy ? BigInt(daily.supplier_accrual_buck) / BigInt(firms.length) : 0n;
    const cohorts = this.businesses.map((firm, i) => ({
      label: firm.farm ? "Example farm" : firm.label,
      businesses: firm.farm ? 1 : Math.ceil(this.citizens * Number(firm.capitalBp) / Number(BP) / firm.peoplePerFirm),
      reserve_days: firm.reserveDays, buck: String(firms[i].buck), usdc: String(firms[i].usdc),
      payroll_buck: String(firm.payroll), payroll_arrears_buck: String(firm.wageArrears),
      spending_buck: String(firm.spending), supplier_paid_buck: String(firm.supplierPaid),
      supplier_received_buck: String(firm.supplierReceived),
      ...(this.incomePolicy ? {
        external_sales_usdc: String(this.customers?.receipts[i] ?? 0n),
        supplier_accrual_buck: String(firm.supplierAccrual),
        supplier_arrears_buck: String(firm.supplierArrears),
        daily_flows: { supplier_accrual_buck: String(dailySupplierAccrual) },
      } : {}),
    }));
    const businessBuck = firms.reduce((sum, firm) => sum + firm.buck, 0n);
    const spending = this.dailySpending;
    const midReserve = this.reserveCurrency === "USDC" ? await this.operatingBalance(world, this.midTerm) : mid.buck;
    daily.opening_usdc = String(day === this.startDay && !this.matureOpening ? this.opening : 0n);
    let policy = {};
    if (this.incomePolicy) {
      const businessTarget = this.dailySettlements().reduce((sum, { wage, invoice }, i) =>
        sum + this.businessTarget(this.businesses[i], wage, invoice), 0n);
      policy = {
        external_budget_usdc: String(this.customers?.budgetUsdc ?? 0n),
        external_remaining_usdc: String(this.customers?.remaining ?? 0n),
        operating_income_usd: this.incomePolicy.incomeUsd,
        adoption_bp: this.adoptionBp,
        annual_payroll_buck: String(this.annualPayroll),
        business_target_buck: String(businessTarget),
        liquid_target_buck: String(this.shortTarget + this.midTarget + businessTarget),
        supplier_arrears_buck: String(this.businesses.reduce((sum, firm) => sum + firm.supplierArrears, 0n)),
      };
    }
    const banked = balances.reduce((sum, wallet) => sum + wallet.usdc, 0n);
    if (this.usdcFlows) {
      const { firms: settlements, ...usdc } = this.usdcFlows.frame();
      settlements.forEach((settled, i) => Object.assign(cohorts[i], settled));
      Object.assign(policy, usdc);
      for (const key of USDC_CUMULATIVE) daily[key] = String(BigInt(usdc[key]) - BigInt(this.priorUsdc[key]));
      if (usdc.improvements_usdc !== undefined) {
        daily.improvements_usdc = String(BigInt(usdc.improvements_usdc) - BigInt(this.priorUsdc.improvements_usdc));
      }
      for (const key of USDC_MISSES) daily[key] = usdc[key] - this.priorUsdc[key];
      if (day !== this.householdSalesDay) {
        this.householdSalesDay = day;
        this.householdSalesPrior = this.householdSalesClosing;
      }
      this.householdSalesClosing = this.businesses.map((firm) =>
        world.householdLivingVendors.received(firm.wallet.address));
      this.householdSalesClosing.forEach((amount, i) => {
        cohorts[i].household_sales_usdc = String(amount);
        cohorts[i].daily_flows ??= {};
        cohorts[i].daily_flows.household_sales_usdc = String(amount - this.householdSalesPrior[i]);
      });
      policy.household_sales_usdc = String(this.householdSalesClosing.reduce((sum, amount) => sum + amount, 0n));
      daily.household_sales_usdc = String(this.householdSalesClosing.reduce((sum, amount, i) =>
        sum + amount - this.householdSalesPrior[i], 0n));
    }
    if (this.portfolioBp) {
      policy.portfolio_target_buck = String([...this.portfolioTargets.values()].reduce((sum, amount) => sum + amount, 0n));
    }
    if (this.firmCredit.lines.size) Object.assign(policy, this.firmCredit.frame());
    if (this.market) Object.assign(policy, this.market.frame());
    if (this.projects) Object.assign(policy, await this.projects.frame(world, this));
    if (this.firmShares.capital.size) Object.assign(policy, this.firmShares.frame());
    if (this.sellers.earned) Object.assign(policy, this.sellers.frame());
    if (this.profits?.rows) Object.assign(policy, this.profits.frame());
    if (this.assetBooks?.rows) Object.assign(policy, this.assetBooks.frame());
    if (this.payrollBufferDays) {
      const desired = this.businesses.map((firm) => this.payrollBuffers.get(firm.wallet.address) ?? 0n);
      policy.payroll_buffer_usdc = String(desired.reduce((sum, amount) => sum + amount, 0n));
      policy.payroll_buffer_gap_usdc = String(desired.reduce((sum, amount, i) => sum + max(0n, amount - firms[i].usdc), 0n));
    }
    if (this.wealth !== null || this.convertBp < BP || this.usdcFlows) {
      const protectedCash = wallets.reduce((sum, wallet, i) => sum + this.protectedCash(wallet, balances[i].usdc), 0n);
      Object.assign(policy, {
        protected_usdc: String(protectedCash),
        convertible_usdc: String(banked - protectedCash),
        citizen_checking_usdc: String(citizen.usdc + pending.usdc),
        citizen_emergency_usdc: String(mid.usdc),
        business_usdc: String(firms.reduce((sum, firm) => sum + firm.usdc, 0n)),
      });
    }
    return {
      ...policy,
      ...(this.matureOpening ? { mature_opening: this.matureOpening } : {}),
      ...(this.conversionRoutes ? {
        conversion_route: this.conversionRoute,
        conversion_trades: this.conversionTrades,
        conversion_commodity_balances: Object.fromEntries([...this.conversionCommodity].map(([symbol, amount]) =>
          [symbol, String(amount)])),
      } : {}),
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
      banked_usdc: String(banked),
      ...(this.basketSavingPct ? { basket_saving_usdc: String(this.basketSavings) } : {}),
      ...(this.cushionFromSavings ? { cushion_saving_usdc: String(this.cushionSavings) } : {}),
      basket_receipts: this.receipts.length,
      business_cohorts: cohorts,
      daily_flows: daily,
      ...Object.fromEntries(Object.entries(this.flows).map(([key, value]) => [key, String(value)])),
    };
  }
}
