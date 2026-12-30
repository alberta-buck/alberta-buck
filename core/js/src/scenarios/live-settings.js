// Settings that can change while the Savings world runs. Each entry says what
// it is and how to read and apply it. A change lands between two days and
// alters what agents want from then on. It never moves a balance itself.
// `minor` settings are folded away on the page.
import { thresholds } from "../agents/owner-cohorts.js";

export const ADOPTION_RAMP_DAYS = 60;

const economy = (key, label, hint, range, read, write, extra) => ({ key: `scenario.${key}`, label, hint, ...range,
  target: (world) => world.operatingEconomy, read, write, ...extra });
const owner = (field, label, hint, range, extra) => ({ key: `scenario.owner_${field}`, label, hint, ...range,
  target: (world) => world.owners, read: (o) => o.settings[field],
  write: (o, value) => { o.settings = { ...o.settings, [field]: value }; }, ...extra });

const book = (field, prop, label, hint, range, extra) => ({ key: `scenario.operating_${field}`, label, hint, ...range,
  target: (world) => world.operatingEconomy?.assetBooks ?? null, read: (b) => b[prop], write: (b, value) => { b[prop] = value; }, ...extra });

export const LIVE_SETTINGS = [
  economy("operating_adoption_end_pct", "Wages and bills paid in BUCKs",
    `Moves over ${ADOPTION_RAMP_DAYS} days. Firms and citizens need larger BUCK reserves as it rises.`,
    { group: "demand", unit: "%", min: 0, max: 60, step: 1 },
    (e) => e.incomePolicy.endBp / 100,
    (e, value, elapsed) => {
      e.incomePolicy = { ...e.incomePolicy, startBp: e.adoptionBp, endBp: value * 100,
        adoptionDays: ADOPTION_RAMP_DAYS, rampFrom: elapsed };
    }, { target: (world) => world.operatingEconomy?.incomePolicy ? world.operatingEconomy : null }),
  economy("operating_business_days", "Firms' BUCK reserve",
    "Days of BUCK wages and supplier bills each firm keeps on hand.",
    { group: "demand", unit: "days", min: 1, max: 120, step: 1 },
    (e) => e.incomePolicy.businessDays,
    (e, value) => {
      e.incomePolicy = { ...e.incomePolicy, businessDays: value };
      for (const firm of e.businesses) firm.reserveDays = value;
    }, { target: (world) => world.operatingEconomy?.incomePolicy ? world.operatingEconomy : null }),
  economy("operating_mid_days", "Citizens' cash cushion",
    "Days of spending citizens keep in BUCKs beyond the money they are about to spend.",
    { group: "demand", unit: "days", min: 0, max: 180, step: 1 },
    (e) => e.incomePolicy.midDays,
    (e, value) => { e.incomePolicy = { ...e.incomePolicy, midDays: value }; },
    { target: (world) => world.operatingEconomy?.incomePolicy ? world.operatingEconomy : null }),
  economy("operating_expecting", "Trust that a BUCK is worth one basket",
    "How much people and firms cut their BUCK reserves for each 1% the BUCK is dear, and add when it is cheap. Firms also issue less while it is cheap, and nothing at 3%. At zero, price changes neither.",
    { group: "demand", unit: "%", min: 0, max: 30, step: 1 },
    (e) => e.incomePolicy.expecting,
    (e, value) => {
      e.incomePolicy = { ...e.incomePolicy, expecting: value };
      if (!value) e.stopWaiting();
    }, { target: (world) => world.operatingEconomy?.incomePolicy ? world.operatingEconomy : null }),
  economy("operating_portfolio_pct", "Wealth held in BUCKs",
    "Share of their starting money that firms and citizens want to hold as BUCK savings.",
    { group: "demand", unit: "%", min: 0, max: 50, step: 1 },
    (e) => Number(e.portfolioBp) / 100,
    (e, value) => {
      e.portfolioBp = BigInt(value * 100);
      if (!value) for (const address of e.portfolioTargets.keys()) e.portfolioTargets.set(address, 0n);
    }),
  economy("operating_convert_pct", "Citizens' cash that may become BUCKs",
    "Limits how much of their opening USDC citizens can spend on BUCKs.",
    { group: "demand", minor: true, unit: "%", min: 0, max: 100, step: 5 },
    (e) => Number(e.convertBp) / 100, (e, value) => { e.convertBp = BigInt(value * 100); }),
  economy("operating_basket_saving_pct", "Saved wages put in the basket",
    "BUCK users' share of saved USDC wages that buys BUCKs and joins the BuckBasket.",
    { group: "demand", unit: "%", min: 0, max: 100, step: 5 },
    (e) => Number(e.basketSavingPct),
    (e, value) => {
      if (!e.basketSavingPct) e.markBasketSaving();
      e.basketSavingPct = BigInt(value);
    }, { target: (world) => world.operatingEconomy?.usdcFlows ? world.operatingEconomy : null }),
  economy("operating_share_saving_pct", "Spare BUCKs put into firms' shares",
    "Citizens' BUCKs above their own targets, invested each week. Firms retire their own BUCKs with it first.",
    { group: "demand", unit: "%", min: 0, max: 100, step: 5 },
    (e) => e.firmShares.pct, (e, value) => { e.firmShares.pct = value; },
    { target: (world) => world.operatingEconomy?.incomePolicy ? world.operatingEconomy : null }),
  economy("operating_share_yield_pct", "What firms' shares pay",
    "Yearly, in BUCKs, on the capital citizens put in. Firms pay it once a week of bills is covered.",
    { group: "demand", minor: true, unit: "%", min: 0, max: 20, step: 1 },
    (e) => e.firmShares.yieldPct, (e, value) => { e.firmShares.yieldPct = value; },
    { target: (world) => world.operatingEconomy?.incomePolicy ? world.operatingEconomy : null }),
  economy("operating_firm_cash_days", "Firms' USDC wage reserve",
    "Firms keep this many days of USDC wages and can fill BUCK reserves from the rest. Zero freezes most of their opening cash.",
    { group: "demand", minor: true, unit: "days", min: 0, max: 60, step: 1 },
    (e) => e.firmCashDays,
    (e, value) => {
      e.firmCashDays = value;
      e.firmCashFloors.clear();
    }, { target: (world) => world.operatingEconomy?.usdcFlows ? world.operatingEconomy : null }),
  economy("liquidity_wage_days", "BUCK trading depth",
    "Citizens add spare BUCKs and saved USDC until each side of the pool holds this many days of BUCK wages. Starts once the opening funders have left.",
    { group: "demand", minor: true, unit: "days", min: 0, max: 90, step: 5 },
    (l) => l.days, (l, value) => { l.days = value; }, { target: (world) => world.liquidity ?? null }),
  economy("citizen_arrival_rate", "New citizens",
    "Each brings starting money, a job and spending.",
    { group: "demand", unit: "a year", min: 0, max: 50_000, step: 500 },
    (e) => Number(e.annualMicros) / 1e6, (e, value, elapsed) => e.setArrivals(value, elapsed)),
  owner("accept_discount_bp", "Discount owners accept",
    "How far below parity owners still sell new BUCKs to pay off their mortgages.",
    { group: "supply", unit: "%", min: 0, max: 1_000, step: 50, scale: 100 }, {
      write: (o, value) => {
        o.settings = { ...o.settings, accept_discount_bp: value };
        const levels = thresholds(o.settings.cohorts, value);
        for (const c of o.cohorts) if (!c.wealthy) c.threshold = c.legacy ? BigInt(-value * 100) : levels[c.index];
      } }),
  owner("wealthy_asks_bp", "What owners who need no loan ask",
    "Yearly gain, as a share of the home, at which the first of them applies to issue BUCKs. The last asks 0.8% more. At 0.7% they start at a K of about 0.5. Each looks about every three years, and looks again at closing. Many then give up.",
    { group: "supply", unit: "%", min: 0, max: 300, step: 10, scale: 100 }, { target: (world) => world.owners?.wealthy ? world.owners : null }),
  economy("operating_firm_assets_pct", "Firms' assets insured for BUCKs",
    "Insured buildings, vehicles and stock, as a share of yearly BUCK wages. Firms draw on them for bills they cannot cover.",
    { group: "supply", unit: "%", min: 0, max: 300, step: 10 },
    (e) => e.firmCredit.assetsPct, (e, value) => { e.firmCredit.assetsPct = value; },
    { target: (world) => world.operatingEconomy?.incomePolicy && !world.operatingEconomy.assetBooks ? world.operatingEconomy : null }),
  book("asset_insured_pct", "insuredPct", "Firms' assets insured for BUCKs",
    "Share of buildings, equipment and stock.",
    { group: "supply", unit: "%", min: 0, max: 100, step: 5 }),
  economy("operating_wage_share_pct", "What people make that is paid as wages",
    "Firms keep the rest as profit. It renews assets, repays BUCKs and buys new assets before owners are paid.",
    { group: "growth", unit: "%", min: 40, max: 99, step: 1 },
    (e) => e.profits.wagePct, (e, value) => { e.profits.wagePct = value; },
    { target: (world) => world.operatingEconomy?.profits ? world.operatingEconomy : null }),
  economy("operating_customer_switch_pct", "Customers who switch to better firms",
    "What a firm twice as productive as the average gains in a year. Firms that cannot cover wages and wear close.",
    { group: "growth", unit: "%", min: 0, max: 300, step: 10 },
    (e) => e.profits.switchPct, (e, value) => { e.profits.switchPct = value; },
    { target: (world) => world.operatingEconomy?.profits?.spreadPct ? world.operatingEconomy : null }),
  book("technology_pct", "technologyPct", "Better methods, a year",
    "How much more each person makes every year from the same assets.",
    { group: "growth", unit: "%", min: 0, max: 10, step: 1 }),
  book("firm_renewal_pct", "renewalPct", "Firms' upkeep",
    "Spending on worn buildings and equipment, against what wears out. Below 100% firms run down.",
    { group: "growth", unit: "%", min: 0, max: 200, step: 10 }),
  economy("operating_yield_homes_pct", "Pay put into renovating homes",
    "At the usual yield of 3% a year. Citizens spend less on it as the yield rises.",
    { group: "growth", unit: "%", min: 0, max: 20, step: 1 },
    (e) => e.market.homesPct, (e, value) => { e.market.homesPct = value; },
    { target: (world) => world.operatingEconomy?.market ? world.operatingEconomy : null }),
  economy("operating_sellers_spend_pct", "Commodity sellers who live here",
    "Share of what the BuckBasket buys that is paid to local people, who spend it at local firms. The rest leaves the economy.",
    { group: "growth", unit: "%", min: 0, max: 100, step: 10 },
    (e) => e.sellers.pct, (e, value) => { e.sellers.pct = value; },
    { target: (world) => world.operatingEconomy?.incomePolicy ? world.operatingEconomy : null }),
  owner("home_renewal_pct", "Owners' upkeep of homes",
    "Against what wears out. Below 100% homes slowly lose insured value.",
    { group: "growth", unit: "%", min: 0, max: 100, step: 10 }),
  economy("operating_firm_credit_days", "Bills firms cover with their own BUCKs",
    "How many days of coming BUCK bills a firm may cover by drawing.",
    { group: "supply", minor: true, unit: "days", min: 0, max: 60, step: 1 },
    (e) => e.firmCredit.days, (e, value) => { e.firmCredit.days = value; },
    { target: (world) => world.operatingEconomy?.incomePolicy ? world.operatingEconomy : null }),
  economy("operating_firm_repay_pct", "BUCKs firms repay each year",
    "Share of what firms owe that they retire from sales. Zero leaves it out until they hold more than their reserve.",
    { group: "supply", unit: "%", min: 0, max: 100, step: 5 },
    (e) => e.firmCredit.repayPct, (e, value) => { e.firmCredit.repayPct = value; },
    { target: (world) => world.operatingEconomy?.incomePolicy ? world.operatingEconomy : null }),
  economy("operating_firm_repay_wear_pct", "BUCKs repaid as assets wear",
    "How fast firms repay the BUCKs that bought their assets. At 100% they repay as fast as the assets wear out. Zero repays them from any spare BUCKs.",
    { group: "supply", unit: "%", min: 0, max: 300, step: 10 },
    (e) => e.firmCredit.wearPct, (e, value) => { e.firmCredit.wearPct = value; },
    { target: (world) => world.operatingEconomy?.assetBooks ? world.operatingEconomy : null }),
  owner("newcomer_loan_pct", "Mortgages new citizens bring",
    "Compared with what each founding citizen owed.",
    { group: "supply", unit: "%", min: 0, max: 300, step: 10 }),
  owner("service_pct", "Owners' yearly debt payments",
    "Share of all their debt, paid from saved wages. Must cover the mortgage interest.",
    { group: "supply", unit: "%", min: 6, max: 30, step: 1 }, {
      check: (o, value) => value * 100 < o.settings.apr_bp ? "Payments must cover the mortgage interest" : null }),
  owner("prepay_x", "Extra repayment when the BUCK is cheap",
    "At a 3% discount owners add this many times their usual BUCK payment.",
    { group: "supply", minor: true, unit: "times", min: 0, max: 20, step: 1 }),
  owner("turnover_pct", "Property sold each year",
    "A sale retires the BUCKs the seller issued. The buyer starts with a mortgage.",
    { group: "supply", minor: true, unit: "%", min: 0, max: 30, step: 1 }),
];
const BY_KEY = new Map(LIVE_SETTINGS.map((item) => [item.key, item]));

/** Current value of every setting this world's agents can change. */
export function readLiveSettings(world) {
  const out = {};
  for (const item of LIVE_SETTINGS) {
    const target = item.target(world);
    if (target) out[item.key] = item.read(target);
  }
  return out;
}

/** Check every change, then apply them all. Returns what changed. */
export function applyLiveSettings(world, sets) {
  const changes = Object.entries(sets ?? {}).map(([key, value]) => {
    const item = BY_KEY.get(key);
    if (!item) throw new Error(`${key} needs a new world`);
    const target = item.target(world);
    if (!target) throw new Error(`${item.label} does not apply to this world`);
    if (!Number.isSafeInteger(value) || value < item.min || value > item.max) {
      throw new Error(`${item.label} must be from ${item.min / (item.scale ?? 1)} to ${item.max / (item.scale ?? 1)} ${item.unit}`);
    }
    const problem = item.check?.(target, value);
    if (problem) throw new Error(problem);
    return { item, target, key, from: item.read(target), to: value };
  }).filter(({ from, to }) => from !== to);
  const elapsed = Math.max(0, world.day - (world.operatingSettings?.startDay ?? 0));
  for (const { item, target, to } of changes) item.write(target, to, elapsed);
  return changes.map(({ key, from, to }) => ({ day: world.day, key, from, to }));
}
