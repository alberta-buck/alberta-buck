// The same household as alberta_buck/sim/credit_households.py. No independent income agent is needed.
import { profile, uniform, issuance, surplusAction, discountedBuyback, usdcOut, investorAction, population,
  arrivalState, arrivalsStep, divestDay, discount, paydown, premium, saving, moneyTarget, externalPremiumDue, firstPayday,
  ageOn, stage, drawdownShare, MONTH_DAYS, YEAR_DAYS, ROLES } from "./household-policy.js";
import { TransactionReceiptPending, TransactionReverted } from "../session.js";
import { HouseholdRefinance, assessRefinance, assessRemainder, assessSurplus, assessWallet, observeRefinanceForecasts,
  assessInvestment, assessInvestor, exportable, basketOps } from "./net-household.js";
import { observeNetMarket, netPurchaseCost, netPurchaseExpected, netSaleExpected } from "../net-market-quote.js";
import { HouseholdCalendar, mortgagePayment } from "./household-calendar.js";

const E6 = 1_000_000n;
const ACT_TURNS = 6;      // known progress a day; an unknown outcome stops at once
const units = (n) => BigInt(Math.trunc(n * 1e6));
const whole = (n) => Number(n) / 1e6;
const min = (...xs) => xs.reduce((a, b) => a < b ? a : b);
const max = (a, b) => a > b ? a : b;

export class CreditHouseholdAgent {
  constructor({ account, seed = 0xA1BC, member = "0", arrive_day = 0, settings = {}, openingMember }) {
    Object.assign(this, { account, seed, member, arrive_day });
    if (openingMember) Object.assign(this, { label: openingMember.label, represented: openingMember.represented });
    this.p = profile(seed, member, settings, this.represented);
    const p = this.p;
    // An investor brings dollars and a yearly saving; no insured asset, mortgage or cash buffer.
    this.investor = p.role === "investor";
    this.face = this.investor ? 0n : units(p.home_k * 1000);
    this.mortgage = p.role === "debtor" ? BigInt(Math.trunc(Number(this.face) * p.ltv)) : 0n;
    this.mortgage0 = this.mortgage;
    this.hypoMortgage = this.mortgage;
    this.incomeAnnual = this.investor ? units(p.invest_income_k * 1000)
      : BigInt(Math.trunc(Number(this.face) * p.income_frac));
    this.payment = mortgagePayment(this.mortgage, p.apr, p.mortgage_payments);
    this.buffer = this.investor ? 0n : units(p.buffer_k * 1000);
    this.exitDay = this.investor ? arrive_day + Math.trunc(365 * p.hold_years) : null;
    this.lifecycle = p.age > 0;
    if (this.lifecycle && this.investor) {
      this.exitDay = arrive_day + Math.max(0, Math.trunc(YEAR_DAYS * (p.retire_age + p.drawdown_years - p.age)));
    }
    this.nextDrawdown = null; this.drawdownToSell = 0n;
    this.usdFund = this.usdFundPaid = this.hypoFund = 0n;
    this.divestDay = this.investor ? null : openingMember?.sale_day ?? divestDay(seed, member, arrive_day, p.divest_rate);
    this.walletBought = 0n;     // BUCKs bought for the working balance
    this.sold = false;          // the insured asset has been sold
    this.released = false;     // its coverage has been released
    this.exitStarted = null;
    this.exitStage = "";
    this.exitRetries = 0;
    this.exitShort = false;
    this.exited = false;
    this.withdrawnUsd = 0n;
    this.refusals = 0;
    this.book = new Map();                  // receipt -> {principal, shares}, taken off at exit
    this.nextPay = firstPayday(arrive_day, p.pay_day);
    this.lastDay = arrive_day;
    this.nextDecision = arrive_day + p.phase;
    this.netRefinanceDay = null; // At most one fresh assessment/resumption per bank day.
    this.netSurplusDay = null; this.nextSurplus = this.nextDecision;
    this.netInvestDay = null;    // at most one credit-investment assessment per day
    this.exitWaitDay = null;     // the day a refused or empty exit step last waited
    this.exitTradeDay = null;    // the day of the last capped exit market bite: one a day
    this.releasedCoverage = 0n;  // face coverage burn(0) released at exit
    this.releasedRefund = 0n;    // and the premium deposit it refunded
    this.tradingReady = false;   // the main account's market approvals, made on its first act
    this.netCreditReserve = 0n; // lasting BUCK issuance front; outlives each operation
    this.netFunding = null;      // { key: block:day:forecasts, funding }: the credit dollar front read there
    this.nextWallet = this.nextPay; // working money is tended once after each payday
    this.walletReady = false; this.walletSold = 0n; this.lastWallet = "waiting";
    this.netDispatching = false;
    this.started = false;
    this.joined = false;
    this.refinanceClosed = false; // Confirmed bank closing, separate from insurance activation.
    this.refis = 0;
    this.deploys = 0;
    this.throttled = 0;
    for (const k of ["hypoCash", "usdc", "premiumPaid", "extPremium", "hypoPremium", "switchPaid", "penaltyPaid",
      "externalInterest", "hypoInterest", "incomeTotal", "livingPaid", "hypoLiving", "tradeLoss", "unwound",
      "basketPrincipal", "shares", "investedUsd", "issuedInvest", "livingArrears", "hypoLivingArrears",
      "premiumArrears", "hypoPremiumArrears", "externalPaid", "hypoPaid", "marketPurchases", "marketSales"]) this[k] = 0n;
    this.receipts = [];
    this.manualSavings = new Map();
    this.ledger = [];
    this.lastAction = "waiting";
    this.lastIssue = "waiting";
    this.lastSurplus = "waiting";
    this.lastError = "";
    this.lastVerdict = null;
    this.fundingPending = false;
    this.netRepaymentReserve = null; // balance held before an unfinished buyback
    this.netRepaymentTarget = null;  // remaining principal of the original buyback
    this.netPendingToken = null;
    this.netPendingPrincipal = 0n;
    this.netPendingMinimum = null;
    this.netPendingDeadline = null;
    this.netPendingHash = null;
    this.netPendingReverted = false;
    this.netPendingPhase = null;
    this.netAuthorizationConfirmed = false;
    this.netRepaymentInterrupted = false; // require a later fresh read after a failed batch
    this.netCancelUncertain = false;
    this.netCancelHash = null;
    this.netTradeUncertain = false;
    this.netPendingBuyHash = null;
    this.refinanceMachine = new HouseholdRefinance(this);
    this.calendarMachine = new HouseholdCalendar(this);
  }

  get mortgageOwing() { return this.mortgage; }
  get hypoOwing() { return this.hypoMortgage; }
  get hypoBanked() { return this.hypoCash; }
  householdEventsSince(seq = 0) {
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > this.refinanceMachine.events.length) {
      throw new Error("invalid household event cursor");
    }
    return structuredClone(this.refinanceMachine.events.slice(seq));
  }

  async setup(world) {
    this.tokenIdx = Math.trunc(uniform(this.seed, this.member, "token") * world.tokens.length);
    await world.proxyFor(this.account);
    if (world.accounting === "net") await world.netMarket.execute(world.holderAddress(this.account), world.buck, "approve",
      [world.basket.address, (1n << 256n) - 1n], { tag: "household:prepare-basket" });
    if (this.investor) return;   // its dollars arrive at the proxy
    const count = this.p.asset_count, per = this.face / BigInt(count);
    if (!per) throw new Error("asset_count exceeds raw insured value");
    const faces = Array.from({ length: count }, (_, i) => i < count - 1 ? per : this.face - BigInt(count - 1) * per);
    await world.pledgeInsured(this.account, faces, BigInt(this.p.premium_bp),
      { tag: "household:pledge" });
  }

  async externalPremiumDue(world, fullPremium) {
    if (world.accounting !== "net") return this.joined ? 0n : fullPremium; // legacy comparison
    const blockNumber = (await world.session.client.getBlock()).number;
    let activated = 0n;
    for (const id of world._credits.get(this.account.address) ?? []) {
      const info = await world.session.client.readContract({ address: world.credit.address, abi: world.credit.abi,
        functionName: "creditInfo", args: [id], blockNumber });
      activated += info[1];
    }
    return externalPremiumDue(fullPremium, this.face, activated);
  }

  async monthly(world) {
    const premium = this.sold ? 0n : this.face * BigInt(this.p.premium_bp) / 10000n / 12n;
    const actualPremium = await this.externalPremiumDue(world, premium);
    const ops = world.households, income = this.incomeAnnual / 12n;
    await world.fiatIn(this.account, income, { tag: "household:income" });
    this.incomeTotal += income; this.hypoCash += income;
    const living = this.investor ? 0n : BigInt(Math.trunc(Number(income) * this.p.living_frac));
    this.livingArrears += living;
    let paid = await ops.pay(this.account, this.livingArrears, "household:living");
    this.livingArrears -= paid; this.livingPaid += paid;
    this.hypoLivingArrears += living;
    paid = min(this.hypoLivingArrears, this.hypoCash);
    this.hypoLivingArrears -= paid;
    this.hypoCash -= paid; this.hypoLiving += paid;
    this.premiumArrears += actualPremium;
    paid = await ops.pay(this.account, this.premiumArrears, "household:insurance");
    this.premiumArrears -= paid; this.extPremium += paid;
    this.hypoPremiumArrears += premium;
    paid = min(this.hypoPremiumArrears, this.hypoCash);
    this.hypoPremiumArrears -= paid;
    this.hypoCash -= paid; this.hypoPremium += paid;
    paid = await ops.pay(this.account, min(this.payment, this.mortgage), "household:mortgage");
    this.mortgage -= paid; this.externalPaid += paid;
    paid = min(this.payment, this.hypoMortgage, this.hypoCash);
    this.hypoCash -= paid; this.hypoMortgage -= paid; this.hypoPaid += paid;
    await this.tendWallet(world);
  }

  // Payday: bring the BUCK working balance to its target (credit_households._tend_wallet).
  async tendWallet(world) {
    const spending = whole(this.incomeAnnual) * this.p.living_frac;
    if (this.investor || this.sold || spending <= 0 || this.p.money_months <= 0) return;
    const ops = world.households, st = await ops.read(this.account);
    const target = units(moneyTarget(this.lastDay - this.arrive_day, spending, discount(st.ru / st.rb, st.basket_usd, st.fee), this.p));
    const r = await ops.tendWallet(this, target);
    this.tradeLoss += r.spent - r.got; this.walletBought += r.got;
  }

  async advance(world, day) {
    while (this.lastDay < day) {
      const end = Math.min(day, this.nextPay), growth = (1 + this.p.apr / 365) ** (end - this.lastDay);
      const actual = BigInt(Math.trunc(Number(this.mortgage) * growth));
      const hypo = BigInt(Math.trunc(Number(this.hypoMortgage) * growth));
      this.externalInterest += actual - this.mortgage;
      this.hypoInterest += hypo - this.hypoMortgage;
      this.mortgage = actual; this.hypoMortgage = hypo; this.lastDay = end;
      if (end === this.nextPay) { await this.monthly(world); this.nextPay += 30; }
    }
  }

  async state(world, day) {
    const c = await world.households.read(this.account);
    const month = Math.floor((day - this.arrive_day) / 30);
    const state = { mortgage: whole(this.mortgage), face: whole(this.face), joined: this.joined,
      k: c.k, drawn: whole(c.drawn), spendable: whole(c.spendable), unactivated: whole(c.unactivated),
      ru: c.ru, rb: c.rb, fee: c.fee, basket_usd: c.basket_usd,
      at_renewal: ((month - this.p.renew_in) % this.p.term_months) === 0 };
    if (world.accounting === "net") {
      if (typeof world.households.activatedCapacity !== "function") throw new Error("BuckNet activated capacity unavailable");
      const available = await world.households.activatedCapacity(this.account);
      state.accounting = "net"; // policy still requires explicit forecasts
      state.closing_paid = this.refinanceClosed;
      state.activated_capacity = whole(available.capacity);
      state.issuance_limit = available.maturitiesPending ? 0 : whole(available.sharedLimit);
      state.unactivated = whole(available.unactivatedPresent);
      state.maturities_pending = available.maturitiesPending;
      if (available.maturitiesPending) state.unactivated = 0; // keeper must advance the claim book
    }
    return state;
  }

  async pendingRepayment(world) {
    if (world.accounting !== "net") return false;
    if (this.netTradeUncertain) {
      this.lastError = "buyback outcome uncertain; reconcile trade receipt before buying more";
      this.lastAction = "buy-pending";
      return true;
    }
    if (this.netCancelUncertain) {
      this.lastError = "repayment cancellation outcome uncertain; reconcile receipt";
      this.lastAction = "cancel-pending";
      return true;
    }
    if (this.netPendingToken !== null) {
      if (typeof world.households.authorization !== "function") throw new Error("BuckNet repayment reconciliation unavailable");
      const principal = await world.households.authorization(this.account, this.netPendingToken);
      this.lastError = principal ? "repayment pending; reconcile or cancel before buying more"
        : "repayment outcome uncertain; reconcile receipt";
      this.lastAction = "repay-pending";
      return true;
    }
    if (this.netRepaymentInterrupted) { this.lastAction = "repay-wait"; return true; }
    if (typeof world.households.pending !== "function") throw new Error("BuckNet pending repayment check unavailable");
    const pending = await world.households.pending(this.account);
    if (pending) { this.lastError = "repayment pending; reconcile or cancel before buying more"; this.lastAction = "repay-pending"; }
    return Boolean(pending);
  }

  // Reconcile one known receipt before submitting more household work. The
  // recovered outcome consumes this turn. Unknown hashes, untracked
  // authorizations remain stopped. Confirmed authorization/reverted settlement
  // can be canceled by this dispatcher. The simulation assumes one dispatcher
  // and immediate finality; a live client needs nonce serialization and finality.
  async assessNetRefinance(world, day, forecasts = {}) {
    const keys = ["expected_relief_rate", "expected_refund_growth", "expected_wallet_growth"];
    const explicit = keys.some((key) => Object.hasOwn(forecasts, key));
    if (explicit && !keys.every((key) => Object.hasOwn(forecasts, key))) throw new Error("explicit household forecasts must include all three annual rates");
    const observed = explicit ? null : await observeRefinanceForecasts(world);
    const result = await assessRefinance(this, world, day, { ...observed?.values, ...forecasts });
    if (observed) {
      if (result.context.block !== observed.observation.blockNumber) throw new Error("household forecast block changed");
      Object.assign(result.context.forecasts, { source: observed.source, basis: observed.basis });
    }
    // Later same-block saving/working-money choices reuse this front.
    if (Object.keys(forecasts).every((key) => keys.includes(key))) {
      this.netFunding = { key: `${result.context.block}:${day}:${JSON.stringify(Object.entries(forecasts).sort())}`,
        funding: result.context.funding };
    }
    return result;
  }

  async startNetRefinance(world, plan, day, ctr = {}, options = {}) {
    await this.prepareNetRefinance(world, day);
    return this.refinanceMachine.start(world, plan, day, ctr, options);
  }

  async retryNetRefinancePayment(world, day, ctr = this.refinanceMachine.counters ?? {}) {
    await this.prepareNetRefinance(world, day);
    return this.refinanceMachine.retryPayment(world, day, ctr);
  }

  async assessNetRefinanceRemainder(world, day, options = {}) {
    return assessRemainder(this, world, day, options);
  }

  async resumeNetRefinance(world, day, ctr = this.refinanceMachine.counters ?? {}, options = {}) {
    await this.prepareNetRefinance(world, day);
    return this.refinanceMachine.resume(world, day, ctr, options);
  }

  async prepareNetRefinance(world, day) {
    if (this.calendarMachine.bound) {
      await this.calendarMachine.prepare(world, day);
      if (this.calendarMachine.active) throw new Error("household calendar must finish before refinancing");
    }
    if (world.accounting !== "net") throw new Error("canonical refinancing requires net accounting");
    if (await this.pendingRepayment(world) || this.netRepaymentReserve !== null || this.netRepaymentTarget !== null) {
      throw new Error("household buyback must finish before refinancing");
    }
  }

  async advanceNetCalendar(world, day) {
    return this.calendarMachine.advance(world, day);
  }

  // The working balance's own bound Ordinary account, able to sell for dollars.
  async ensureWallet(world) {
    const account = { address: `wallet:${this.account.address}` };
    this.wallet ??= await world.proxyFor(account);
    if (!this.walletReady) { await world.households.openTrading(account); this.walletReady = true; }
    return this.wallet;
  }
  async assessNetWallet(world, day, options = {}) { return assessWallet(this, world, day, options); }
  async startNetWallet(world, plan, day, ctr = {}, options = {}) {
    await this.prepareNetRefinance(world, day);
    return this.refinanceMachine.startWallet(world, plan, day, ctr, options);
  }
  // Same owner dispatcher: tend the BUCK working balance after a payday. At
  // most one trade per pay period, from dollars above the buffer and credit
  // front; a refused or declined attempt waits for the next payday. The
  // wallet's account and approvals are created on first use, before a flow.
  async advanceNetWallet(world, day, ctr = {}, options = {}) {
    if (!Number.isSafeInteger(day) || day < 0 || world.accounting !== "net") {
      throw new Error("household wallet needs canonical accounting and an integer day");
    }
    if (day < this.arrive_day || this.exited) return false;
    if (this.netDispatching) throw new Error("household dispatcher is already running");
    this.netDispatching = true;
    try {
      if (!this.calendarMachine.bound) await this.calendarMachine.prepare(world, day);
      if (await this.recoverPendingOperations(world, day, { continueAfterCalendar: true })) return true;
      const m = this.refinanceMachine;
      if (m.settlementDue || m.surplusDue) { this.lastAction = m.settlementDue ? "settlement-due" : "surplus-due"; return true; }
      if (day < this.nextWallet) return false;
      this.nextWallet += (Math.floor((day - this.nextWallet) / 30) + 1) * 30;
      this.lastError = "";
      try {
        const assessed = await this.assessNetWallet(world, day, options);
        if (!assessed.plan) {
          this.lastAction = "wallet-hold"; m.decisions++;
          await m.event(world, day, "declined", { kind: "wallet", phase: "assessment", context: assessed.context,
            reason: assessed.context.reason, market: await m.market(world) });
          return true;
        }
        const wallet = await this.ensureWallet(world);
        return await this.startNetWallet(world, { ...assessed.plan, wallet: wallet.address }, day, ctr, { context: assessed.context });
      } catch (err) {
        this.lastAction = "wallet-unavailable"; this.lastError = String(err).slice(0, 200); ctr.household_err = this.lastError;
        await m.event(world, day, "unavailable", { kind: "wallet", phase: "assessment", reason: this.lastError }); return true;
      } finally { this.lastWallet = this.lastAction; }
    } finally { this.netDispatching = false; }
  }
  async assessNetSurplus(world, day, options = {}) { return assessSurplus(this, world, day, options); }
  async startNetSurplus(world, plan, day, ctr = {}, options = {}) {
    await this.prepareNetRefinance(world, day);
    const result = await this.refinanceMachine.startSurplus(world, plan, day, ctr, options);
    if (!this.refinanceMachine.active && this.netRepaymentTarget !== null) await this.resumeNetRepayment(world);
    return result;
  }
  async resumeNetSurplus(world, day, ctr = this.refinanceMachine.counters ?? {}) {
    await this.prepareNetRefinance(world, day);
    return this.refinanceMachine.resumeSurplus(world, day, ctr);
  }
  // Same owner dispatcher, with bills and current credit capital protected.
  // Keyed intervals govern fresh choices; known deposit refusals retry daily.
  async advanceNetSurplus(world, day, ctr = {}, options = {}) {
    if (!Number.isSafeInteger(day) || day < 0 || world.accounting !== "net") {
      throw new Error("household surplus needs canonical accounting and an integer day");
    }
    if (day < this.arrive_day || this.exited) return false;
    if (this.netDispatching) throw new Error("household dispatcher is already running");
    this.netDispatching = true;
    try {
      if (!this.calendarMachine.bound) await this.calendarMachine.prepare(world, day);
      if (await this.recoverPendingOperations(world, day, { continueAfterCalendar: true })) return true;
      if (this.exitDue(day)) return false;  // a leaving household's work belongs to advanceNetExit
      const m = this.refinanceMachine;
      if (m.settlementDue) { this.lastAction = "settlement-due"; return true; }
      if (this.netSurplusDay === day || day < this.nextSurplus && !m.surplusDue) return false;
      this.netSurplusDay = day;
      this.nextSurplus += (Math.floor((day - this.nextSurplus) / this.p.decision_days) + 1) * this.p.decision_days;
      this.lastError = "";
      try {
        if (m.surplusDue) return await this.resumeNetSurplus(world, day, ctr);
        const assessed = await this.assessNetSurplus(world, day, options);
        if (!assessed.plan) {
          this.lastAction = "surplus-wait"; m.decisions++;
          // The same pinned market record a planned operation carries.
          await m.event(world, day, "declined", { kind: "surplus", phase: "assessment", context: assessed.context,
            reason: assessed.context.reason, market: await m.market(world) });
          return true;
        }
        return await this.startNetSurplus(world, assessed.plan, day, ctr, { context: assessed.context });
      } catch (err) {
        this.lastAction = "surplus-unavailable"; this.lastError = String(err).slice(0, 200); ctr.household_err = this.lastError;
        await m.event(world, day, "unavailable", { kind: "surplus", phase: "assessment", reason: this.lastError }); return true;
      } finally { this.lastSurplus = this.lastAction; }
    } finally { this.netDispatching = false; }
  }

  /** One mortgage-free household's quoted credit investment; observed forecasts by default. */
  async assessNetInvestment(world, day, forecasts = {}) {
    const keys = ["expected_relief_rate", "expected_refund_growth", "expected_wallet_growth"];
    const explicit = keys.some((key) => Object.hasOwn(forecasts, key));
    if (explicit && !keys.every((key) => Object.hasOwn(forecasts, key))) throw new Error("explicit household forecasts must include all three annual rates");
    const observed = explicit ? null : await observeRefinanceForecasts(world);
    const result = await assessInvestment(this, world, day, { ...observed?.values, ...forecasts });
    if (observed) {
      if (result.context.block !== observed.observation.blockNumber) throw new Error("household forecast block changed");
      Object.assign(result.context.forecasts, { source: observed.source, basis: observed.basis });
    }
    return result;
  }
  async startNetInvestment(world, plan, day, ctr = {}, options = {}) {
    await this.prepareNetRefinance(world, day);
    return this.refinanceMachine.startInvestment(world, plan, day, ctr, options);
  }
  // Same owner dispatcher: a mortgage-free household's credit investment on its keyed cadence.
  // Recover earlier evidence first; a known refused deposit is retried alone before new credit; a
  // debtor is served by refinancing until its mortgage is paid; a declined attempt waits.
  async advanceNetInvestment(world, day, ctr = {}, { forecasts = {} } = {}) {
    if (!Number.isSafeInteger(day) || day < 0 || world.accounting !== "net") {
      throw new Error("household investment needs canonical accounting and an integer day");
    }
    if (this.investor) throw new Error("credit investment requires an insured household");
    if (day < this.arrive_day || this.exited) return false;
    if (this.netDispatching) throw new Error("household dispatcher is already running");
    this.netDispatching = true;
    try {
      if (!this.calendarMachine.bound) await this.calendarMachine.prepare(world, day);
      if (await this.recoverPendingOperations(world, day, { continueAfterCalendar: true })) return true;
      if (this.exitDue(day)) return false;
      const m = this.refinanceMachine;
      if (this.mortgage || m.settlementDue) return false;
      if (this.netInvestDay === day || day < this.nextDecision && !m.surplusDue) return false;
      this.netInvestDay = day;
      if (day >= this.nextDecision) {
        this.nextDecision += (Math.floor((day - this.nextDecision) / this.p.decision_days) + 1) * this.p.decision_days;
      }
      this.lastError = "";
      try {
        if (m.surplusDue) {
          // The issued or saved BUCK is deposited before any new credit is drawn.
          await this.prepareNetRefinance(world, day);
          return await m.resumeSurplus(world, day, ctr);
        }
        const assessed = await this.assessNetInvestment(world, day, forecasts);
        this.lastVerdict = assessed.context.selected ?? null;
        if (!assessed.plan) {
          this.lastAction = "invest-hold"; m.decisions++;
          await m.event(world, day, "declined", { kind: "invest", phase: "assessment", context: assessed.context,
            reason: assessed.context.reason, market: await m.market(world) });
          return true;
        }
        return await this.startNetInvestment(world, assessed.plan, day, ctr, { context: assessed.context });
      } catch (err) {
        this.lastAction = "invest-unavailable"; this.lastError = String(err).slice(0, 200); ctr.household_err = this.lastError;
        await m.event(world, day, "unavailable", { kind: "invest", phase: "assessment", reason: this.lastError }); return true;
      } finally { this.lastIssue = this.lastAction; }
    } finally { this.netDispatching = false; }
  }

  async assessNetInvestor(world, day) { return assessInvestor(this, world, day); }

  drawdownPending(day) {
    return this.lifecycle && stage(this.p, this.arrive_day, day) === "retired"
      && (this.drawdownToSell > 0n || this.nextDrawdown === null || day >= this.nextDrawdown);
  }

  async drawdownRedeem(world, day, ctr, share, context) {
    const m = this.refinanceMachine, owner = world.holderAddress(this.account);
    for (const id of this.automaticReceipts) {
      const shares = this.book.get(id).shares, amount = min(shares, max(1n, BigInt(Math.trunc(Number(shares) * share))));
      let quote;
      try { quote = await basketOps(world).previewRedemption(owner, id, amount); }
      catch (err) {
        await m.event(world, day, "waiting", { kind: "drawdown", phase: "redeem", reason: String(err).slice(0, 200) });
        return false;
      }
      if (quote.paid < E6) continue;
      await m.startExit(world, { step: "redeem", position_id: id, shares: amount,
        minimum_buck: quote.paid * 9950n / 10_000n }, day, ctr, { context });
      ctr.hhDrawdowns = (ctr.hhDrawdowns ?? 0) + 1;
      this.lastAction = "drawdown";
      return true;
    }
    return false;
  }

  async drawdownSell(world, day, ctr) {
    if (this.exitTradeDay === day) return false;
    const owner = world.holderAddress(this.account), blockNumber = (await world.session.client.getBlock()).number;
    const s = world.session;
    const market = await observeNetMarket(s, world.buck, world.usdc, world.poolUB, world.fees.ub, { blockNumber });
    const held = await s.client.readContract({ ...world.buck, functionName: "balanceOf", args: [owner], blockNumber });
    const cap = market.reserve_buck * BigInt(Math.trunc(this.p.max_impact_bp * 50)) / 1_000_000n;
    const bite = min(exportable(held, 0n), cap, this.drawdownToSell);
    const minimum = netSaleExpected(market, bite) * 9950n / 10_000n;
    if (bite < E6 || minimum < E6) { this.drawdownToSell = 0n; return false; }
    await this.refinanceMachine.startExit(world, { step: "sell", sell_buck: bite, minimum_usdc: minimum },
      day, ctr, { context: { reason: "drawdown" } });
    this.exitTradeDay = day; this.lastAction = "drawdown-sell";
    return true;
  }

  async investorDrawdown(world, day, ctr) {
    if (this.drawdownToSell > 0n) return this.drawdownSell(world, day, ctr);
    const share = drawdownShare(this.p, this.arrive_day, day), cal = this.calendarMachine;
    const paid = BigInt(Math.trunc(Number(this.usdFund) * share));
    const shadowPaid = BigInt(Math.trunc(Number(this.hypoFund) * share));
    this.usdFund -= paid; this.hypoFund -= shadowPaid; this.usdFundPaid += paid;
    cal.hypoFundPaid += shadowPaid; cal.fundDistributed += paid; cal.hypoFundDistributed += shadowPaid;
    this.nextDrawdown = day + MONTH_DAYS; this.lastAction = "drawdown";
    return this.drawdownRedeem(world, day, ctr, share, { reason: "drawdown", share, fund_paid: paid });
  }

  async advanceNetDrawdown(world, day, ctr) {
    if (this.investor || !this.drawdownPending(day)) return false;
    if (this.drawdownToSell > 0n) return this.drawdownSell(world, day, ctr);
    if (this.nextDrawdown === null && day < this.nextPay - MONTH_DAYS + 1) return false;
    this.nextDrawdown = day + MONTH_DAYS;
    const wages = this.incomeAnnual / 12n, ppb = 1_000_000_000n;
    const fraction = (v) => BigInt(Math.trunc(v * 1e9));
    const premium = await this.externalPremiumDue(world, this.sold ? 0n : this.face * BigInt(this.p.premium_bp) / 10_000n / 12n);
    const bills = wages * fraction(this.p.living_frac) / ppb + premium + min(this.payment, this.mortgage);
    const pension = wages * fraction(this.p.pension_frac) / ppb;
    const cash = await world.households.cash(this.account);
    const need = this.livingArrears + this.premiumArrears + bills - pension - cash;
    if (need <= 0n) return false;
    const market = await observeNetMarket(world.session, world.buck, world.usdc, world.poolUB, world.fees.ub);
    const id = this.automaticReceipts[0], owner = world.holderAddress(this.account);
    let worth = 0n;
    if (id !== undefined) {
      const quote = await basketOps(world).previewRedemption(owner, id, this.book.get(id).shares).catch(() => null);
      if (quote?.paid) worth = netSaleExpected(market, quote.paid);
    }
    const available = this.usdFund + worth;
    if (available <= 0n) return false;
    const take = min(this.usdFund, need - min(worth, need * worth / available));
    const fromBasket = min(worth, need - take);
    if (take > 0n) {
      const cal = this.calendarMachine;
      cal.scheduleFundDraw(day, take);
      if (await cal.advance(world, day)) return true;
      this.lastAction = "drawdown-fund";
    }
    if (fromBasket < E6) return take > 0n;
    const share = Math.min(1, Number(fromBasket) * 1.02 / Number(worth));
    return await this.drawdownRedeem(world, day, ctr, share,
      { reason: "drawdown", need_usdc: need, fund_paid: take, basket_usdc: fromBasket }) || take > 0n;
  }
  // Same owner dispatcher: a cash investor's decision on its keyed cadence; its horizon belongs to
  // advanceNetExit. A known refused deposit is retried alone.
  async advanceNetInvestor(world, day, ctr = {}) {
    if (!Number.isSafeInteger(day) || day < 0 || world.accounting !== "net") {
      throw new Error("investor decision needs canonical accounting and an integer day");
    }
    if (!this.investor) throw new Error("investor decision requires a cash investor");
    if (day < this.arrive_day || this.exited) return false;
    if (this.netDispatching) throw new Error("household dispatcher is already running");
    this.netDispatching = true;
    try {
      if (!this.calendarMachine.bound) await this.calendarMachine.prepare(world, day);
      if (await this.recoverPendingOperations(world, day, { continueAfterCalendar: true })) return true;
      const m = this.refinanceMachine;
      if (this.exitDue(day)) return false;
      if (this.drawdownPending(day)) return this.investorDrawdown(world, day, ctr);
      if (this.lifecycle && stage(this.p, this.arrive_day, day) !== "working" && !m.surplusDue) return false;
      if (this.netSurplusDay === day || day < this.nextDecision && !m.surplusDue) return false;
      this.netSurplusDay = day;
      if (day >= this.nextDecision) {
        this.nextDecision += (Math.floor((day - this.nextDecision) / this.p.decision_days) + 1) * this.p.decision_days;
      }
      this.lastError = "";
      try {
        if (m.surplusDue) return await this.resumeNetSurplus(world, day, ctr);
        const assessed = await this.assessNetInvestor(world, day);
        if (!assessed.plan) {
          this.lastAction = "investor-wait"; m.decisions++;
          await m.event(world, day, "declined", { kind: "investor", phase: "assessment", context: assessed.context,
            reason: assessed.context.reason, market: await m.market(world) });
          return true;
        }
        return await this.startNetSurplus(world, assessed.plan, day, ctr, { context: assessed.context });
      } catch (err) {
        this.lastAction = "investor-unavailable"; this.lastError = String(err).slice(0, 200); ctr.household_err = this.lastError;
        await m.event(world, day, "unavailable", { kind: "investor", phase: "assessment", reason: this.lastError }); return true;
      } finally { this.lastSurplus = this.lastAction; }
    } finally { this.netDispatching = false; }
  }

  /** Whether this household's keyed leaving day has come: its asset sale, or an investor's horizon. */
  exitDue(day) {
    const due = this.investor ? this.exitDay : this.divestDay;
    return due !== null && due !== undefined && day >= due;
  }
  // Same owner dispatcher: a leaving household's staged, resumable unwinding
  // (credit_households.advance_net_exit). After recovery at most ONE step, chosen from what the chain
  // and books show now. A refused or empty step waits for tomorrow; an unknown outcome stops everything.
  async advanceNetExit(world, day, ctr = {}) {
    if (!Number.isSafeInteger(day) || day < 0 || world.accounting !== "net") {
      throw new Error("household exit needs canonical accounting and an integer day");
    }
    if (day < this.arrive_day || this.exited || !this.exitDue(day)) return false;
    if (this.netDispatching) throw new Error("household dispatcher is already running");
    this.netDispatching = true;
    try {
      if (!this.calendarMachine.bound) await this.calendarMachine.prepare(world, day);
      if (await this.recoverPendingOperations(world, day, { continueAfterCalendar: true })) return true;
      this.lastError = "";
      try { return await this.exitStep(world, day, ctr); }
      catch (err) {
        this.lastAction = "exit-unavailable"; this.lastError = `${this.exitStage}: ${err}`.slice(0, 200);
        ctr.household_err = this.lastError; this.exitWaitDay = day;
        await this.refinanceMachine.event(world, day, "unavailable", { kind: "exit", phase: this.exitStage || "exit",
          reason: this.lastError });
        return false;
      }
    } finally { this.netDispatching = false; }
  }
  async exitStep(world, day, ctr) {
    const m = this.refinanceMachine, cal = this.calendarMachine, s = world.session, owner = world.holderAddress(this.account);
    if (this.exitStarted === null) {
      this.exitStarted = day; this.fundingPending = false;
      this.buffer = 0n;                                // a leaving household protects no dollar buffer
      m.decisions++;
      await m.event(world, day, "started", { kind: "exit", phase: "exit",
        reason: this.investor ? "investor horizon" : "insured asset sale", market: await m.market(world) });
    }
    if (m.settlementDue || m.surplusDue) await m.abandon(world, day, "household is leaving; the unfinished remainder is not resumed");
    if (this.netRepaymentTarget !== null || this.netRepaymentReserve !== null) return this.resumeNetRepayment(world);
    const waited = this.exitWaitDay === day, traded = this.exitTradeDay === day;
    const blockNumber = (await s.client.getBlock()).number;
    const at = (c, functionName, args = []) => s.client.readContract({ address: c.address, abi: c.abi, functionName, args, blockNumber });
    const cash = await at(world.usdc, "balanceOf", [owner]);
    const market = await observeNetMarket(s, world.buck, world.usdc, world.poolUB, world.fees.ub, { blockNumber });
    const impact = BigInt(Math.trunc(this.p.max_impact_bp * 50));
    const buckCap = market.reserve_buck * impact / 1_000_000n, cashCap = market.reserve_usdc * impact / 1_000_000n;
    // A step that cannot run today is not a failure: record it once, try again tomorrow.
    const wait = async (stage, reason) => {
      this.exitStage = stage; this.lastAction = "exit-wait";
      if (!waited) {
        this.exitWaitDay = day; this.exitRetries++;
        await m.event(world, day, "waiting", { kind: "exit", phase: stage, reason: String(reason).slice(0, 200) });
      }
      return false;
    };
    // Today's market bite is taken; the next is tomorrow's. The normal pace, not a retry.
    const pace = (stage) => { this.exitStage = stage; this.lastAction = "exit-pace"; return false; };
    if (!this.investor) {
      if (!this.sold) {
        this.exitStage = "sell-asset";
        cal.scheduleSale(world, day);
        ctr.hhDivestments = (ctr.hhDivestments ?? 0) + 1;
        await cal.advance(world, day);
        return true;
      }
      if (cash && cal.scheduleSettlement(world, day)) {
        this.exitStage = "settle-mortgage";
        await cal.advance(world, day);
        return true;
      }
    }
    if (this.wallet) {
      const held = await at(world.buck, "balanceOf", [this.wallet.address]);
      const bite = min(exportable(held, 0n), buckCap), minimum = netSaleExpected(market, bite) * 9950n / 10000n;
      if (bite >= E6 && minimum >= E6) {
        if (waited || traded) return pace("collect-savings");
        this.exitStage = "collect-savings";
        await this.ensureWallet(world);
        await m.startWallet(world, { action: "sell", wallet: this.wallet.address, cash_buffer: 0n, target: 0n, held,
          spend_usdc: 0n, minimum_net: 0n, sell_buck: bite, minimum_usdc: minimum, slippage_bp: 50 }, day, ctr,
          { context: { reason: "exit" } });
        return this.exitSent(day, true);
      }
    }
    if (this.receipts.length) {
      this.exitStage = "collect-savings";
      if (waited) return pace("collect-savings");
      const rid = this.receipts[0], shares = this.book.get(rid).shares;
      let found = null, why = "no BUCK-paying exit";
      for (const part of [1n, 2n, 4n, 8n]) {        // the whole receipt, else a smaller bite the basket can pay
        const amount = shares / part;
        if (!amount) break;
        let quote;
        try { quote = await basketOps(world).previewRedemption(owner, rid, amount); }
        catch (err) { why = err; continue; }
        if (quote.paid >= E6) {
          found = { step: "redeem", position_id: rid, shares: amount, minimum_buck: quote.paid * 9950n / 10000n };
          break;
        }
      }
      if (!found) return wait("collect-savings", `basket exit unavailable: ${why}`);
      await m.startExit(world, found, day, ctr, { context: { reason: "exit" } });
      return this.exitSent(day);
    }
    const ids = world._credits.get(this.account.address) ?? [];
    const book = ids.length ? await world.netCreditOps.household(owner, ids, { blockNumber }) : null;
    const held = await at(world.buck, "balanceOf", [owner]);
    if (book && book.issued) {
      this.exitStage = "repay-lien";
      if (held > 1n) {
        if (waited) return pace("repay-lien");
        // Every owned BUCK above one raw unit goes to the lien; the engine keeps its own evidence.
        this.netRepaymentReserve = 1n; this.netRepaymentTarget = book.issued;
        const before = this.unwound;
        await this.resumeNetRepayment(world);
        if (this.unwound === before && !await this.pendingRepayment(world)) {
          this.netRepaymentReserve = null; this.netRepaymentTarget = null; this.netRepaymentInterrupted = false;
          return wait("repay-lien", this.lastError || "nothing could be retired today");
        }
        return true;
      }
      const cost = netPurchaseCost(market, book.issued);
      const spend = min(cash, cashCap, cost === null ? cashCap : (cost * 10050n + 9999n) / 10000n);
      const minimum = spend ? netPurchaseExpected(market, spend) * 9950n / 10000n : 0n;
      if (spend < E6 || minimum < E6) {
        if (!this.exitShort) ctr.hhDivestShort = (ctr.hhDivestShort ?? 0) + 1;
        this.exitShort = true;                         // insolvency is not a completed exit
        return wait("cash-shortfall", "no dollars left to buy back the remaining lien");
      }
      if (waited || traded) return pace("repay-lien");
      await this.startNetSurplus(world, { action: "retire", cash_buffer: 0n, reserve_floor: held, spend_usdc: spend,
        minimum_net: minimum, target_principal: book.issued, position_id: 0n, redeem_shares: 0n, minimum_buck: 0n,
        slippage_bp: 50, deposit_buck: 0n }, day, ctr, { context: { reason: "exit" } });
      return this.exitSent(day, true);
    }
    if (book && !this.released) {
      this.exitStage = "release-coverage";
      const covered = book.facilities.filter((f) => f.activated).map((f) => f.tokenId);
      if (!covered.length) this.released = true;
      else if (waited) return pace("release-coverage");
      else {
        await m.startExit(world, { step: "release", token_ids: covered }, day, ctr, { context: { reason: "exit" } });
        if (!m.active && m.flow.status === "complete") {
          const left = await world.netCreditOps.household(owner, ids);
          this.released = !left.facilities.some((f) => f.activated);
          if (!this.released) return wait("release-coverage", "a facility's pool cannot refund its deposit yet");
        }
        return this.exitSent(day);
      }
    }
    const bite = min(exportable(held, 0n), buckCap), minimum = netSaleExpected(market, bite) * 9950n / 10000n;
    if (bite >= E6 && minimum >= E6) {
      this.exitStage = "sell-owned-buck";
      if (waited || traded) return pace("sell-owned-buck");
      await m.startExit(world, { step: "sell", sell_buck: bite, minimum_usdc: minimum }, day, ctr, { context: { reason: "exit" } });
      return this.exitSent(day, true);
    }
    for (const token of world.tokens) {                  // TOKEN an in-kind basket exit paid: a capped bite a day
      const amount = await s.call(token.erc20, "balanceOf", [owner]);
      if (!amount) continue;
      const [ru, rt] = await world.households.reserves(token.poolUsdc, world.usdc);
      if (rt && amount * ru / rt <= E6) continue;      // at most one dollar's dust per constituent
      this.exitStage = "sell-tokens";
      if (waited || traded) return pace("sell-tokens");
      await world.households.swap(this.account, token.poolUsdc, token.erc20, world.usdc,
        min(amount, max(1n, world.households.impactCap(rt, this.p.max_impact_bp))), owner, "household:exit-token");
      const proceeds = await s.call(world.usdc, "balanceOf", [owner]) - cash;
      this.withdrawnUsd += proceeds; this.marketSales += proceeds;
      return this.exitSent(day, true);
    }
    this.exited = true; this.exitStage = "complete"; this.lastAction = "exit";
    const key = this.investor ? "invExits" : "hhDivested";
    ctr[key] = (ctr[key] ?? 0) + 1;
    await m.event(world, day, "complete", { kind: "exit", phase: "complete", outcome: "exited",
      amounts: { withdrawn_usdc: this.withdrawnUsd, released_coverage: this.releasedCoverage,
        premium_refund_nominal: this.releasedRefund, retired_principal: this.unwound } });
    return true;
  }
  /** After one exit transaction: a market bite is the day's only one; a proved refusal waits too. */
  exitSent(day, market = false) {
    const m = this.refinanceMachine;
    if (market) this.exitTradeDay = day;
    if (!m.active && m.flow?.status === "refused") { this.exitWaitDay = day; this.exitRetries++; }
    return true;
  }

  // PRE: serialized owner, canonical integer bank day, external keeper/control
  // maintenance completed. POST: recover receipts/calendar/buybacks first,
  // resume committed cash before another loan, assess at most once/day.
  // Keyed adoption cadence precedes joining; actual issuers seek fresh bounded
  // tranches daily. This component does not enable unported saving/asset exits.
  async advanceNetRefinancing(world, day, ctr = {}, { forecasts = {} } = {}) {
    if (!Number.isSafeInteger(day) || day < 0 || world.accounting !== "net") {
      throw new Error("household refinancing needs canonical accounting and an integer day");
    }
    if (this.p.role !== "debtor") throw new Error("automatic refinancing requires a debtor household");
    if (day < this.arrive_day || this.exited) return false;
    if (this.netDispatching) throw new Error("household dispatcher is already running");
    this.netDispatching = true;
    try {
      if (!this.calendarMachine.bound) await this.calendarMachine.prepare(world, day);
      if (await this.recoverPendingOperations(world, day, { continueAfterCalendar: true })) return true;
      if (this.exitDue(day)) return false;  // a leaving household's work belongs to advanceNetExit
      const machine = this.refinanceMachine;
      if (this.netRefinanceDay === day) return false;
      if (!machine.settlementDue && !this.mortgage) { this.lastAction = "mortgage-paid"; return false; }
      if (!(this.joined || machine.settlementDue) && day < this.nextDecision) return false;
      this.netRefinanceDay = day;
      this.nextDecision = this.joined || machine.settlementDue ? day + 1
        : this.nextDecision + (Math.floor((day - this.nextDecision) / this.p.decision_days) + 1) * this.p.decision_days;
      this.lastError = "";
      try {
        if (machine.settlementDue) return await this.resumeNetRefinance(world, day, ctr);
        const assessed = await this.assessNetRefinance(world, day, forecasts);
        this.lastVerdict = assessed.context.selected;
        if (!assessed.plan) {
          this.lastAction = "declined"; machine.decisions++;
          await machine.event(world, day, "declined", { kind: "decision", phase: "assessment",
            reason: assessed.context.reason, context: assessed.context, limits: this.p });
          return true;
        }
        return await this.startNetRefinance(world, assessed.plan, day, ctr, { context: assessed.context });
      } catch (err) {
        this.lastAction = "refinance-unavailable"; this.lastError = String(err).slice(0, 200);
        ctr.household_err = this.lastError;
        await machine.event(world, day, "unavailable", { kind: "decision", phase: "assessment", reason: this.lastError });
        return true;
      } finally {
        if (this.joined) this.nextDecision = day + 1;
        this.lastIssue = this.lastAction;
      }
    } finally { this.netDispatching = false; }
  }

  async recoverPendingOperations(world, day = this.lastDay, { continueAfterCalendar = false } = {}) {
    if (world.accounting !== "net") return false;
    if (this.calendarMachine.bound) await this.calendarMachine.prepare(world, day);
    try {
      if (this.refinanceMachine.active) return this.refinanceMachine.advance(world, day);
      if (this.netTradeUncertain) {
        if (this.netPendingBuyHash) await this.reconcilePendingBuy(world);
        else await this.pendingRepayment(world);
        return true;
      }
      if (this.netCancelUncertain) {
        if (this.netCancelHash) await this.reconcilePendingCancellation(world);
        else await this.pendingRepayment(world);
        return true;
      }
      if (this.netPendingToken !== null) {
        const recover = (this.netPendingPhase === "authorization" && !this.netAuthorizationConfirmed)
          || (this.netPendingPhase === "settlement" && !this.netPendingReverted);
        if (recover && this.netPendingHash) await this.reconcilePendingRepayment(world);
        else if (this.netAuthorizationConfirmed || (this.netPendingPhase === "settlement" && this.netPendingReverted)) {
          await this.cancelPendingRepayment(world);
        } else await this.pendingRepayment(world);
        return true;
      }
      if (this.netRepaymentInterrupted) {
        this.netRepaymentInterrupted = false; this.lastAction = "repay-recheck";
        return true;
      }
      if (await this.pendingRepayment(world)) return true;
      if (this.calendarMachine.active) {
        const recovering = this.calendarMachine.flow?.status === "pending";
        await this.calendarMachine.advance(world, day);
        if (this.calendarMachine.active || recovering || !continueAfterCalendar) return true;
      }
      return await this.resumeNetRepayment(world);
    } catch (err) {
      this.lastAction = this.netTradeUncertain ? "buy-pending" : this.netCancelUncertain ? "cancel-pending" : "repay-pending";
      this.lastError = `transaction reconciliation: ${err}`.slice(0, 200);
      (this.refinanceMachine.counters ??= {}).household_err = this.lastError;
      return true;
    }
  }

  async buyForRepayment(world, spend, minNet, repaymentTarget = null) {
    if (world.accounting !== "net") return world.households.buy(this.account, spend, { minNet });
    if (typeof world.households.balance !== "function") throw new Error("BuckNet wallet balance unavailable");
    if (typeof repaymentTarget !== "bigint" || repaymentTarget <= 0n || this.netRepaymentReserve !== null
        || this.netRepaymentTarget !== null) {
      throw new Error("buyback requires a new positive repayment target");
    }
    this.netRepaymentReserve = await world.households.balance(this.account) + 1n;
    this.netRepaymentTarget = repaymentTarget;
    this.netTradeUncertain = true;
    this.netPendingBuyHash = null;
    let r;
    try {
      r = await world.households.buy(this.account, spend, { minNet });
      if (!r || typeof r.spent !== "bigint" || typeof r.got !== "bigint" || r.spent < 0n
          || r.spent > spend || r.got < minNet) {
        throw new TransactionReceiptPending(r?.transactionHash ?? null);
      }
    }
    catch (err) {
      if (err instanceof TransactionReverted && err.receipt?.status === "reverted" && err.transactionHash) {
        this.netTradeUncertain = false; this.netRepaymentReserve = null; this.netRepaymentTarget = null;
      }
      else if (err instanceof TransactionReverted) {
        this.netPendingBuyHash = err.transactionHash ?? null;
        throw new TransactionReceiptPending(this.netPendingBuyHash, err);
      }
      else if (err instanceof TransactionReceiptPending) this.netPendingBuyHash = err.transactionHash;
      throw err;
    }
    this.marketPurchases += r.spent;
    this.netTradeUncertain = false;
    if (!r.got) { this.netRepaymentReserve = null; this.netRepaymentTarget = null; }
    return r;
  }

  async cancelPendingRepayment(world) {
    if (this.netCancelUncertain) throw new Error("cancellation outcome uncertain; reconcile receipt before canceling again");
    if (this.netPendingToken === null || !this.netPendingPrincipal || this.netPendingMinimum === null
        || this.netPendingDeadline === null || typeof world.households.cancel !== "function"
        || typeof world.households.validateCancellation !== "function") {
      throw new Error("pending repayment needs transaction reconciliation");
    }
    const safe = (this.netPendingPhase === "settlement" && this.netPendingReverted)
      || (this.netPendingPhase === "authorization" && this.netAuthorizationConfirmed);
    if (!safe) throw new Error("settlement outcome uncertain; reconcile transaction before canceling");
    const expected = [this.netPendingPrincipal, this.netPendingMinimum, this.netPendingDeadline];
    await world.households.validateCancellation(this.account, this.netPendingToken, expected);
    this.netCancelUncertain = true; this.netCancelHash = null;
    let receipt;
    try { receipt = await world.households.cancel(this.account, this.netPendingToken, expected); }
    catch (err) {
      if (err instanceof TransactionReverted && err.transactionHash && err.receipt.status === "reverted") {
        this.netCancelUncertain = false;
      } else if (err instanceof TransactionReceiptPending) this.netCancelHash = err.transactionHash ?? null;
      throw err;
    }
    const [id, principal] = [this.netPendingToken, expected[0]];
    this.clearPendingRepayment();
    this.lastError = ""; this.lastAction = "repay-canceled";
    await this.netRetirementEvent(world, "canceled", { operation: "cancel", token_id: id, principal,
      transaction_hash: receipt?.transactionHash ?? null, reason: "unsettled authorization withdrawn; target retained" });
  }

  clearPendingRepayment() {
    this.netPendingToken = null; this.netPendingPrincipal = 0n;
    this.netPendingMinimum = null; this.netPendingDeadline = null;
    this.netPendingHash = null; this.netPendingReverted = false;
    this.netPendingPhase = null; this.netAuthorizationConfirmed = false;
    this.netCancelUncertain = false; this.netCancelHash = null;
  }

  async reconcilePendingCancellation(world) {
    if (!this.netCancelUncertain || !this.netCancelHash || this.netPendingToken === null
        || typeof world.households.reconcileCancellation !== "function") {
      throw new Error("cancellation needs a known transaction hash for reconciliation");
    }
    const r = await world.households.reconcileCancellation(this.account, this.netPendingToken, this.netCancelHash);
    if (r.reverted) {
      this.netCancelUncertain = false; this.netCancelHash = null;
      this.lastError = ""; this.lastAction = "cancel-reverted";
      return;
    }
    const [id, principal, hash] = [this.netPendingToken, this.netPendingPrincipal, this.netCancelHash];
    this.clearPendingRepayment();
    this.lastError = ""; this.lastAction = "repay-canceled";
    await this.netRetirementEvent(world, "canceled", { operation: "cancel", token_id: id, principal, recovered: true,
      transaction_hash: hash, reason: "unsettled authorization withdrawn; target retained" });
  }

  async reconcilePendingBuy(world) {
    if (!this.netTradeUncertain || !this.netPendingBuyHash || typeof world.households.reconcileBuy !== "function") {
      throw new Error("buyback needs a known transaction hash for reconciliation");
    }
    const r = await world.households.reconcileBuy(this.account, this.netPendingBuyHash);
    if (r.reverted) {
      this.netTradeUncertain = false; this.netPendingBuyHash = null;
      this.netRepaymentReserve = null; this.netRepaymentTarget = null;
      this.lastError = ""; this.lastAction = "buy-reverted";
      return 0n;
    }
    this.tradeLoss += r.spent - r.got;
    this.marketPurchases += r.spent;
    this.netTradeUncertain = false; this.netPendingBuyHash = null;
    if (!r.got) { this.netRepaymentReserve = null; this.netRepaymentTarget = null; }
    this.lastError = ""; this.lastAction = "buy-reconciled";
    return r.got;
  }

  async reconcilePendingRepayment(world) {
    if (this.netPendingToken === null || !this.netPendingPrincipal || !this.netPendingHash) {
      throw new Error("repayment needs a known transaction hash for reconciliation");
    }
    if (this.netPendingPhase === "authorization") {
      if (typeof world.households.reconcileAuthorization !== "function") throw new Error("authorization reconciliation unavailable");
      const r = await world.households.reconcileAuthorization(this.account, this.netPendingToken,
        this.netPendingPrincipal, this.netPendingMinimum, this.netPendingDeadline, this.netPendingHash);
      const [id, principal, hash] = [this.netPendingToken, this.netPendingPrincipal, this.netPendingHash];
      if (r.reverted) {
        this.clearPendingRepayment();
        this.lastError = ""; this.lastAction = "authorize-reverted";
        await this.netRetirementEvent(world, "refused", { operation: "authorize", token_id: id, principal,
          transaction_hash: hash, reason: "authorization reverted; nothing was retired" });
      } else {
        this.netAuthorizationConfirmed = true;
        this.lastError = ""; this.lastAction = "authorize-reconciled";
        await this.netRetirementEvent(world, "recovered", { operation: "authorize", token_id: id, principal,
          transaction_hash: hash, reason: "authorization confirmed; no principal retired" });
      }
      return 0n;
    }
    if (typeof world.households.reconcileReduction !== "function") throw new Error("repayment reconciliation unavailable");
    const r = await world.households.reconcileReduction(this.account, this.netPendingToken,
      this.netPendingPrincipal, this.netPendingHash);
    if (r.reverted) {
      this.netPendingReverted = true;
      this.lastError = ""; this.lastAction = "repay-reverted";
      await this.netRetirementEvent(world, "refused", { operation: "reduce", token_id: this.netPendingToken,
        principal: this.netPendingPrincipal, transaction_hash: this.netPendingHash,
        reason: "settlement reverted; authorization awaits cancellation" });
      return 0n;
    }
    this.recordNetRepayment(r.principal);
    this.unwound += r.principal;
    this.clearPendingRepayment();
    this.lastError = ""; this.lastAction = "repay-reconciled";
    await this.netReductionEvent(world, r, true);
    await this.netRetirementDone(world);
    return r.principal;
  }

  // Selected-facility work on the household's existing public history.
  // PRE: any confirmed principal was already applied to the saved target.
  // POST: one append-only record with the retained target/reserve; never a
  // financial transition. Funding a target is not a reduction: only an
  // authenticated FacilityReduced receipt is recorded as "confirmed".
  async netRetirementEvent(world, status, detail = {}) {
    const m = this.refinanceMachine;
    if (!m) return; // isolated recovery fixtures have no household history
    const day = this.calendarMachine?.bound ? this.calendarMachine.day : this.lastDay;
    try {
      await m.event(world, day, status, { kind: "retirement", phase: "reduction", ...detail,
        retirement: { target: this.netRepaymentTarget, reserve: this.netRepaymentReserve } });
    } catch (err) {
      // An observation never blocks or reverses a settled transition.
      m.events.push({ schema: 1, seq: m.events.length + 1, member: this.member, decision: m.decisions, day, block: null,
        phase: "reduction", status, kind: "retirement", accounts: { unavailable: String(err).slice(0, 200) } });
    }
  }
  netReductionEvent(world, settled, recovered = false) {
    return this.netRetirementEvent(world, "confirmed", { operation: "reduce", recovered, amounts: {
      token_id: settled.tokenId ?? null, principal: settled.principal, relief_scaled: settled.reliefScaled,
      owner_cost_scaled: settled.ownerCostScaled, premium_refund_nominal: settled.premiumNominal },
      transaction_hash: settled.receipt.transactionHash, receipt_block: settled.receipt.blockNumber ?? null });
  }
  // Close the public record once no target, reserve or uncertainty remains.
  async netRetirementDone(world, reason = "target retired") {
    if (this.netRepaymentTarget === null && this.netRepaymentReserve === null && this.netPendingToken === null) {
      await this.netRetirementEvent(world, "complete", { reason });
    }
  }

  recordNetRepayment(principal) {
    if (this.netRepaymentTarget === null) return; // older diagnostic callers lack saved terms
    if (principal > this.netRepaymentTarget) throw new Error("confirmed repayment exceeds the saved target");
    this.netRepaymentTarget -= principal;
    if (!this.netRepaymentTarget) { this.netRepaymentTarget = null; this.netRepaymentReserve = null; }
  }

  async resumeNetRepayment(world) {
    if (world.accounting !== "net") return false;
    if (this.netRepaymentReserve === null && this.netRepaymentTarget === null) return false;
    if (this.netRepaymentReserve === null || typeof this.netRepaymentTarget !== "bigint" || this.netRepaymentTarget <= 0n) {
      this.lastError = "buyback target or reserve unavailable; reconcile before continuing";
      this.lastAction = "repay-pending";
      return true;
    }
    // The facilities' own principal, as Python reads it (_resume_net_repayment): the household view's
    // drawn figure marks the whole household and has no relief tolerance.
    // (A world without the credit registry -- a bare market world -- has only the household view.)
    const ids = world._credits?.get(this.account.address);
    const issued = ids === undefined ? (await world.households.read(this.account)).drawn
      : ids.length ? (await world.netCreditOps.household(world.holderAddress(this.account), ids)).issued : 0n;
    if (typeof issued !== "bigint" || issued < 0n) throw new Error("invalid current household principal");
    this.netRepaymentTarget = min(this.netRepaymentTarget, issued);
    if (!this.netRepaymentTarget) {
      this.netRepaymentTarget = null; this.netRepaymentReserve = null; this.lastAction = "pay-down";
      await this.netRetirementDone(world, "no principal remains");
      return true;
    }
    const retired = await this.retireAcquired(world, this.netRepaymentTarget, 0n);
    this.unwound += retired;
    if (!await this.pendingRepayment(world)) {
      this.lastAction = this.netRepaymentReserve !== null ? "pay-down-wait" : "pay-down";
    }
    return true;
  }

  async retireAcquired(world, target, acquired) {
    if (world.accounting !== "net") return acquired; // legacy purchase itself repays
    if (target <= 0n) return 0n;
    if (acquired <= 0n && this.netRepaymentReserve === null && this.netRepaymentTarget === null) return 0n;
    if (typeof world.households.retire !== "function") throw new Error("BuckNet facility repayment unavailable");
    if (this.netRepaymentTarget === null) {
      if (this.netRepaymentReserve !== null) throw new Error("buyback target unavailable; reconcile before continuing");
      if (acquired <= 0n) return 0n;
      this.netRepaymentTarget = target;
    } else {
      if (typeof this.netRepaymentTarget !== "bigint" || this.netRepaymentTarget <= 0n) throw new Error("invalid saved repayment target");
      if (this.netRepaymentReserve === null) throw new Error("buyback reserve unavailable; reconcile before continuing");
      target = min(target, this.netRepaymentTarget);
    }
    const r = await world.households.retire(this.account, target, acquired, this.netRepaymentReserve);
    this.netRepaymentReserve = r.reserve;
    this.recordNetRepayment(r.retired);
    if (this.netRepaymentReserve === null) this.netRepaymentTarget = null;
    if (r.status === "authorization-pending") {
      this.netPendingToken = r.blockedTokenId;
      this.netPendingPrincipal = r.pendingPrincipal ?? 0n;
      this.netPendingMinimum = r.pendingMinimumReliefScaled;
      this.netPendingDeadline = r.pendingDeadline;
      this.netPendingHash = r.pendingTransactionHash;
      this.netPendingReverted = r.pendingReverted;
      this.netPendingPhase = r.pendingPhase;
      this.netAuthorizationConfirmed = false;
    }
    for (const settled of r.settlements ?? []) await this.netReductionEvent(world, settled);
    if (!["complete", "partial"].includes(r.status)) {
      if (r.status !== "authorization-pending") this.netRepaymentInterrupted = true;
      this.lastError = `repayment ${r.status} at facility ${r.blockedTokenId}${r.error ? `: ${r.error}` : ""}`.slice(0, 200);
      // A fund/owner/quote refusal sent nothing; a retained target and its
      // protected reserve stay saved. An uncertain send keeps its exact evidence.
      if (r.status === "authorization-pending") {
        await this.netRetirementEvent(world, "pending", { operation: r.pendingPhase === "authorization" ? "authorize" : "reduce",
          token_id: r.blockedTokenId, principal: r.pendingPrincipal ?? null, transaction_hash: r.pendingTransactionHash ?? null,
          reverted: Boolean(r.pendingReverted), reason: this.lastError });
      } else if (this.netRepaymentTarget !== null) {
        await this.netRetirementEvent(world, "waiting", { operation: "reduce", token_id: r.blockedTokenId ?? null, reason: this.lastError });
      }
    } else if (r.balanceError) {
      this.netRepaymentInterrupted = true;
      this.lastError = `repayment balance unavailable: ${r.balanceError}`.slice(0, 200);
    }
    if (r.status !== "authorization-pending" && !r.balanceError
        && (this.netRepaymentTarget === null || this.netRepaymentReserve === null)) {
      await this.netRetirementDone(world, r.retired >= target ? "target retired"
        : "owned cash above the reserve is spent; the remaining target is released");
    }
    return r.retired;
  }

  async invest(world, budget) {
    const r = await world.households.invest(this, budget);
    this.investedUsd += r.spent;
    if (r.rid !== undefined) {
      this.receipts.push(r.rid); this.basketPrincipal += r.principal; this.shares += r.shares;
      this.book.set(r.rid, { principal: r.principal, shares: r.shares });
    }
    if (r.error) this.lastError = r.error;
  }

  async issue(world, state, kind, v) {
    if (world.accounting === "net") throw new Error("BuckNet household issuance is not yet integrated");
    // Reassess each decision. Preserve USDC fees and accumulated gate BUCKs before saving.
    this.fundingPending = v.go && v.buck >= 1;
    if (!v.go || v.buck < 1) return;
    const keep = kind === "invest" && ["adaptive", "basket"].includes(this.p.surplus_policy);   // borrowed to save: deposit the BUCKs
    const r = await world.households.issue(this.account, state, v, this.buffer, this.p.premium_bp, { sell: !keep });
    if (keep) {
      this.tradeLoss += r.gateSpent - r.gateGot; this.premiumPaid += r.premium;
      if (r.error) this.lastError = r.error;
      if (r.reason === "gate-wait" || r.reason === "mint-wait") this.throttled += 1;
      if (!r.kept || r.kept < E6) { this.lastAction = r.reason; return; }
      const saved = await world.households.saveBucks(this, 0n, r.kept);
      this.book_(saved.deposit);
      this.fundingPending = false;
      this.switchPaid += await world.households.pay(this.account, units(-v.parts.fixed), "household:switch");
      this.joined = true; this.deploys += 1; this.issuedInvest += r.kept; this.lastAction = kind;
      return;
    }
    this.tradeLoss += r.gateSpent - r.gateGot + r.sold - r.got;
    this.premiumPaid += r.premium;
    this.lastAction = r.reason;
    if (r.error) this.lastError = r.error;
    if (r.reason === "gate-wait" || r.reason === "mint-wait") this.throttled += 1;
    if (!r.sold) return;
    this.fundingPending = false;
    this.switchPaid += await world.households.pay(this.account, units(-v.parts.fixed), "household:switch");
    this.joined = true; this.deploys += 1;
    if (kind === "refinance") {
      const paid = await world.households.pay(this.account, min(r.got, this.mortgage), "household:retire-external");
      this.mortgage -= paid;
      this.externalPaid += paid;
      const penalty = state.at_renewal ? 0n : BigInt(Math.trunc(Number(paid) * this.p.apr * this.p.penalty_months / 12));
      this.penaltyPaid += await world.households.pay(this.account, penalty, "household:penalty");
      this.refis += 1;
    } else {
      this.issuedInvest += r.sold;
      await this.invest(world, r.got);
    }
    this.lastAction = kind;
  }

  async surplus(world, state) {
    if (world.accounting === "net" && (await this.pendingRepayment(world) || await this.resumeNetRepayment(world))) return;
    if (this.fundingPending) { this.lastAction = "fund-issue"; return; }
    const p = this.p, { ru, rb, fee } = state;
    const spare = max(0n, await world.households.cash(this.account) - this.buffer);
    if (["adaptive", "basket"].includes(p.surplus_policy)) { await this.saveOrPayDown(world, state, spare); return; }
    const action = surplusAction(p.surplus_policy, ru / rb, state.basket_usd, fee, p.retire_disc, p.issue_premium);
    if (action === "invest") await this.invest(world, spare);
    else if (action === "retire" && state.drawn > 1) {
      const budget = Math.min(whole(spare), ru * p.max_impact_bp / 20000);
      const want = p.surplus_policy === "retire" ? Math.min(state.drawn, usdcOut(budget, rb, ru, fee))
        : discountedBuyback(budget, state.drawn, ru, rb, fee, state.basket_usd, p.retire_disc);
      if (want > 1) {
        const cost = units(want * ru / ((rb - want) * (1 - fee)));
        const spend = min(units(budget), cost), ceiling = state.basket_usd * (1 - p.retire_disc);
        const minNet = world.accounting === "net" && p.surplus_policy === "discount" && ceiling > 0
          ? units(whole(spend) / ceiling) + 1n : 0n;
        const r = await this.buyForRepayment(world, spend, minNet, units(want));
        this.tradeLoss += r.spent - r.got;
        this.unwound += await this.retireAcquired(world, units(want), r.got);
        if (await this.pendingRepayment(world)) return;
      }
      await this.redeemToRetire(world);
    }
    this.lastAction = action;
  }

  // The other half of borrowing to invest: while the BUCK is cheap, redeem the oldest basket receipt (an
  // equity basket pays exits in BUCKs) and repay the lien with what comes back; the excess stays saved.
  async redeemToRetire(world, rid = this.receipts[0]) {
    if (!this.receipts.length || !this.savings || world.basketKind !== "machine") return null;
    if (world.accounting === "net") throw new Error("BuckNet household basket redemption is not yet integrated");
    const r = await world.households.redeemToRetire(this, rid);
    if (r.refused) { this.refusals += 1; return null; }
    if (!r.redeemed) return null;
    this.unwound += r.repaid;
    return r.repaid;
  }

  // Called immediately after each successful redemption: a partial claim remains retryable.
  settleReceipt(rid, principal, shares) {
    const old = this.book.get(rid);
    this.basketPrincipal += principal - old.principal; this.shares += shares - old.shares;
    if (principal || shares) this.book.set(rid, { principal, shares });
    else { this.book.delete(rid); this.receipts = this.receipts.filter((x) => x !== rid); }
  }

  // Record a BUCK deposit's receipt (the result of households.depositBuck).
  book_(r) {
    if (!r) return;
    this.refusals += r.refusals ?? 0;
    if (r.rid === undefined) return;
    this.receipts.push(r.rid); this.basketPrincipal += r.principal; this.shares += r.shares;
    this.book.set(r.rid, { principal: r.principal, shares: r.shares });
  }

  // Adaptive saving (credit_households._save_or_pay_down); the basket comparison always invests.
  // At a discount, adaptive pays down with increasing urgency, basket shares first, then spare dollars;
  // otherwise save, buying BUCKs with a share of the spare dollars that halves with the premium, and
  // depositing them in the basket.
  async saveOrPayDown(world, state, spare) {
    if (await this.pendingRepayment(world)) return;
    if (await this.resumeNetRepayment(world)) return;
    const ops = world.households, p = this.p;
    const share = p.surplus_policy === "adaptive" ? paydown(discount(state.ru / state.rb, state.basket_usd, state.fee), p) : 0;
    const drawn = (await ops.read(this.account)).drawn;
    if (share > 0 && drawn > E6) {
      const target = BigInt(Math.trunc(Number(drawn) * share));
      let repaid = 0n;
      // Only receipts that fit within what is left to pay down, smallest first.
      const principal = (rid) => (this.book.get(rid) ?? { principal: 0n }).principal;
      for (const rid of [...this.receipts].sort((a, b) => (principal(a) < principal(b) ? -1 : principal(a) > principal(b) ? 1 : 0))) {
        if (repaid >= target || principal(rid) > target - repaid) break;
        const got = await this.redeemToRetire(world, rid);
        if (got === null) break;
        repaid += got;
      }
      if (repaid < target && spare > E6) {
        const want = whole(target - repaid), { ru, rb, fee } = state;
        const cost = want < rb / 2 ? units(want * ru / ((rb - want) * (1 - fee))) : spare;
        const spend = min(spare, cost, units(ru * p.max_impact_bp / 20000));
        const minNet = world.accounting === "net" && state.basket_usd > 0
          ? units(whole(spend) / state.basket_usd) + 1n : 0n;
        const r = await this.buyForRepayment(world, spend, minNet, target - repaid);
        this.tradeLoss += r.spent - r.got;
        this.unwound += await this.retireAcquired(world, target - repaid, r.got);
        if (await this.pendingRepayment(world)) return;
      }
      this.lastAction = "pay-down";
      return;
    }
    const budget = p.surplus_policy === "adaptive"
      ? BigInt(Math.trunc(Number(spare) * saving(premium(state.ru / state.rb, state.basket_usd, state.fee), p))) : spare;
    const saved = await ops.saveBucks(this, budget);
    this.investedUsd += saved.spent; this.tradeLoss += saved.spent - saved.got;
    this.book_(saved.deposit);
    this.lastAction = "save";
  }

  // The investor holds BUCKs as money: it buys them with the dollars saved, unless they are dear; then it
  // converts those held into basket shares. At the horizon it withdraws everything.
  async investorDecision(world, day) {
    const ops = world.households;
    if (day >= this.exitDay) { this.lastAction = "exit"; await this.withdraw(world); return; }
    const st = await this.state(world, day);
    const action = investorAction(st.ru / st.rb, st.basket_usd, st.fee, this.p.issue_premium);
    if (action === "buy") {
      const cash = await ops.cash(this.account), budget = min(cash, units(st.ru * this.p.max_impact_bp / 20000));
      if (budget > E6) {
        const r = await ops.buy(this.account, budget);
        this.tradeLoss += r.spent - r.got; this.investedUsd += r.spent;
      }
    } else await this.depositBucks(world);
    this.lastAction = action;
  }

  async depositBucks(world) {
    const r = await world.households.depositBuck(this);
    this.refusals += r.refusals ?? 0;                 // refused BUCKs stay; the next decision tries again
    if (r.rid !== undefined) {
      this.receipts.push(r.rid); this.basketPrincipal += r.principal; this.shares += r.shares;
      this.book.set(r.rid, { principal: r.principal, shares: r.shares });
    }
  }

  async withdraw(world) {
    const r = await world.households.withdraw(this);
    if (r.refused) this.refusals += 1;
    this.withdrawnUsd += r.usd;
    if (!r.left && !this.receipts.length) this.exited = true;
  }

  // Sell the insured asset (household_policy and credit_households._divest): its price pays any mortgage
  // left; the basket shares are redeemed toward the lien; the rest is bought back a capped bite a day;
  // the coverage is released and the BUCKs left are sold; then the household leaves. The counterfactual
  // sells the same asset on the same day.
  async divest(world) {
    if (world.accounting === "net") throw new Error("BuckNet household asset exits are not yet integrated");
    const ops = world.households;
    this.fundingPending = false;
    if (!this.sold) {
      this.exitStage = "sell-asset";
      await world.fiatIn(this.account, this.face, { tag: "household:sale" });
      this.sold = true;
      this.hypoCash += this.face;
      const paid = min(this.hypoMortgage, this.hypoCash);
      this.hypoCash -= paid; this.hypoMortgage -= paid; this.hypoPaid += paid;
    }
    this.exitStage = "settle-mortgage";
    const paid = await ops.pay(this.account, this.mortgage, "household:retire-external");
    this.mortgage -= paid; this.externalPaid += paid;
    this.exitStage = "collect-savings";
    await ops.emptyWallet(this);    // retry if collection failed on an earlier day
    const r = await ops.divest(this);
    this.unwound += r.bought ?? 0n;
    if (r.refused) this.refusals += 1;
    if (r.done) { this.exited = true; this.exitStage = "complete"; }
  }

  get automaticReceipts() { return this.receipts.filter((id) => !this.manualSavings.has(id)); }

  async record(world, day) {
    const s = await world.households.mark(this);
    this.latestMark = s;
    const net = world.accounting === "net", basis = net ? s.basketBasis : this.basketPrincipal;
    this.usdc = s.cash;
    this.ledger.push({ day, drawn: s.drawn, limit: s.limit, jub: s.jub === null ? null : min(s.jub, s.drawn),
      mortgageOwing: this.mortgage, hypoOwing: this.hypoMortgage, banked: s.cash, hypoBanked: this.hypoCash,
      nw: s.nw, hypo: this.hypoCash + (net ? this.hypoFund : 0n) - this.hypoMortgage
        - this.hypoLivingArrears - this.hypoPremiumArrears,
      arrears: this.livingArrears + this.premiumArrears, hypoArrears: this.hypoLivingArrears + this.hypoPremiumArrears,
      externalPaid: this.externalPaid, hypoPaid: this.hypoPaid, issuedInvest: this.issuedInvest,
      insuranceAge: s.insuranceAge,
      basket: basis, basketAtRisk: basis, basketMark: s.basketMark,
      basketMarkAvailable: net || world.basketKind === "machine" && (this.shares > 0n || basis === 0n),
      basketRoi: net ? s.basketRoi : basis > 0n && this.shares > 0n && world.basketKind === "machine"
        ? Number(s.basketMark - basis) / Number(basis) : null,
      ...(net ? { markBlock: s.blockNumber, nwBuck: s.nwBuck, auxCash: s.auxCash, held: s.held, savingsHeld: s.savedBucks,
        premiumNet: s.premiumNet, reliefScaled: s.reliefScaled, reliefUnavailable: s.reliefUnavailable,
        availableReliefScaled: s.availableReliefScaled,
        reliefLiquidityLimited: s.reliefLiquidityLimited, basketShares: s.basketShares,
        machine: this.refinanceMachine.status(), calendar: this.calendarMachine.status(), statement: s.statement,
        ...(this.lifecycle ? { age: ageOn(this.p, this.arrive_day, day), stage: stage(this.p, this.arrive_day, day),
          usdFund: this.usdFund, usdFundPaid: this.usdFundPaid } : {}) } : {}),
      pending: s.pending, premiumPaid: this.premiumPaid, extPremium: this.extPremium, hypoPremium: this.hypoPremium,
      switchPaid: this.switchPaid, penaltyPaid: this.penaltyPaid, refinanceClosed: this.refinanceClosed,
      tradeLoss: this.tradeLoss, unwound: this.unwound,
      externalInterest: this.externalInterest, hypoInterest: this.hypoInterest, investedUsd: this.investedUsd,
      incomeTotal: this.incomeTotal, livingPaid: this.livingPaid, hypoLiving: this.hypoLiving,
      receipts: this.receipts.length, policy: this.p.surplus_policy, role: this.p.role,
      action: this.lastAction, issueAction: this.lastIssue, surplusAction: this.lastSurplus,
      fundingPending: this.fundingPending, exited: this.exited, withdrawnUsd: this.withdrawnUsd,
      exitStarted: this.exitStarted, exitStage: this.exitStage, exitRetries: this.exitRetries,
      exitShort: this.exitShort, released: this.released,
      wallet: s.wallet, walletBought: this.walletBought,
      refusals: this.refusals,
      error: this.lastError, decision: this.lastVerdict });
  }

  /** The main account's one-time approvals for guarded purchases and routed sales. */
  async ensureTrading(world) {
    if (this.tradingReady) return;
    await world.households.openTrading(this.account);
    this.tradingReady = true;
  }
  /** An outcome that must be reconciled before this household sends anything more. */
  netUncertain() {
    const m = this.refinanceMachine, cal = this.calendarMachine;
    return Boolean(this.netTradeUncertain || this.netCancelUncertain || this.netPendingToken !== null
      || m.flow?.status === "pending" || cal.flow?.status === "pending");
  }
  /** One day of a canonical household on the one owner dispatcher and receipt cursor
   * (credit_households._act_net): earlier evidence first (a recovered or uncertain outcome consumes
   * the turn); the calendar's bills; a leaving household's exit preempts the rest; otherwise a known
   * refused deposit before new credit, the day's credit decision, the working balance and surplus;
   * then a few turns of known progress. An unexpected fault is recorded and counted; a
   * NotImplementedError-like migration gate stays fatal. */
  async actNet(world, day, ctr) {
    if (await this.recoverPendingOperations(world, day)) return;
    const m = this.refinanceMachine, cal = this.calendarMachine;
    await cal.prepare(world, day);                   // bind on arrival; accrue; schedule a payday's bills
    if (!cal.active && !m.active && !m.settlementDue && !m.surplusDue && this.netRepaymentTarget === null
        && this.netRepaymentReserve === null && !this.netTradeUncertain && !this.netCancelUncertain
        && this.netPendingToken === null && !this.netRepaymentInterrupted && !this.exitDue(day) && !this.drawdownPending(day)
        && day < Math.min(this.nextDecision, this.nextSurplus, this.nextWallet)) return;
    try {
      await this.ensureTrading(world);
      if (this.exitDue(day)) {
        for (let turn = 0; turn < ACT_TURNS; turn++) if (!await this.advanceNetExit(world, day, ctr) || this.netUncertain()) break;
        return;
      }
      const steps = this.investor ? [(w, dd, c) => this.advanceNetInvestor(w, dd, c)] : [
        ...(this.lifecycle ? [(w, dd, c) => this.advanceNetDrawdown(w, dd, c)] : []),
        ...(m.surplusDue ? [(w, dd, c) => this.advanceNetSurplus(w, dd, c)] : []),
        this.p.role === "debtor" && (this.mortgage || m.settlementDue)
          ? (w, dd, c) => this.advanceNetRefinancing(w, dd, c) : (w, dd, c) => this.advanceNetInvestment(w, dd, c),
        (w, dd, c) => this.advanceNetWallet(w, dd, c), (w, dd, c) => this.advanceNetSurplus(w, dd, c)];
      for (const step of steps) {
        await step(world, day, ctr);
        if (this.netUncertain()) return;
      }
      for (let turn = 0; turn < ACT_TURNS; turn++) {
        if (!(m.active || cal.active || this.netRepaymentTarget !== null) || this.netUncertain()) break;
        if (!await this.recoverPendingOperations(world, day, { continueAfterCalendar: true })) break;
      }
    } catch (err) {
      if (err?.name === "NotImplementedError") throw err;
      // Each component saved its own evidence before sending; record, count, and try again tomorrow.
      this.netDispatching = false;
      this.lastAction = "act-unavailable"; this.lastError = String(err).slice(0, 200);
      ctr.household_err = this.lastError; ctr.household_faults = (ctr.household_faults ?? 0) + 1;
      await m.event(world, day, "unavailable", { kind: "act", phase: "dispatch", reason: this.lastError });
    }
  }

  async act(world, day, tick) {
    if (tick || day < this.arrive_day || this.exited) return;
    if (world.accounting === "net") {
      // A recovered or uncertain outcome consumes the day, before anything is read or recorded (as before).
      const ctr = this.refinanceMachine.counters ??= {};
      await this.actNet(world, day, ctr);
      if (!world.householdCloseMarks) await this.record(world, day);
      return;
    }
    if (await this.recoverPendingOperations(world, day)) return;
    if (!this.started) {
      const cash = units((this.investor ? this.p.invest_cash_k : this.p.cash_k) * 1000);
      await world.fiatIn(this.account, cash, { tag: "household:starting-cash" });
      this.hypoCash = cash; this.started = true;
    }
    await this.advance(world, day);
    if (this.divestDay !== null && day >= this.divestDay) {
      // Selling the asset is worked every day until the lien is cleared and the household leaves.
      this.lastError = ""; this.lastAction = "divest";
      this.exitStarted ??= day;
      try { await this.divest(world); } catch (e) { this.lastError = `${this.exitStage}: ${e}`.slice(0, 200); }
    } else if (day >= this.nextDecision) {
      this.nextDecision += (Math.floor((day - this.nextDecision) / this.p.decision_days) + 1) * this.p.decision_days;
      this.lastError = "";
      if (this.investor) {
        try { await this.investorDecision(world, day); } catch (e) { this.lastError = String(e).slice(0, 200); }
      } else try {
        const state = await this.state(world, day), [kind, verdict] = issuance(state, this.p);
        this.lastVerdict = verdict;
        this.lastAction = verdict.go ? kind : "declined";
        await this.issue(world, state, kind, verdict);
        this.lastIssue = this.lastAction;
        await this.surplus(world, await this.state(world, day));
        this.lastSurplus = this.lastAction;
        if (this.savings) await this.invest(world, 0n);
      } catch (e) { this.lastError = String(e).slice(0, 200); }
    }
    await this.record(world, day);
  }
}

export class CreditSaverAgent extends CreditHouseholdAgent {
  constructor(opts) { super({ ...opts, settings: { ...opts.settings, role: "saver" } }); }
}

export class HouseholdInvestorAgent extends CreditHouseholdAgent {
  constructor(opts) { super({ ...opts, settings: { ...opts.settings, role: "investor" } }); }
}

const ROLE_CLASSES = { debtor: CreditHouseholdAgent, saver: CreditSaverAgent, investor: HouseholdInvestorAgent };

// A population whose households arrive while the world runs (household_policy.arrivals_step). At each
// day's tick 0 it reads the basket's price in BUCKs, adds the arrivals, then lets every member act.
// Population settings (POPULATION, or the older initial / arrival_rate / saver_share) are top-level
// options; `settings` go to every member. Numbered members keep their <population>/<role>/<k> names.
// Named opening members use named-<id> in place of the number.
export class HouseholdPopulationAgent {
  constructor({ makeAccount, seed = 0xA1BC, population: pop = 0, days = 1827, settings = {}, openingDebtor, ...given }) {
    Object.assign(this, { makeAccount, seed, name: String(pop), days, settings, openingDebtor });
    this.pop = population(given, { featured: Boolean(openingDebtor) });
    this.state = arrivalState(seed, this.name);
    this.members = [];
    this.opened = false;
  }
  async setup(world) { this.world = world; }
  async arrive(world, role, k, day, { openingMember, featured, lifeStage = role === "debtor" ? "young" : "middle" } = {}) {
    let settings = this.settings;
    if (this.members.length >= this.pop.max_members) throw new Error("household arrivals exceed max_members; raise the bound or lower the rates");
    const member = `${this.name}/${role}/${k}`;
    const pop = this.pop;
    if (pop.lifecycle && !openingMember) {
      settings = { ...settings, age: pop[`${lifeStage}_age`] };
      if (lifeStage === "retired") Object.assign(settings, { invest_cash_k: pop.retiree_cash_k, invest_income_k: 0 });
    }
    const customHome = featured && (Object.hasOwn(featured, "home_k") || Object.hasOwn(featured, "mortgage_cap_k"));
    if (role === "debtor" && pop.mortgage_supply_share > 0 && !openingMember && !customHome) {
      const supply = await world.session.call(world.buck, "totalIssued");
      settings = { ...settings, mortgage_cap_k: Math.max(pop.mortgage_floor_k, pop.mortgage_supply_share * Number(supply) / 1e9) };
    }
    if (openingMember || featured) settings = { ...settings, ...(openingMember?.settings ?? featured), role };
    const agent = new ROLE_CLASSES[role]({ account: this.makeAccount(member), seed: this.seed, member,
      arrive_day: day, settings, openingMember });
    await agent.setup(world);
    this.members.push(agent);
    return agent;
  }
  async morning(world, day) {
    this.day = day;
    if (!this.opened) {
      this.opened = true;
      if (this.openingDebtor) {
        this.featured = await this.arrive(world, "debtor", "featured", day, { featured: this.openingDebtor });
      }
      for (const openingMember of this.pop.opening_members) {
        await this.arrive(world, openingMember.role, `named-${openingMember.id}`, day, { openingMember });
      }
      for (const role of ROLES) for (let k = 0; k < this.pop[`initial_${role}s`]; k++) await this.arrive(world, role, k, day);
      for (let k = 0; k < this.pop.initial_retirees; k++) {
        await this.arrive(world, "investor", `r${k}`, day, { lifeStage: "retired" });
      }
    }
    // An unreadable price leaves the average where it was; an unreadable K leaves the issuers' pace at
    // its reference (credit_households.HouseholdPopulationAgent.day_start).
    let bvib = null, kNow = null;
    if (day >= this.pop.settle_days) {
      try { bvib = Number(await world.bvib()) / 1e18; } catch { bvib = null; }
    }
    try { kNow = Number(await world.K()) / 1e18; } catch { kNow = null; }
    const pop = this.pop.young_rate ? { ...this.pop, debtor_rate: this.pop.debtor_rate
      + this.pop.young_rate * this.members.reduce((n, a) => n + (a.started && !a.exited ? a.represented ?? 1 : 0), 0) } : this.pop;
    for (const [role, k] of arrivalsStep(this.state, this.seed, this.name, day, this.days, bvib, kNow, pop)) {
      await this.arrive(world, role, this.pop[`initial_${role}s`] + k, day);
    }
  }
  async act(world, day, tick) {
    if (!tick) await this.morning(world, day);
    for (const a of this.members) await a.act(world, day, tick);
  }
  get summary() {
    const out = { average: this.state.average, gap: this.state.gap, multiplier: { ...this.state.multiplier } };
    for (const role of ROLES) {
      const mine = this.members.filter((a) => a.p.role === role);
      out[role] = { arrived: mine.length, active: mine.filter((a) => a.started && !a.exited).length,
                    exited: mine.filter((a) => a.exited).length };
    }
    if (this.pop.lifecycle) {
      out.stages = { young: 0, middle: 0, retired: 0 };
      for (const a of this.members) {
        if (!a.started || a.exited) continue;
        const age = a.represented === undefined ? null : ageOn(a.p, a.arrive_day, this.day);
        let group = "middle";
        if (age !== null) {
          if (age >= a.p.retire_age) group = "retired";
          else if (age < this.pop.middle_age[0]) group = "young";
        } else if (a.p.role === "debtor") group = "young";
        else if (a.investor && stage(a.p, a.arrive_day, this.day) === "retired") group = "retired";
        out.stages[group] += 1;
      }
    }
    return out;
  }
  get ledger() { return this.members.map((a) => ({ member: a.member, arrive_day: a.arrive_day, rows: a.ledger })); }
}
