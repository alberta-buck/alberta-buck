// The savings sandbox's world, run in the visitor's tab (doc/review/bucknet-economy-implementation.org,
// "The savings world in the tab"): eqworld's basket machine with economy.toml's cast -- the whales
// pinning the TOKEN/USDC pools to the reference walks, the parity arbitrageur, the wheel and PID
// keepers, a shock agent and the household population -- run a day at a time. Each day's frame has
// the fields the savings page reads from the Python server's lite frames (alberta_buck/sim/server.py,
// snapshot.py; core/js/sandbox/src/savings/model.js row()), so the page draws either world alike.
//
// One class for Node and the browser: the caller supplies the session, the identity kernel, the
// artifacts and the Universal Router's artifact. The session must be webevm with senderMode
// "trusted": the world enrolls a visitor as the Python server does, acting as the visitor's address
// (evm_sendRawTransactionAs) to register its identity and approve the basket; the visitor's own
// transactions arrive signed (eth_sendRawTransaction) and are recovered as usual.

import { encodeFunctionData, parseUnits } from "viem";
import { generatePrivateKey, privateKeyToAccount, toAccount } from "viem/accounts";

import { trimHistory } from "../webevm.js";
import { DAY, DEPLOY_DEFAULTS, fundAccount, onboard } from "../buckworld.js";
import { buildEquilibriumWorld, DayClock, PidKeeper, WheelKeeper } from "./eqworld.js";
import { PinWhale } from "../agents/whale.js";
import { ParityArb } from "../agents/arb.js";
import { HouseholdPopulationAgent } from "../agents/credit-household.js";
import { POPULATION as HOUSEHOLD_POPULATION } from "../agents/household-policy.js";
import { OpeningDepositor } from "./savings-depositor.js";
import { DEFAULT_DEPOSITOR_USDC, borrowerSettings, SAVINGS_BORROWERS, SAVINGS_POPULATION as POPULATION } from "./savings-presets.js";
import { readHouseholdWallet, actOnHouseholdWallet } from "./savings-household-wallet.js";
import { savingsPriceTape } from "./savings-prices.js";
import { rebalanceFills } from "./savings-rebalances.js";
import { receiptReader } from "./savings-receipts.js";
import { readSupplyBreakdown, readSupplyPools } from "./savings-supply.js";
import { applyLiveSettings, readLiveSettings } from "./live-settings.js";
import { KAnchorKeeper } from "../agents/k-anchor.js";
import { SleeveParityKeeper } from "../agents/sleeve-parity.js";
import { OwnerCohorts, ownerCohortSettings } from "../agents/owner-cohorts.js";
import { CommunityLiquidity } from "../agents/community-liquidity.js";
import { BootstrapExit, bootstrapExitSettings } from "./bootstrap-exit.js";
import { OperatingEconomy, operatingSettings } from "../agents/operating-economy.js";
import { LegacyPropertyOwner, operatingOwnerReservePct } from "../agents/operating-owner.js";

const E6 = 10n ** 6n;
const HISTORY_DAYS = 7;       // blocks, receipts and logs older than this are dropped weekly
const E18 = 10n ** 18n;

/** The savings world's node (webevmSession's nodeOptions): the world acts as a visitor it enrolls
 *  (trusted sends), and gas is free, as on the Python server's pyrevm chain: the page's wallet signs
 *  legacy transactions at gas price 0 and holds no ETH. */
// Match pyrevm_backend.GENESIS_TS. Wall-clock genesis shifts fee accrual and sample boundaries
// even when the commodity tape and the population seed are identical.
export const SAVINGS_NODE_OPTIONS = { genesisTimestamp: 1_700_000_000n,
                                      senderMode: "trusted", baseFeePerGas: 0n, gasPrice: 0n,
                                      maxPriorityFeePerGas: 0n };

// economy.toml's population ([agents.HouseholdPopulationAgent]), scaled down by default: a tab
// carries tens of households a day at an interactive pace (plan step S5 measures it). The page's
// own settings (agents.HouseholdPopulationAgent.<key>) override these.
export { POPULATION };
export const HOUSEHOLD_SETTINGS = {
  surplus_policy: "adaptive", divest_rate: 0.1, money_months: 1.0, adopt_start: 0.1, adopt_years: 1.0,
  carry_utilization: 0.3,
  // BUCK credit carries its modeled insurance. Mortgage prepayments assume a no-fee window.
  switch_k: 0, penalty_months: 0,
};
const POPULATION_KEYS = new Set(Object.keys(HOUSEHOLD_POPULATION));
/** Ticks a simulated day (scenario.ticks_per_day): the whales re-pin each TOKEN/USDC pool to its
 *  reference price at every tick and the arbitrageur and the wheel act every tick, so the pools
 *  track their commodities through the day (economy.toml runs 2; a tab's default is 4). */
export const TICKS_PER_DAY = 4;

/** A reference walk's price at day d and tick k of `ticks`: geometric between its days. */
function priceAt(feed, d, k, ticks) {
  const index = d % feed.length;
  const p0 = feed[index];
  if (!k) return p0;
  const p1 = feed[Math.min(index + 1, feed.length - 1)];
  return BigInt(Math.round(Number(p0) * (Number(p1) / Number(p0)) ** (k / ticks)));
}

// The household aggregate's money fields: the Python snapshot's (_households) names, from each
// member's latest ledger row (credit-household.js record()).
const MONEY = {
  nw: "nw", hypo: "hypo", mortgage: "mortgageOwing", hypo_mortgage: "hypoOwing", cash: "banked",
  hypo_cash: "hypoBanked", drawn: "drawn", basket: "basket", basket_mark: "basketMark",
  basket_at_risk: "basketAtRisk", pending_usd: "pending", invested_usd: "investedUsd",
  issued_invest: "issuedInvest", unwound: "unwound", external_interest: "externalInterest",
  hypo_interest: "hypoInterest", external_paid: "externalPaid", hypo_paid: "hypoPaid",
  arrears: "arrears", hypo_arrears: "hypoArrears",
};
const big = (v) => (v === null || v === undefined ? 0n : BigInt(v));

/** A shock: `usd` of buying or selling pressure on the BUCK, over `days`, from the next day. */
export class ShockAgent {
  constructor() {
    this.account = privateKeyToAccount(generatePrivateKey());
    this.shocks = [];
    this.boughtUsd = 0;
    this.soldUsd = 0;
  }
  async setup(world) { await fundAccount(world, this.account.address); }
  arm(side, usd, days = 1) {
    const n = Math.max(1, Math.floor(Number(days) || 1));
    this.shocks.push({ side: side === "buy" ? "buy" : "sell", perDay: Number(usd) / n, daysLeft: n });
  }
  get active() { return this.shocks.filter((s) => s.daysLeft > 0).length; }
  async act(world, day, tick) {
    if (tick !== 0) return;
    for (const s of this.shocks) {
      if (s.daysLeft <= 0) continue;
      s.daysLeft -= 1;
      const amount = BigInt(Math.round(s.perDay * 1e6));
      try {
        const holder = await world.proxyFor(this.account);
        if (s.side === "buy") {
          await world.fiatIn(this.account, amount, { tag: "shock:usdc" });
          const received = await world.buyBuck(amount, this.account, { tag: `shock:buy:d${day}` });
          if (received > 0n) this.boughtUsd += Number(amount) / 1e6;
        } else {
          const held = await world.session.call(world.buck, "balanceOf", [holder.address]);
          if (held < amount) {
            const spendable = (amount - held) * 105n / 100n + 1n;
            const k = await world.K();
            // K scales the credit face. Allow headroom for a refreshed K at mint time.
            const face = spendable * 2n * E18 / k;
            await world.pledge(this.account, face, { spendable, tag: `shock:pledge:d${day}` });
          }
          const received = await world.sellBuck(amount, this.account, { tag: `shock:sell:d${day}` });
          if (received > 0n) this.soldUsd += Number(received) / 1e6;
        }
      } catch { /* a refused leg records no volume for this day */ }
    }
  }
}

/**
 * Accounts the world acts as without their keys: a raw transaction signed for one of them (with a
 * throwaway key) is sent with evm_sendRawTransactionAs, as that address. Installed on the session's
 * node once; every other request passes through.
 */
export function installActAs(session) {
  const node = session.webevm;
  if (!node) throw new Error("the savings world needs a webevm session");
  if (node.actAs) return node.actAs;
  const request = node.request.bind(node);
  const pending = new Map();                 // raw tx -> the address it is sent as
  node.request = (args) => {
    if (args?.method === "eth_sendRawTransaction" && pending.has(args.params?.[0])) {
      const from = pending.get(args.params[0]);
      pending.delete(args.params[0]);
      return request({ method: "evm_sendRawTransactionAs", params: [args.params[0], from] });
    }
    return request(args);
  };
  const signer = privateKeyToAccount(generatePrivateKey());
  node.actAs = (address) => toAccount({
    address,
    async signTransaction(tx, opts) {
      const raw = await signer.signTransaction(tx, opts);
      pending.set(raw, address);
      return raw;
    },
    async signMessage() { throw new Error("the world signs no messages as a visitor"); },
    async signTypedData() { throw new Error("the world signs no typed data as a visitor"); },
  });
  return node.actAs;
}

export class SavingsWorld {
  /**
   * @param deps.session    a webevm Session (senderMode "trusted")
   * @param deps.identity   the buck-identity kernel API
   * @param deps.artifacts  (name) => {abi, bytecode}
   * @param deps.urArtifact the UniversalRouter artifact
   * @param deps.sets       the page's settings: agents.HouseholdPopulationAgent.<key>,
   *                        scenario.seed, scenario.ticks_per_day, scenario.prices, scenario.borrower,
   *                        machine.rebalance_mode, deploy.k0
   * @param deps.days      population scheduling horizon, 3650 for an interactive world
   * @param deps.bootstrapDeposits ordered TOKEN endowments supplied by a paired replay
   * @param deps.prices     the economy's TOKENs and price paths (alberta_buck.sim.savings_prices:
   *                        {tokens, series: {history, revert}, start}); without them, eqworld's
   *                        own TOKENs on seeded walks
   */
  constructor({ session, identity, artifacts, urArtifact, sets = {}, rng, prices = null, days = 3650, bootstrapDeposits }) {
    Object.assign(this, { session, identity, artifacts, urArtifact, rng, prices, days, bootstrapDeposits });
    this.priceMode = sets["scenario.prices"] ?? (prices ? "history" : "walk");
    if ((prices && this.priceMode !== "sine" && !Object.hasOwn(prices.series, this.priceMode))
        || (!prices && this.priceMode !== "walk")) {
      throw new Error(`Price tape unavailable: ${this.priceMode}`);
    }
    const borrower = sets["scenario.borrower"] ?? "custom";
    if (borrower && !Object.hasOwn(SAVINGS_BORROWERS, borrower)) throw new Error(`Unknown borrower preset: ${borrower}`);
    this.borrower = borrower;
    this.openingDebtor = borrower ? { ...borrowerSettings(borrower, sets["scenario.custom_borrower"]),
      pay_day: 1, divest_rate: 0 } : null;
    this.rebalanceMode = sets["machine.rebalance_mode"] ?? "motion";
    this.seniorLiens = [true, "true"].includes(sets["scenario.senior_liens"]);
    this.openingK = sets["deploy.k0"];
    const lendingEnabled = sets["machine.lending_enabled"] ?? false;
    if (![true, false, "true", "false"].includes(lendingEnabled)) {
      throw new Error("machine.lending_enabled must be true or false");
    }
    this.lending = lendingEnabled === true || lendingEnabled === "true" ? Object.fromEntries(Object.entries(sets)
      .filter(([key]) => /^machine\.(?:lending_.*_bp|lend_cap_bp|idle_floor_bp|amm_cap_bp)$/.test(key))
      .map(([key, value]) => [key.slice("machine.".length), value])) : null;
    const accumulationEnabled = sets["machine.accumulation_enabled"] ?? false;
    if (![true, false, "true", "false"].includes(accumulationEnabled)) {
      throw new Error("machine.accumulation_enabled must be true or false");
    }
    this.accumulation = accumulationEnabled === true || accumulationEnabled === "true";
    const protectedCore = sets["machine.protected_core"] ?? false;
    if (![true, false, "true", "false"].includes(protectedCore)) {
      throw new Error("machine.protected_core must be true or false");
    }
    this.protectedCore = protectedCore === true || protectedCore === "true";
    const reserve = sets["scenario.opening_depositor_usdc"] ?? DEFAULT_DEPOSITOR_USDC;
    if (!Number.isSafeInteger(reserve) || reserve < 0) throw new Error("Opening depositor reserve must be whole nonnegative USDC");
    this.depositorReserve = BigInt(reserve) * E6;
    const opening = sets["scenario.basket_opening_buck"];
    if (opening !== undefined) {
      if (!Number.isSafeInteger(opening) || opening <= 0) {
        throw new Error("Opening basket deposit must be a positive whole number of BUCK");
      }
      if (this.protectedCore || bootstrapDeposits) {
        throw new Error("Opening basket deposit applies only to ordinary weighted TOKEN deposits");
      }
      this.basketOpeningBuck = BigInt(opening) * 1_000_000n;
    }
    const flag = (key, fallback) => {
      const value = sets[key] ?? fallback;
      if (![true, false, "true", "false"].includes(value)) throw new Error(`${key} must be true or false`);
      return String(value) === "true";
    };
    this.sleeveParity = flag("machine.sleeve_parity", false);
    const wholeDays = (key) => {
      const value = sets[key];
      if (value === undefined) return null;
      if (!Number.isSafeInteger(value) || value < 0 || value > 36_500) throw new Error(`${key} must be a whole number of days`);
      return value;
    };
    this.anchorDays = wholeDays("machine.k_anchor_days");
    this.leakDays = wholeDays("machine.k_leak_days");
    this.pairTrading = flag("machine.pair_trading", true);
    if (this.sleeveParity && !this.accumulation) throw new Error("machine.sleeve_parity needs the accumulation sleeve");
    this.sleeveWarmup = Number(sets["machine.sleeve_warmup_days"] ?? 60);
    if (![60, 365].includes(this.sleeveWarmup)) throw new Error("Choose a 60 or 365 day sleeve warmup");
    this.day = 0;
    this.seed = Number(sets["scenario.seed"] ?? 41404) || 41404;
    this.priceTape = prices ? savingsPriceTape(prices, this.priceMode, sets, this.seed) : null;
    this.priceDays = this.priceTape?.[0].length ?? null;
    this.startDate = ["three-phase", "sine"].includes(this.priceMode) ? null : prices?.starts?.[this.priceMode] ?? prices?.start ?? null;
    this.priceChangeDay = null;
    const ticks = Math.floor(Number(sets["scenario.ticks_per_day"] ?? TICKS_PER_DAY));
    this.ticksPerDay = Number.isSafeInteger(ticks) && ticks >= 1 && ticks <= 48 ? ticks : TICKS_PER_DAY;
    this.population = { ...POPULATION };
    this.settings = { ...HOUSEHOLD_SETTINGS };
    for (const [key, value] of Object.entries(sets)) {
      const m = key.match(/^agents\.HouseholdPopulationAgent\.(\w+)$/);
      if (!m || value === undefined || value === "") continue;
      const v = typeof value !== "string" ? value : Number.isFinite(Number(value)) ? Number(value) : value;
      if (POPULATION_KEYS.has(m[1])) this.population[m[1]] = v;
      else this.settings[m[1]] = v;
    }
    this.operatingSettings = operatingSettings(sets, this.population);
    this.ownerReservePct = operatingOwnerReservePct(sets);
    if (this.ownerReservePct && !this.operatingSettings?.matureOpening) {
      throw new Error("A property owner retirement reserve requires a funded mature opening");
    }
    this.ownerSettings = ownerCohortSettings(sets);
    this.exitSettings = bootstrapExitSettings(sets);
    if ((this.ownerSettings || this.exitSettings) && !this.operatingSettings?.matureOpening) {
      throw new Error("Owner cohorts and the bootstrap exit require a funded mature opening");
    }
    if (this.ownerSettings && this.ownerReservePct) throw new Error("Choose owner cohorts or an opening owner reserve");
    if (this.exitSettings && this.protectedCore) throw new Error("The bootstrap exit applies to ordinary opening deposits");
    this.liquidityDays = sets["scenario.liquidity_wage_days"] ?? 0;
    if (!Number.isSafeInteger(this.liquidityDays) || this.liquidityDays < 0 || this.liquidityDays > 365) {
      throw new Error("scenario.liquidity_wage_days must be a whole number from 0 to 365");
    }
    if (this.liquidityDays && !this.exitSettings) throw new Error("Community liquidity follows the bootstrap exit");
    const liquidity = sets["scenario.liquidity_buck"];
    if (liquidity !== undefined) {
      if (!Number.isSafeInteger(liquidity) || liquidity < 100_000) throw new Error("Opening BUCK/USDC liquidity must be at least 100,000 BUCK");
      this.liquidityBuck = BigInt(liquidity) * E6;
    }
    this.enrolled = new Map();
    this.liveChanges = [];
    this.dayBlocks = [];
  }

  async boot({ beforeFirstDeposit, deployment, firstTickTimestamp } = {}) {
    let params = deployment?.params;
    if (this.openingK !== undefined) {
      const { kmin, kmax } = { ...DEPLOY_DEFAULTS, ...params };
      const value = (typeof this.openingK === "number" ||
        (typeof this.openingK === "string" && this.openingK.trim())) ? Number(this.openingK) : NaN;
      if (!Number.isFinite(value) || value < Number(kmin) / 1e18 || value > Number(kmax) / 1e18) {
        throw new Error(`Starting K must be between ${Number(kmin) / 1e18} and ${Number(kmax) / 1e18}`);
      }
      params = { ...params, k0: parseUnits(String(value), 18) };
    }
    this.actAs = installActAs(this.session);
    let given = {};
    if (this.prices) {
      const feeds = this.priceTape.map((row) => row.map((p) => BigInt(p)));
      given = { feeds, tokens: this.prices.tokens.map((t, i) => ({ ...t, p0: feeds[i][0] })) };
    }
    const w = this.world = await buildEquilibriumWorld(this.session, this.artifacts, {
      identity: this.identity, urArtifact: this.urArtifact, rng: this.rng, basket: "machine",
      basketOpeningBuck: this.basketOpeningBuck, ...(this.liquidityBuck ? { targetBuckLp: this.liquidityBuck } : {}),
      feedSeed: this.seed, bootstrapDeposits: this.bootstrapDeposits, beforeFirstDeposit,
      turnSeconds: Math.floor(DAY / this.ticksPerDay), withDesk: true, rebalanceMode: this.rebalanceMode,
      lending: this.lending,
      ...(this.pairTrading ? {} : { pairTrading: false }),
      accumulation: this.accumulation, protectedCore: this.protectedCore, sleeveWarmup: this.sleeveWarmup,
      ...deployment, params, ...given });
    if (firstTickTimestamp !== undefined) w.householdEpoch = firstTickTimestamp;
    if (this.leakDays !== null) await this.session.send(w.kctrl, "setLeak", [BigInt(this.leakDays) * BigInt(DAY)], { tag: "kctrl:leak" });
    w.seniorLiens = this.seniorLiens;
    w.householdCloseMarks = true;
    const T = this.ticksPerDay;
    const arb = new ParityArb({ everyTick: true });
    this.shock = new ShockAgent();
    this.pop = new HouseholdPopulationAgent({ makeAccount: () => privateKeyToAccount(generatePrivateKey()),
      seed: this.seed, days: this.days, settings: this.settings, ...this.population,
      openingDebtor: this.openingDebtor });
    this.cast = [
      new DayClock({ ticksPerDay: T }),
      ...w.tokens.map((t, i) => new PinWhale({ simlp: w.simlp, pool: t.poolUsdc, token: t.erc20.address,
        tokenDec: t.dec, quote: w.usdc.address, everyTick: true,
        refPrice: (d, k = 0) => priceAt(w.feeds[i], d, k, T) })),
      arb,
      ...(this.sleeveParity ? [new SleeveParityKeeper()] : []),
      // The wheel turned to completion every tick, after the whales' forcing: the arbitrage it opened
      // and the basket's responses are taken before the tick ends.
      this.keeper = new WheelKeeper({ arb, complete: true }),
      new PidKeeper(),
      ...(this.anchorDays ? [new KAnchorKeeper(this.anchorDays)] : []),
      this.shock,
      this.pop,
    ];
    for (const a of this.cast) if (a.setup) await a.setup(w);
    this.operatingEconomy = null;
    this.propertyOwner = null;
    if (this.operatingSettings?.matureOpening) {
      await this.setupOperatingEconomy();
      const { settlement } = await this.operatingEconomy.setupMatureOpening(w);
      if (this.ownerReservePct && settlement.issuer) {
        this.propertyOwner = new LegacyPropertyOwner(settlement, this.ownerReservePct);
      }
    }
    this.depositor = w.basketOpeningBuck == null ? null : new OpeningDepositor(this.depositorReserve);
    this.owners = this.ownerSettings ? new OwnerCohorts(this.ownerSettings, this.seed) : null;
    this.bootstrapExit = this.exitSettings ? new BootstrapExit(this.exitSettings, this.owners?.lender) : null;
    if (this.owners) await this.owners.setup(w, this.operatingEconomy);
    // Citizens take over the opening position, then may add to it.
    this.liquidity = this.bootstrapExit ? new CommunityLiquidity(this.liquidityDays) : null;
    if (this.liquidity) {
      await this.liquidity.setup(w, this.operatingEconomy);
      await this.bootstrapExit.setup(w, this.operatingEconomy);
    }
    this.frames = [];
    this.holdBasis = null;
    return this.cast.length;
  }

  async setupOperatingEconomy() {
    // The featured wallet is created by the first morning. Count its configured
    // borrower even when settling the opening books before that first tick.
    const settings = this.pop.pop;
    const named = settings.opening_members.reduce((count, member) =>
      count + (member.role === "saver" ? 0 : member.represented), 0);
    const opening = settings.initial_investors + settings.initial_debtors
      + settings.initial_retirees + named + Number(Boolean(this.pop.openingDebtor));
    this.operatingEconomy = new OperatingEconomy(this.operatingSettings, opening);
    await this.operatingEconomy.setup(this.world, this.artifacts);
  }

  /** One simulated day: act on each tick, then mark household books at the close. */
  async step(onTick, { sampleBasket = false } = {}) {
    const w = this.world, d = this.day;
    const fills = [], basketSamples = [];
    for (let k = 0; k < this.ticksPerDay; k++) {
      for (const a of this.cast) await a.act(w, d, k);
      if (!k && this.operatingSettings && d >= this.operatingSettings.startDay) {
        if (!this.operatingEconomy) await this.setupOperatingEconomy();
        await this.operatingEconomy.act(w, d, k);
        if (this.propertyOwner && d > 0) await this.propertyOwner.step(w, d);
      }
      if (!k) {
        await this.owners?.act(w, d);
        await this.bootstrapExit?.step(w, d, this.depositor);
        if (this.liquidity && d > this.exitSettings.exit_start + this.exitSettings.exit_days) await this.liquidity.step(w);
        await this.depositor?.step(w, d);
      }
      fills.push(...rebalanceFills(w, d, k));
      if (sampleBasket) basketSamples.push(String(await w.bvib()));
      onTick?.(d + k / this.ticksPerDay);
    }
    for (const member of this.pop.members) await member.record(w, d);
    const frame = await this.frame(d);
    if (sampleBasket) frame.basket_samples = basketSamples;
    frame.rebalance_fills = fills;
    this.frames.push(frame);
    this.day += 1;
    this.dayBlocks.push(Number(await w.session.client.getBlockNumber()));
    if (this.day % HISTORY_DAYS === 0) await trimHistory(this.session, this.dayBlocks.at(-1 - HISTORY_DAYS) ?? 0);
    return frame;
  }

  /** Change what agents want from the next day on. See live-settings.js. */
  tune(sets) {
    const changes = applyLiveSettings(this, sets);
    this.liveChanges.push(...changes);
    return changes;
  }

  /** Replace future returns at a day boundary. The first unwritten close was
   *  already the endpoint of the previous day's interpolation, so keep it. */
  changePriceRegime(sets) {
    const anchor = this.day;
    if (!this.priceTape || anchor + 1 >= this.priceDays) throw new Error("There are no remaining prices to replace");
    const mode = sets?.["scenario.prices"] ?? "history";
    const candidate = savingsPriceTape(this.prices, mode, sets ?? {}, this.seed, anchor + 1);
    if (candidate[0].length !== this.priceDays) throw new Error("The new regime must cover the remaining price horizon");
    const tape = this.priceTape.map((feed, i) => {
      const next = candidate[i];
      const scale = feed[anchor] / next[anchor];
      return feed.slice(0, anchor + 1).concat(next.slice(anchor + 1, this.priceDays)
        .map((price) => Math.max(1, Math.round(price * scale))));
    });
    // The world's market helpers retain the feed array from deployment.
    this.world.feeds.splice(0, tape.length, ...tape.map((feed) => feed.map((price) => BigInt(price))));
    this.priceTape = tape;
    this.priceMode = mode;
    this.priceChangeDay = anchor + 1;
  }

  /** The day's frame, in the snapshot's units (alberta_buck/sim/snapshot.py). */
  async frame(day) {
    const w = this.world, s = this.session, b = w.basket;
    const n = w.tokens.length;
    const [K, bvib, spotUB, supply] = await Promise.all([w.K(), w.bvib(), w.spotUB(),
      s.call(w.buck, "totalSupply")]);
    const spotUsdc = await Promise.all(w.tokens.map((_, i) => w.spotUsd(i)));
    const spotBuck = await Promise.all(w.tokens.map((_, i) => w.spotBuck(i)));
    const refUsd = w.tokens.map((_, i) => Number(w.feeds[i][day % w.feeds[i].length]));
    const frame = {
      day, buckK: String(K), basketVal: String(bvib), buck_usd: Number(spotUB),
      supply: String(supply), refUsd, spotUsdc: spotUsdc.map(Number), spotBuck: spotBuck.map(Number),
      shk_bought_usd: this.shock.boughtUsd, shk_sold_usd: this.shock.soldUsd, shk_active: this.shock.active,
      wh_turns: this.keeper.turns, wh_work: Number(this.keeper.work), wh_settled: this.keeper.settled,
    };
    const supplyPools = await readSupplyPools(w).catch(() => null);
    try {
      const { poolUB, machine: { parity } } = w;
      const [usdc, buck, liquidity, fresh, bid, ask] = await Promise.all([
        s.call(w.usdc, "balanceOf", [poolUB.address]), s.call(w.buck, "balanceOf", [poolUB.address]),
        s.call(poolUB, "liquidity"), s.call(parity, "fresh"), s.call(parity, "buckBid"), s.call(parity, "buckAsk"),
      ]);
      frame.market_diagnostics = {
        pool_usdc: String(usdc), pool_buck: String(buck), pool_liquidity: String(liquidity),
        basket_price_fresh: fresh, buck_bid: String(bid), buck_ask: String(ask),
        arb_triangles: this.keeper.arb.triangles,
      };
      if (this.operatingEconomy?.incomePolicy && supplyPools) {
        const pooled = supplyPools.pool_buck_usdc + supplyPools.pools_token_buck;
        frame.market_diagnostics.pooled_net_buck = String(pooled);
        frame.market_diagnostics.outside_pools_buck = String(supply - pooled);
      }
    } catch { /* Diagnostics are optional when a market read fails. */ }
    if (this.operatingEconomy) frame.operating_economy = await this.operatingEconomy.frame(w, day);
    if (this.propertyOwner) {
      // Publish daily balances and flows without proxy addresses or receipt internals.
      const owner = this.propertyOwner.snapshot();
      frame.operating_economy.property_owner = Object.fromEntries(Object.entries(owner)
        .filter(([key]) => /_(usdc|buck|scaled)$/.test(key) || ["reserve_pct", "status"].includes(key))
        .map(([key, value]) => [key, typeof value === "bigint" ? String(value) : value]));
    }
    if (this.liquidity?.days) frame.community_liquidity = this.liquidity.frame();
    frame.live_settings = readLiveSettings(this);
    const changed = this.liveChanges.filter((change) => change.day === day);
    if (changed.length) frame.live_changes = changed;
    if (this.owners) frame.owner_cohorts = await this.owners.frame(w);
    if (this.bootstrapExit) frame.bootstrap_exit = await this.bootstrapExit.frame(w);
    let basketCash;
    if (w.protectedCore) {
      const [custody, [coreDebt, overlayDebt], cash, target] = await Promise.all([
        w.protectedCore(), s.call(b, "protectedCoreDebts"), s.call(w.buck, "netBalanceOf", [b.address]),
        s.call(b, "liquidityTarget"),
      ]);
      basketCash = cash;
      const sleeve = w.machine.accumulationSleeve;
      const tokens = await Promise.all(custody.map(async (c, i) => ({
        subscribed_raw: String(c.subscribed), required_units: String(c.required),
        held_units: String(c.held), physical_units: String(c.physical),
        extra_units: sleeve ? String(await s.call(sleeve, "sharesOf", [w.tokens[i].erc20.address])) : "0",
      })));
      frame.protected_core = { vault: custody[0].vault, tokens, cash_raw: String(cash), cash_target_raw: String(target),
        core_debt_raw: String(coreDebt), overlay_debt_raw: String(overlayDebt) };
    }
    if (w.lending) {
      const inventory = await Promise.all(w.tokens.map(async (_, i) => {
        const [idle, lent, recoverable, amm] = (await s.call(b, "constituentInventory", [BigInt(i)])).map(String);
        return { idle, lent, recoverable, amm };
      }));
      const [cash, target, debt, limit] = (await s.call(b, "creditBuffer")).map(String);
      frame.basket_lending = { inventory, buffer: { cash, target, debt, limit } };
    }
    try { frame.eq_signal_raw = String(await s.call(w.machine.parity, "rawValue")); } catch { /* no sample yet */ }
    try {
      frame.eq_w = (await s.call(b, "responseWeightsBp")).map(Number);
      frame.eq_lean = await this.targetsBp();
    } catch { /* the weights read before the first pairing */ }
    const marks = await Promise.all(w.tokens.map(async (_, i) => {
      const liquidity = await s.call(b, "liquidityOf", [BigInt(i)]);
      return s.call(b, "marks", [BigInt(i), liquidity]);
    }));
    const prices = marks.map((mark) => Number(mark.pLow));
    frame.eq_hold = null;
    if (prices.length && prices.every((price) => price > 0)) {
      if (!this.holdBasis) {
        const constituents = await Promise.all(w.tokens.map((_, i) => s.call(b, "constituents", [BigInt(i)])));
        const weights = constituents.map((c) => Number(c[9]));
        this.holdBasis = { prices, weights, total: weights.reduce((sum, w) => sum + w, 0) };
      }
      const basis = this.holdBasis;
      frame.eq_hold = prices.reduce((sum, price, i) => sum + basis.weights[i] * price / basis.prices[i], 0)
        / (basis.total || 1);
    }
    const sleeve = w.machine?.accumulationSleeve;
    if (sleeve) {
      try { frame.sleeve_value = String(await s.call(sleeve, "value")); } catch { /* no sleeve valuation */ }
    }
    if (await s.call(b, "portfolioLimits")) {
      const [gross, lien, equity, relief, cash] = await Promise.all([
        s.call(b, "grossAt", [2]), s.call(b, "lien"), s.call(b, "equity"),
        s.call(b, "reliefAccrued"), basketCash ?? s.call(w.buck, "netBalanceOf", [b.address]),
      ]);
      basketCash = cash;
      const held = marks.reduce((sum, mark) => sum + mark.posLow / 2n, 0n);
      const exposure = gross - held;
      const effectiveK = (K > E18 ? E18 : K) * 9n / 10n;
      frame.eq_token_exposure = String(exposure);
      frame.eq_net_issued = String(lien - held - cash);
      frame.eq_hard_limit = String(exposure * K / E18);
      frame.eq_ceiling = String((equity > relief ? equity - relief : 0n) * effectiveK / (E18 - effectiveK));
      // The credit limit uses LOW marks. The maintenance plan uses TWAP halves,
      // idle TOKEN and the last sleeve valuation (BasketUpkeepFacet._book).
      if (!w.protectedCore && (!sleeve || frame.sleeve_value != null)) {
        const idle = await Promise.all(w.tokens.map((_, i) => s.call(b, "idleToken", [BigInt(i)])));
        const half = marks.reduce((sum, mark) => sum + mark.posTwap / 2n, 0n);
        const tokens = marks.reduce((sum, mark, i) =>
          sum + idle[i] * mark.pTwap / (10n ** BigInt(w.tokens[i].dec)), half);
        const issued = lien - cash - half - big(frame.sleeve_value);
        const bookEquity = tokens > issued ? tokens - issued : 0n;
        frame.book_net_issued = String(issued);
        frame.book_ceiling = String(bookEquity * effectiveK / (E18 - effectiveK));
        // What the shares own, at the marks equity() uses. A pool position is half TOKEN, half BUCK.
        if (this.holdBasis && !w.lending) {
          const at = (units, i) => units * marks[i].pTwap / 10n ** BigInt(w.tokens[i].dec);
          const extra = await Promise.all(w.tokens.map((t) => sleeve ? s.call(sleeve, "sharesOf", [t.erc20.address]) : 0n));
          frame.basket_holdings = {
            tokens: marks.map((mark, i) => ({ weight: this.holdBasis.weights[i], target: frame.eq_lean?.[i] ?? null,
              book_buck: String(mark.posTwap / 2n + at(idle[i], i)), sleeve_buck: String(at(extra[i], i)) })),
            pool_buck: String(marks.reduce((sum, mark) => sum + mark.posTwap - mark.posTwap / 2n, 0n)),
            cash_buck: String(cash), owed_buck: String(lien - relief), equity_buck: String(equity), has_sleeve: Boolean(sleeve),
          };
        }
      }
    }
    frame.sv = await this.savings();
    for (const [key, value] of Object.entries(this.keeper.responseCounters)) {
      frame[key] = typeof value === "bigint" ? String(value) : value;
    }
    Object.assign(frame, this.households());
    try {
      frame.supply_breakdown = await readSupplyBreakdown(this, frame, supplyPools, basketCash);
    } catch (error) {
      // A failed observation must neither interrupt the simulation nor look like a zero balance.
      frame.supply_breakdown = null;
      console.warn("BUCK supply breakdown unavailable at day", day, error.message);
    }
    const positions = this.depositor ? [] : undefined;
    try {
      this.readReceipts ??= receiptReader();
      frame.basket_ownership = await this.readReceipts(this, frame.sv, positions);
    } catch (error) {
      frame.basket_ownership = null;
      console.warn("Basket ownership unavailable at day", day, error.message);
    }
    if (this.depositor) {
      try {
        frame.opening_depositor = await this.depositor.statement(w, frame, positions);
      } catch (error) {
        console.warn("Opening depositor statement unavailable at day", day, error.message);
      }
      // Stop a schedule that the user can no longer inspect or cancel.
      if (!frame.opening_depositor) this.depositor.plan = null;
    }
    const featured = this.pop.featured;
    const ledger = featured?.ledger.at(-1);
    if (ledger) frame.borrower = {
      // The bank book can confirm a calendar payment on a day when the
      // dispatcher skips its full on-chain household mark.
      mortgage: String(featured.mortgage), baseline: String(featured.hypoMortgage),
      buck_principal: String(ledger.drawn), mortgage_paid: String(featured.externalPaid),
      statement: ledger.statement,
      error: featured.lastError, stale: ledger.day !== day,
    };
    return frame;
  }

  /** The weights the upkeep facet steers to (basket_machine.targets_bp): each declared weight
   *  leaned against its TOKEN's price over its reference price, shared over the book, within the
   *  lean cap. */
  async targetsBp() {
    const s = this.session, b = this.world.basket, n = this.world.tokens.length;
    const [, , tilt, cap] = await s.call(b, "response");
    const held = await Promise.all([...Array(n).keys()].map((i) => s.call(b, "constituents", [BigInt(i)])));
    const declared = held.map((c) => Number(c[9]));
    if (!Number(tilt)) return declared;
    const leaned = [];
    for (let i = 0; i < n; i++) {
      const price = Number((await s.call(b, "marks", [BigInt(i), 0n])).pTwap);
      const anchor = Number(await s.call(b, "referencePrice", [BigInt(i)])) || Number(held[i][3]);
      leaned.push(price && anchor ? declared[i] * (anchor / price) ** (Number(tilt) / 10000) : declared[i]);
    }
    const total = leaned.reduce((a, v) => a + v, 0), sum = declared.reduce((a, v) => a + v, 0);
    const c = Number(cap) / 10000;
    return leaned.map((w) => Math.round(Math.min(w * (1 + c), Math.max(w * (1 - c), sum * w / total))));
  }

  /** The equity basket's savings block (server.py _savings_equity). */
  async savings() {
    const s = this.session, b = this.world.basket;
    try {
      const [N, NT, E, sp, L, relief, Q, H, lam, k] = await Promise.all([
        s.call(b, "totalShares"), s.call(b, "treasuryShares"), s.call(b, "equity"), s.call(b, "sharePrice"),
        s.call(b, "lien"), s.call(b, "reliefAccrued"), s.call(b, "liquidity"), s.call(b, "headroom"),
        s.call(b, "LAMBDA_BP"), s.call(this.world.kctrl, "buckK")]);
      let fee = 0n;
      for (let i = 0; i < this.world.tokens.length; i++) {
        const f = BigInt((await s.call(b, "constituents", [BigInt(i)]))[4]);
        if (f > fee) fee = f;
      }
      return { kind: "equity", N: String(N), NT: String(NT), E: String(E), sp: String(sp), L: String(L),
               relief: String(relief), Q: String(Q), H: String(H), lam: Number(lam),
               chg: String(fee * 10n ** 12n * (E18 + k) / (2n * E18)), D: Number(sp) / 1e18 };
    } catch {
      return null;
    }
  }

  /** The households' aggregate and open positions (snapshot.py _households), from each member's
   *  latest ledger row. */
  households() {
    const members = this.pop.members;
    if (!members.length) return { households: null, household_positions: [] };
    const out = Object.fromEntries(Object.keys(MONEY).map((k) => [k, 0n]));
    let active = 0, exited = 0, errors = 0;
    let investorWalletBuck = 0n, investorBasketCount = 0, investorWaitCount = 0;
    const positions = [];
    for (const m of members) {
      const r = m.ledger?.at(-1);
      if (!r) continue;
      active += 1;
      if (m.exited) exited += 1;
      if (m.lastError) errors += 1;
      for (const [k, field] of Object.entries(MONEY)) out[k] += big(r[field]);
      const atRisk = big(r.basketAtRisk);
      if (m.p.role === "investor") {
        investorWalletBuck += big(r.held);
        if (atRisk) investorBasketCount += 1;
        // The assessment records the BVIB policy even if the investor goes on to buy and hold BUCK.
        const assessment = m.refinanceMachine?.events.findLast(({ day, context }) =>
          day <= r.day && context?.bvib_wad != null);
        if (!m.exited && assessment?.context.action === "wait") investorWaitCount += 1;
      }
      if (atRisk || r.receipts) {
        positions.push({ member: m.member, label: this.householdLabel(m), role: m.p.role, basket_at_risk: String(atRisk),
                         basket_mark: String(big(r.basketMark)), basket_roi: r.basketRoi ?? null });
      }
    }
    // Mirror household_summary. A missing statement must not appear as zero debt.
    const books = members.filter((m) => m.ledger?.length).map((m) => m.ledger.at(-1).statement?.buck);
    for (const key of ["opening_mortgage", "refinance", "normal_bank_paid", "market_buys", "market_sales", "living_paid"]) {
      if (books.length && books.every((book) => book?.[key] != null)) {
        out[key] = books.reduce((sum, book) => sum + BigInt(book[key]), 0n);
      }
    }
    const aggregate = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, String(v)]));
    const roles = (role) => members.filter((m) => m.p.role === role && m.ledger?.length).length;
    Object.assign(aggregate, { active, exited, errors, scheduled: members.length,
      savers: roles("saver"), investors: roles("investor"), debtors: roles("debtor"),
      investor_wallet_buck: String(investorWalletBuck), investor_basket_count: investorBasketCount,
      investor_wait_count: investorWaitCount });
    return { households: aggregate, household_positions: positions };
  }

  householdLabel(agent) {
    if (agent.label !== undefined) return agent.represented > 1 ? `${agent.label} × ${agent.represented}` : agent.label;
    return agent === this.pop.featured ? SAVINGS_BORROWERS[this.borrower].label : agent.member;
  }

  /** Offer a roster and the selected agent's statement plus chart points after the last received close. */
  householdView(member, after = -1) {
    if (!Number.isSafeInteger(after) || after < -1) throw new Error("Invalid household statement day");
    const roster = this.pop.members.filter((agent) => agent.ledger.length);
    const selected = roster.find((agent) => agent.member === member) ?? this.pop.featured ?? roster[0];
    const namedDetails = (agent) => agent.label === undefined ? {} : {
      represented: agent.represented, sale_day: agent.divestDay, age: agent.p.age,
      ...(agent.mortgage0 ? { mortgage_payments: agent.p.mortgage_payments, payment: String(agent.payment) } : {}),
    };
    return { day: this.day - 1, roster: roster.map((agent) => ({
      member: agent.member, role: agent.p.role, exited: agent.exited,
      label: this.householdLabel(agent),
      ...namedDetails(agent),
    })), selected: selected?.ledger.length ? {
      member: selected.member, arrived: selected.arrive_day,
      ...(selected.label === undefined ? {} : { label: this.householdLabel(selected), ...namedDetails(selected) }),
      profile: {
        property: String(selected.face), mortgage: String(selected.mortgage0), income: String(selected.incomeAnnual),
        apr: selected.p.apr, insurance: selected.p.premium_bp / 100,
      },
      principal: String(selected.ledger.at(-1).drawn), action: selected.lastAction, error: selected.lastError,
      statement: selected.ledger.at(-1).statement,
      history: selected.ledger.filter((mark) => mark.statement && (selected.member !== member || mark.day > after)).map((mark) => {
        const { buck, mortgage } = mark.statement;
        return { day: mark.day, debt: buck.mortgage, buckDebt: buck.buck_debt, buckPrincipal: String(mark.drawn),
          baselineDebt: mortgage.mortgage, worth: buck.net_worth, baselineWorth: mortgage.net_worth };
      }),
    } : null };
  }

  /** A JSON-RPC batch from the page ([{jsonrpc, id, method, params}]), in order: sim_info and
   *  sim_enroll from the world, every other method from its node. The host serializes batches
   *  against the days (server.py's chain lock), so a visitor's transaction lands between days. */
  async rpc(reqs) {
    const out = [];
    for (const r of reqs) {
      try {
        const result = r.method === "sim_info" ? await this.info()
          : r.method === "sim_enroll" ? await this.enroll(r.params?.[0])
          : r.method === "sim_price_tape" ? this.priceTape
          : r.method === "sim_households" ? this.householdView(...(r.params ?? []))
          : r.method === "sim_opening_depositor" ? this.scheduleDepositor(r.params?.[0])
          : r.method === "sim_household_wallet" ? await readHouseholdWallet(this)
          : r.method === "sim_household_wallet_action" ? await actOnHouseholdWallet(this, ...(r.params ?? []))
          : await this.session.webevm.request({ method: r.method, params: r.params ?? [] });
        out.push({ jsonrpc: "2.0", id: r.id, result });
      } catch (e) {
        out.push({ jsonrpc: "2.0", id: r.id,
                   error: { code: e?.code ?? -32000, message: e?.message ?? String(e), data: e?.data } });
      }
    }
    return out;
  }

  scheduleDepositor(order) {
    if (!this.depositor) throw new Error("No ordinary opening depositor in this world");
    return this.depositor.schedule(order, this.frames.at(-1)?.opening_depositor);
  }

  /** sim_info: the world's addresses and constituents (server.py info()). */
  async info() {
    const w = this.world, s = this.session;
    const tokens = await Promise.all(w.tokens.map(async (t) => ({
      symbol: t.sym, address: t.erc20.address, decimals: t.dec,
      pool_usdc: t.poolUsdc.address, pool_buck: t.poolBuck.address })));
    let receipt = null;
    try { receipt = await s.call(w.basket, "receipt"); } catch { /* none */ }
    return {
      chain_id: await s.client.getChainId(), buck: w.buck.address, usdc: w.usdc.address,
      basket: w.basket.address, receipt, kctrl: w.kctrl.address, pool_ub: w.poolUB.address,
      router: w.router?.address ?? null, wheel: w.wheel?.address ?? null, director: null,
      basket_kind: "equity", machine: true, tokens, prices: [this.priceMode],
      basket_opening_buck: w.basketOpeningBuck == null ? null : Number(w.basketOpeningBuck) / 1e6,
      protected_core: Boolean(w.protectedCore), accumulation: Boolean(w.machine.accumulationSleeve),
      sleeve_warmup_days: w.machine.accumulationSleeve ? (await s.call(w.machine.accumulationSleeve, "params"))[2] : null,
      rebalance_mode: ["motion", "gap", "turn"][Number(await s.call(w.machine.policy, "signalMode"))],
      start_date: this.startDate, seed: this.seed,
      genesis_timestamp: String((await s.client.getBlock({ blockNumber: 0n })).timestamp),
      borrower: this.borrower,
      households: { ...this.population, ...this.settings }, local: true, ticks_per_day: this.ticksPerDay,
    };
  }

  /** sim_enroll: register `address` with the world's issuer, as the world's own depositors are, and
   *  lay down its identity-bound approval of the basket (which pays exits in BUCK). Idempotent. */
  async enroll(address) {
    const key = String(address).toLowerCase();
    if (this.enrolled.has(key)) return { address, registered: true, approved: true };
    const account = this.actAs(address);
    await fundAccount(this.world, address);
    await onboard(this.world, account, {
      given_name: "Visitor", family_name: `Saver-${this.enrolled.size + 1}`,
      id_type: "Alberta Identity Card", id_number: `AIC-2026-VIS-${this.enrolled.size + 1}`,
      jurisdiction: "Alberta, Canada", date_of_birth: "1990-01-01",
      issued_at: "2026-07-04T00:00:00Z", epoch: 42,
    }, { rng: this.rng });
    await this.world.approveBasket(account);
    this.enrolled.set(key, account);
    return { address, registered: true, approved: true };
  }
}

export { DAY, E6 };
