// Property owners who refinance conventional loans with BUCK. Each cohort is
// one wallet with one pooled insured facility. Its loan, collateral, income
// and purchases are booked separately. Debt service comes from the citizens'
// retained USDC wages. The lender outside the economy is an explicit book.
import { buyBuck, openTrading, sellBuck } from "../market.js";
import { netPurchaseExpected, netSaleExpected, observeNetMarket } from "../net-market-quote.js";
import { IssuancePending } from "../net-world.js";
import { TransactionReverted } from "../session.js";
import { LocalLender, buildingLoan } from "./local-lender.js";
import { retirePrincipal } from "./retire-principal.js";
import { fairUsdc } from "./net-household.js";

const RAW = 1_000_000n, BP = 10_000n, PPM = 1_000_000n, WAD = 10n ** 18n;
const LENDER = "0x000000000000000000000000000000000000dEaD";
const PREMIUM_RATE_BP = 25n, PREMIUM_WAD = PREMIUM_RATE_BP * 10n * WAD / BP;
const YEAR = 365n, PAY_DAYS = 7;
const DEPTH_BP = 50n;                 // one order: at most 0.5% of the pool's reserve
const MIN_LOT = 2_000n * RAW;
export const UTILIZATION_BP = 9_500n;        // keep a little room below the K limit
const FACE_YEARS = 10n;               // unactivated face pledged once for later arrivals
const min = (...v) => v.reduce((a, b) => a < b ? a : b);
const max = (a, b) => a > b ? a : b;
const excess = (a, b) => a > b ? a - b : 0n;

const FIELDS = {
  owner_cohorts: [0, 0, 8], owner_loans_usd: [40_000_000, 0, 10_000_000_000],
  owner_loans_per_year_usd: [0, 0, 10_000_000_000], owner_ltv_pct: [60, 1, 100],
  owner_apr_bp: [550, 0, 10_000], owner_service_pct: [8, 0, 100], owner_turnover_pct: [6, 0, 100],
  owner_prepay_x: [2, 0, 100], owner_interest_local_pct: [0, 0, 100],
  owner_accept_discount_bp: [0, 0, 2_000], owner_local_lending: [0, 0, 1],
};

export function ownerCohortSettings(sets) {
  const out = {};
  for (const [name, [fallback, low, high]] of Object.entries(FIELDS)) {
    const value = sets[`scenario.${name}`] ?? fallback;
    if (!Number.isSafeInteger(value) || value < low || value > high) {
      throw new Error(`scenario.${name} must be a whole number from ${low} to ${high}`);
    }
    out[name.slice("owner_".length)] = value;
  }
  if (!out.cohorts) return null;
  if (out.service_pct * 100 < out.apr_bp) throw new Error("Owner debt service must cover the loan interest");
  return out;
}

/** Lowest acceptable BUCK premium for each cohort in ppm, evenly spaced from
 *  -1.5% to +1.5%. Owners eager to refinance accept a further discount. The
 *  default centres owners on parity, which is itself a stabilizing assumption. */
export const thresholds = (n, discountBp = 0) => Array.from({ length: n }, (_, i) =>
  BigInt(Math.round((2 * i + 1 - n) / n * 15_000) - discountBp * 100));

/** Share of free cash spent today retiring BUCK debt, in ppm. A third at a 3%
 *  discount, a sixtieth at parity, none at a 1% premium. */
export function retireSpeed(premiumPpm) {
  if (premiumPpm >= 10_000n) return 0n;
  if (premiumPpm >= 0n) return 16_667n * (10_000n - premiumPpm) / 10_000n;
  return 16_667n + 316_666n * min(-premiumPpm, 30_000n) / 30_000n;
}

/** Share of the refinancing still wanted that is issued today, in ppm. */
export function issueSpeed(premiumPpm, threshold) {
  return premiumPpm <= threshold ? 0n : 33_333n * min(premiumPpm - threshold, 10_000n) / 10_000n;
}

/** Refinancing capacity at K. Existing principal is never called when K falls. */
export function issueRoom({ enrolled, k, principal }) {
  return excess(enrolled * min(k, WAD) / WAD * UTILIZATION_BP / BP, principal);
}

/** Additional face to activate before drawing `amount`. After K falls the
 *  active cover may no longer support existing principal, so the new cover
 *  must make up that gap as well as support the draw and its premium. */
export function coverageFor({ amount, principal, activated, k }) {
  const spread = k - PREMIUM_WAD;
  if (spread <= 0n) return null;
  const short = excess(principal + amount, activated * k / WAD);
  return short ? short * WAD * 1002n / (spread * 1000n) + 1n : 0n;
}

export class OwnerCohorts {
  constructor(settings) {
    this.settings = settings;
    this.day = null;
    this.lender = settings.local_lending ? new LocalLender() : null;
    this.cohorts = thresholds(settings.cohorts, settings.accept_discount_bp).map((threshold, index) => ({
      index, threshold, id: null, loan: 0n, enrolled: 0n, principal: 0n, activated: 0n, closing: 0n,
      interestDue: 0n, paidThrough: 0, needGate: 0n, status: "waiting",
      book: { opening_loans_usdc: 0n, arrived_loans_usdc: 0n, interest_usdc: 0n, lent_usdc: 0n, repaid_usdc: 0n,
        proceeds_usdc: 0n, income_usdc: 0n, prepay_usdc: 0n, bought_usdc: 0n, bought_buck: 0n, sold_buck: 0n,
        sold_usdc: 0n, issued_buck: 0n, premium_buck: 0n, retired_buck: 0n, refund_buck: 0n, sales_buck: 0n,
        netted_usdc: 0n, interest_local_usdc: 0n,
        lent_local_usdc: 0n, built_usdc: 0n, refusals: 0n },
    }));
  }

  async setup(world, operating) {
    if (!operating.usdcFlows) throw new Error("Owner cohorts need funded USDC wages");
    this.operating = operating;
    await this.lender?.setup(world);
    const issuer = operating.matureOpening?.settlement?.issuer;
    const { loans_usd, loans_per_year_usd, ltv_pct } = this.settings;
    const n = BigInt(this.cohorts.length), ltv = BigInt(ltv_pct);
    for (const c of this.cohorts) {
      c.key = { address: `owners:${c.index}` };
      c.loan = BigInt(loans_usd) * RAW / n;
      c.arrivals = BigInt(loans_per_year_usd) * RAW / n;
      c.enrolled = c.loan * 100n / ltv;
      c.book.opening_loans_usdc = c.loan;
      // Building adds collateral later. The unactivated face costs nothing.
      const face = c.enrolled * (this.lender ? 2n : 1n) + c.arrivals * FACE_YEARS * 100n / ltv;
      const proxy = await world.proxyFor(c.key);
      c.address = proxy.address;
      if (face) {
        await world.pledgeInsured(c.key, [face], PREMIUM_RATE_BP, { tag: `owners:${c.index}` });
        [c.id] = world._credits.get(c.key.address);
        c.face = face;
      }
    }
    if (issuer) {
      // The passive opening property loan becomes one more active cohort. Its
      // sale proceeds discharge the owners' earlier mortgages.
      const settlement = operating.matureOpening.settlement;
      const legacy = { ...structuredClone({ ...this.cohorts[0], key: null }), index: this.cohorts.length,
        threshold: BigInt(-this.settings.accept_discount_bp * 100),
        key: { address: "operating:legacy-asset-owner" }, address: issuer.address, id: BigInt(issuer.credit_id),
        loan: 0n, arrivals: 0n, enrolled: BigInt(issuer.face_buck), face: BigInt(issuer.face_buck), legacy: true };
      legacy.book = Object.fromEntries(Object.keys(legacy.book).map((key) => [key, 0n]));
      const cash = BigInt(settlement.settled_usdc);
      legacy.book.opening_loans_usdc = legacy.book.proceeds_usdc = legacy.book.repaid_usdc = cash;
      if (cash) await world.netSettlementOps.payExact(legacy.address, LENDER, cash);
      this.cohorts.push(legacy);
    }
    for (const c of this.cohorts) {
      await openTrading(world, world.netMarket, { address: c.address });
      await this.refresh(world, c);
      c.book.opening_principal_buck = c.principal;
    }
  }

  async refresh(world, c) {
    if (c.id !== null) {
      const f = await world.netCreditOps.facility(c.id);
      Object.assign(c, { principal: f.issued, activated: f.activated, spendable: f.spendable });
    } else c.spendable = await world.session.call(world.buck, "balanceOf", [c.address]);
    c.cash = await world.session.call(world.usdc, "balanceOf", [c.address]);
  }

  async observe(world) {
    const { session, buck, usdc, netMarket: m, kctrl } = world;
    const q = await observeNetMarket(session, buck, usdc, m.pool, m.fee);
    const fair = await fairUsdc(world, (c, fn, args) => session.call(c, fn, args, { blockNumber: q.block_number }), q);
    const premium = q.price_num * fair.den * PPM / (q.price_den * fair.num) - PPM;
    return { q, fair, premium, k: await session.call(kctrl, "currentBuckK") };
  }

  async payLender(world, c, amount) {
    if (amount <= 0n) return;
    // The lender spends this share of its interest income at local firms.
    // Repaid principal leaves with the loan it extinguishes.
    const interest = min(amount, c.interestDue);
    const local = interest * BigInt(this.settings.interest_local_pct) / 100n;
    c.interestDue -= interest;
    if (local) {
      const firms = this.operating.businesses;
      await world.netSettlementOps.payExact(c.address, firms[(this.day + c.index) % firms.length].wallet.address, local);
      c.book.interest_local_usdc += local;
    }
    if (amount > local) {
      if (this.lender) await this.lender.receive(world, c.address, amount - local);
      else await world.netSettlementOps.payExact(c.address, LENDER, amount - local);
    }
    c.loan -= amount;
    c.cash -= amount;
    c.book.repaid_usdc += amount;
  }

  /** Weekly bills: interest, service from wages, property closings, new members. */
  async payday(world, c, day, { q, fair }) {
    const days = BigInt(day - c.paidThrough), s = this.settings;
    c.paidThrough = day;
    const arrived = c.arrivals * days / YEAR;
    c.loan += arrived;
    c.enrolled += arrived * 100n / BigInt(s.ltv_pct);
    c.book.arrived_loans_usdc += arrived;
    const interest = c.loan * BigInt(s.apr_bp) * days / (BP * YEAR);
    c.loan += interest;
    c.interestDue += interest;
    c.book.interest_usdc += interest;
    const service = BigInt(s.service_pct) * days;
    const bank = c.loan * service / (100n * YEAR), buck = c.principal * fair.num / fair.den * service / (100n * YEAR);
    if (bank + buck) {
      const got = await this.operating.usdcFlows.release(world, this.operating.citizen, c, bank + buck);
      c.cash += got;
      c.book.income_usdc += got;
      await this.payLender(world, c, min(c.loan, got * bank / (bank + buck)));
    }
    // A seller must clear title. The buyer borrows conventionally at closing
    // and joins the loans that may refinance later.
    const sold = c.principal * BigInt(s.turnover_pct) * days / (100n * YEAR);
    const cost = sold * q.price_num / q.price_den * 101n / 100n;
    if (cost) {
      const local = await this.lender?.buyer(world, c.address, cost) ?? 0n;
      if (cost > local) await world.fiatIn(c.key, cost - local, { tag: "owners:buyer-loan" });
      c.book.lent_local_usdc += local;
      c.loan += cost;
      c.cash += cost;
      c.closing += cost;
      c.book.lent_usdc += cost;
      c.book.sales_buck += sold;
    }
    if (this.lender && !c.legacy) await this.build(world, c, days, fair);
  }

  /** Borrow to have a local firm build. The cost becomes accepted collateral. */
  async build(world, c, days, fair) {
    const usdc = (buckAmount) => buckAmount * fair.num / fair.den;
    const limit = min(buildingLoan({ debt: c.loan + usdc(c.principal), collateral: usdc(c.enrolled),
      ltvPct: BigInt(this.settings.ltv_pct) }), usdc(excess(c.face, c.enrolled)));
    const firms = this.operating.businesses;
    const amount = await this.lender.build(world, firms[(this.day + c.index) % firms.length].wallet.address,
      limit, days, BigInt(this.settings.cohorts));
    c.loan += amount;
    c.enrolled += amount * fair.den / fair.num;
    c.book.built_usdc += amount;
  }

  async buy(world, c, market, budget) {
    const spend = min(budget, c.cash, market.q.reserve_usdc * DEPTH_BP / BP);
    const minimum = netPurchaseExpected(market.q, spend) * 99n / 100n;
    if (spend <= 0n || !minimum) return false;
    try {
      const trade = await buyBuck(world, world.netMarket, { address: c.address }, spend, { minOut: minimum });
      c.book.bought_usdc += trade.paid;
      c.book.bought_buck += trade.received;
      c.closing = excess(c.closing, trade.paid);
    } catch (error) {
      if (!(error instanceof TransactionReverted)) throw error;
      c.book.refusals += 1n;
      return false;
    }
    await this.refresh(world, c);
    return true;
  }

  async retire(world, c) {
    const amount = min(c.principal, excess(c.spendable, c.needGate + 1n));
    if (amount < RAW) return;
    const done = await retirePrincipal(world, { address: c.address }, c.id, amount);
    c.book.retired_buck += done.retired;
    c.book.refund_buck += done.premiumNominal;
    c.status = done.retired ? "retired" : done.status;
    await this.refresh(world, c);
  }

  async issue(world, c, market, wanted, refinance) {
    const ops = world.netCreditOps, owner = { address: c.address };
    const free = await ops.quoteIssue(c.id, 0n);
    let amount = min(wanted, market.q.reserve_buck * DEPTH_BP / BP), coverage = 0n;
    if (amount > free.maxSpendable) {
      const available = excess(min(c.enrolled, c.face), c.activated);
      const needed = coverageFor({ amount, principal: c.principal, activated: c.activated, k: market.k });
      if (needed === null) return false;
      coverage = min(available, needed);
    }
    const quote = coverage ? await ops.quoteIssue(c.id, coverage) : free;
    amount = min(amount, quote.maxSpendable);
    if (amount < MIN_LOT) { c.status = "no-room"; return false; }
    // Restoring cover costs a premium once and reopens the whole refinancing.
    if (quote.premium * 20n > refinance) { c.status = "premium"; return false; }
    if (quote.reserveShortfall) {
      // The gate wants BUCK in hand before the draw. Pay for it from savings.
      c.needGate = quote.reserveRequired * 102n / 100n;
      const cost = quote.reserveShortfall * market.q.price_num / market.q.price_den * 105n / 100n + RAW;
      const got = await this.operating.usdcFlows.release(world, this.operating.citizen, c, excess(cost, excess(c.cash, c.closing)));
      c.cash += got;
      c.book.prepay_usdc += got;
      c.status = "funding-gate";
      return this.buy(world, c, market, cost);
    }
    c.needGate = quote.reserveRequired * 102n / 100n;
    const pool = await world.session.call(world.buck, "insurerPool", [world.operator.account.address]);
    try {
      await ops.issueCandidate(owner, { tokenId: c.id, coverage, requestedSpendable: amount,
        maxPremium: quote.premium, premiumPool: pool, reasons: [] });
    } catch (error) {
      if (!(error instanceof IssuancePending) || !error.reverted) throw error;
      c.book.refusals += 1n;
      c.status = "issue-refused";
      return false;
    }
    c.book.issued_buck += amount;
    c.book.premium_buck += quote.premium;
    try {
      const sale = await sellBuck(world, world.netMarket, owner, amount * 9999n / BP,
        { minOut: netSaleExpected(market.q, amount) * 99n / 100n });
      c.book.sold_buck += sale.nominalPaid;
      c.book.sold_usdc += sale.received;
      await this.refresh(world, c);
      await this.payLender(world, c, min(c.loan, sale.received));
      c.status = "refinanced";
    } catch (error) {
      if (!(error instanceof TransactionReverted)) throw error;
      c.book.refusals += 1n;
      await this.refresh(world, c);
    }
    return true;
  }

  async trade(world, c, market) {
    const { premium, q, k } = market;
    const room = c.id === null ? 0n : issueRoom({ enrolled: c.enrolled, k, principal: c.principal });
    const refinance = min(room, c.loan * q.price_den / q.price_num);
    const speed = issueSpeed(premium, c.threshold);
    if (speed && c.closing) {
      // Buyers who would refinance at once assume the seller's BUCK loan.
      const netted = min(c.closing, refinance * q.price_num / q.price_den);
      await this.payLender(world, c, netted);
      c.closing -= netted;
      c.book.netted_usdc += netted;
    }
    if (c.principal) {
      const free = excess(c.cash, c.closing);
      let budget = min(c.principal * q.price_num / q.price_den, c.closing + free * retireSpeed(premium) / PPM);
      if (premium < 0n && this.settings.prepay_x) {
        const daily = c.principal * BigInt(this.settings.service_pct) / (100n * YEAR);
        budget += daily * BigInt(this.settings.prepay_x) * min(-premium, 30_000n) / 30_000n;
      }
      if (budget >= MIN_LOT || (c.closing && budget >= c.closing && c.closing > 100n * RAW)) {
        if (budget > c.cash) {
          const got = await this.operating.usdcFlows.release(world, this.operating.citizen, c, budget - c.cash);
          c.cash += got;
          c.book.prepay_usdc += got;
        }
        if (await this.buy(world, c, market, budget)) {
          await this.retire(world, c);
          return true;
        }
      }
    }
    c.status = !speed ? "price" : refinance < MIN_LOT ? "no-room" : "waiting";
    const wanted = max(refinance * speed / PPM, min(refinance, MIN_LOT));
    return speed && refinance >= MIN_LOT ? this.issue(world, c, market, wanted, refinance) : false;
  }

  async act(world, day) {
    if (this.day !== null && day <= this.day) return;
    this.day = day;
    let market = await this.observe(world);
    // Rotate who trades first so no cohort always gets the better price.
    const n = this.cohorts.length;
    for (let i = 0; i < n; i++) {
      const c = this.cohorts[(i + day) % n];
      await this.refresh(world, c);
      if (day > 0 && day % PAY_DAYS === c.index % PAY_DAYS) await this.payday(world, c, day, market);
      if (await this.trade(world, c, market)) market = await this.observe(world);
    }
    this.market = market;
  }

  async frame(world) {
    const totals = { loans_usdc: 0n, enrolled_buck: 0n, principal_buck: 0n, room_buck: 0n, cash_usdc: 0n, held_buck: 0n };
    const k = await world.session.call(world.kctrl, "buckK");
    const cohorts = [];
    for (const c of this.cohorts) {
      await this.refresh(world, c);
      const b = c.book, room = c.id === null ? 0n : issueRoom({ enrolled: c.enrolled, k, principal: c.principal });
      if (c.loan !== b.opening_loans_usdc + b.arrived_loans_usdc + b.interest_usdc + b.lent_usdc + b.built_usdc - b.repaid_usdc) {
        throw new Error(`Owner cohort ${c.index} loan does not reconcile`);
      }
      if (c.cash !== b.proceeds_usdc + b.income_usdc + b.prepay_usdc + b.lent_usdc + b.sold_usdc
          - b.bought_usdc - b.repaid_usdc) throw new Error(`Owner cohort ${c.index} cash does not reconcile`);
      if (c.principal !== b.opening_principal_buck + b.issued_buck + b.premium_buck - b.retired_buck) {
        throw new Error(`Owner cohort ${c.index} principal does not reconcile`);
      }
      const row = { loans_usdc: c.loan, enrolled_buck: c.enrolled, principal_buck: c.principal, room_buck: room,
        cash_usdc: c.cash, held_buck: await world.session.call(world.buck, "netBalanceOf", [c.address]) };
      for (const [key, value] of Object.entries(row)) totals[key] += value;
      for (const [key, value] of Object.entries(b)) totals[key] = (totals[key] ?? 0n) + value;
      cohorts.push({ legacy: Boolean(c.legacy), threshold_ppm: Number(c.threshold), status: c.status,
        ...Object.fromEntries(Object.entries(row).map(([key, value]) => [key, String(value)])) });
    }
    return { ...(this.lender ? { lender: await this.lender.frame(world) } : {}),
      ...Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, String(value)])), cohorts };
  }
}
