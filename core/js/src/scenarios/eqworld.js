// buildEquilibriumWorld: the minimal BUCK equilibrium world on any
// session -- deploy.py's basket world with 1..N tokens, on the REAL
// routing periphery.  Promoted from the eqworld.tevm.test.js spike.
//
//   * the proven identity + Direct stack (buildBuckWorld),
//   * the basket and its Uniswap venue facet (union ABI: facet views like
//     basketValueInBuck serve via the shell's fallback): the
//     equity basket on the basket machine (doc/BASKET-MACHINE.org): a
//     credit holder that pairs every deposit with BUCKs it issues itself,
//     its upkeep facet, the pair observer and policy the facet asks, the
//     parity reference, and the work wheel that turns them (WheelKeeper).
//   * per token: a TOKEN/USDC reference pool (SimLP-seeded, whale
//     territory) and the TOKEN/BUCK basket pool (addBasketToken),
//   * the floating BUCK/USDC pool, LP'd by SimLP as the public
//     BUCK-backed LP (zero-premium credit -> Buck.mint -> LP),
//   * the Universal Router, identity-bound public+carrying -- ALL
//     agent/user swaps route through it (the SimLP doctrine).
//
// The world carries the AGENT-FACING OP HELPERS the platform doctrine
// promises (agents never touch custody, identity binding, or router
// encoding): pledge / buyBuck / sellBuck / route / buyTokenBest /
// basketDeposit / basketRedeem / refUsd / receiptValueUsd / fiatIn,
// plus reads (spotUB / spotUsd / spotBuck / bvib / K) and a per-day
// series recorder for the charts.
//
// The machine now bootstraps canonical compounded Buck. The household
// lifecycle's explicit net-mode gates remain until its monetary operations
// and snapshot state are migrated; a successful bootstrap is not an economy.
//
// Custody pattern: EOA holders send their own txs (a private holder's BUCK
// transfer to a public contract still needs the holder's identity
// handshake with it -- Buck._identityCheckedTransfer).  CREDIT-drawing
// holders get a PROXY (a simulation-only SimLP bound public+ordinary),
// created lazily by pledge(); cash and facility principal are independent.
// helpers dispatch on holderAddress().  Fiat legs (income, endowments)
// enter as MockERC20 mints via fiatIn -- the sim's fiat bridge.

import { encodeFunctionData, keccak256, toBytes, parseEventLogs } from "viem";
import { installHouseholdOps } from "../agents/household-ops.js";
import { linkArtifact } from "../artifacts.js";
import { netCreditOps } from "../net-world.js";
import { settlementOps } from "../settlement.js";

import { advanceTime, buildBuckWorld, DAY, identityApprove, identityOf, onboard }
  from "../buckworld.js";
import { deployUniversalRouter, encodePath, urExecArgs } from "../router.js";
import { Q96, fullRangeTicks, sqrtPriceX96, spotFromSqrtPriceX96 } from "../v3.js";
import { seededWalk } from "../prices.js";

export const FEES = { usdc: 3000, buck: 3000, ub: 500 };
const SPACING = { 3000: 60, 500: 10 };
const E18 = 10n ** 18n;
// Buck.mint(amount) raises the minter's spendable by `amount` at the K it
// runs at, and reverts past what the credits can give; mint(MINT_MAX)
// delivers all they can give, activating their whole faces.
const MINT_MAX = (1n << 256n) - 1n;
const DEPOSITED_TOPIC = keccak256(toBytes(
  "Deposited(address,uint256,address,uint256,uint256,uint128)"));

// Contract identities are bound by a REGISTERED operator (the certified
// binding repair of 2026-09-15): the deployer onboards first and every
// public contract copies its (pk, E), exactly as sim/identity.py's
// bind_as_operator does.  BN254.sol ABI struct components are UPPERCASE.
const g = (p) => ({ X: p.x, Y: p.y });
const ct = (E) => ({ R: g(E.R), C: g(E.C) });
const OPERATOR_FIELDS = {
  given_name: "Equilibrium", family_name: "Operator",
  jurisdiction: "Alberta, Canada", id_type: "Operator",
  id_number: "OP-0000001", date_of_birth: "1990-01-01",
  issued_at: "2026-01-01T00:00:00Z", epoch: 42,
};

const DEFAULT_TOKENS = [
  { sym: "CNST", name: "Construction", dec: 18, p0: 2_500_000n },
];
// The basket machine compares its constituents in pairs, so it needs two.
const MACHINE_TOKENS = [
  ...DEFAULT_TOKENS,
  { sym: "FOOD", name: "Food", dec: 18, p0: 4_000_000n },
];

// The basket machine's settings, at the control lab's values
// (alberta_buck/sim/basket_machine.py DEFAULTS and OBSERVER).
const LOG_TICK = Math.log(1.0001);
const RATE = BigInt(Math.round(Math.LN2 * 1e18));          // half a gap a day
/** A settle's cap: wheel ticks after one forcing (Python: basket_machine.SETTLE_TICKS). */
export const SETTLE_TICKS = 96;
/** Slots one settling tick may pass on its way to the slot pending() names. */
const SETTLE_SCAN = 4n;
/** Gas for the wheel's pending() view: a settled wheel evaluates every slot, the arbitrage plans too. */
const VIEW_GAS = 200_000_000n;
export const MACHINE = {
  interval: 1800,              // seconds between responses, and between samples
  maxAge: 3600,                // seconds a parity sample stays fresh
  deviationBp: 500,            // a sample is refused when spot is this far from TWAP
  // the pair observer: response, error memory, longest gap, warmup (seconds), rate floor
  observer: [43_200, 86_400, 86_400, 172_800,
             BigInt(Math.round(0.0002 / LOG_TICK / 86_400 * 1e18))],
  sizing: { releaseSpeed: 0n, releaseRate: 4n * E18, closureGain: 0n,
            closureRate: RATE, maxRate: RATE, impactShare: E18,
            slack: 25n * 10n ** 14n, patience: 2n * 10n ** 16n },
  response: { leashBp: 3000, interval: 1800, tiltBp: 5000, leanCapBp: 1500 },
  parityGain: 5n * E18,        // while the BUCK is cheap the book holds five times the parity error, of equity
  parityGainDear: 5n * E18,    // and while it is dear it lets as many out
  creditFace: 10n ** 23n,      // the basket's own credit: no practical cap
  settle: 601,                 // seconds for the pools' averages to take in a trade
};

const LENDING = {
  lend_cap_bp: 1500, idle_floor_bp: 6000, amm_cap_bp: 500, lending_lltv_bp: 8000,
  lending_base_rate_bp: 200, lending_slope1_bp: 800, lending_slope2_bp: 5000, lending_kink_bp: 8000,
};

async function deployLending(session, artifacts, { basket, buck, tokens, bind, gas, settings }) {
  const deploy = (name, args = []) => session.deploy(artifacts(name), args, { name, gas });
  const bp = (key) => BigInt(settings[key] ?? LENDING[key]);
  const governor = session.account.address;
  const morpho = await deploy("MiniMorpho");
  await bind(morpho.address, true, "eq:bind:lending");
  const irm = await deploy("KinkIrm", ["base_rate", "slope1", "slope2", "kink"]
    .map((name) => bp(`lending_${name}_bp`) * 10n ** 14n));
  const sleeve = await deploy("MorphoLendingSleeve", [morpho.address, basket.address, governor]);
  const window = await session.call(basket, "twapWindow"), markets = [];
  for (const token of tokens) {
    const t0 = await session.call(token.poolBuck, "token0");
    const oracle = await deploy("TwapOracleAdapter", [token.poolBuck.address,
      t0.toLowerCase() === buck.address.toLowerCase(), window]);
    const market = { loanToken: token.erc20.address, collateralToken: buck.address, oracle: oracle.address,
      irm: irm.address, lltv: bp("lending_lltv_bp") * 10n ** 14n };
    await session.send(morpho, "createMarket", [market], { tag: `eq:lending.market:${token.sym}` });
    await session.send(sleeve, "registerMarket", [market], { tag: `eq:lending.register:${token.sym}` });
    markets.push(market);
  }
  await session.send(basket, "setLendingSleeve", [sleeve.address,
    { lendCapBp: bp("lend_cap_bp"), idleFloorBp: bp("idle_floor_bp"), ammCapBp: bp("amm_cap_bp") }],
  { tag: "eq:lending.attach" });
  return { morpho, sleeve, markets };
}

// The configuration of the five-year futures-feed accumulation campaign.
const ACCUMULATION = {
  neutralDays: 1095, spanDays: 30, warmupDays: 60, release: 1, turn: false,
  entry: 50_000_000_000_000_000n, band: 50_000_000_000_000_000n,
  size: 16_000_000_000_000_000_000n, credit: 500_000_000_000_000_000n,
};

async function attachAccumulation(session, artifacts, { basket, tokens, gas, params = ACCUMULATION }) {
  const governor = await session.call(basket, "governance");
  // Read the registered slots in order, including the final basis-point weights
  // after the basket has rounded and renormalized each addition.
  const constituents = await Promise.all(tokens.map((_, i) => session.call(basket, "constituents", [BigInt(i)])));
  const sleeve = await session.deploy(artifacts("AccumulationSleeve"), [basket.address, governor,
    constituents.map((c) => c[0]), constituents.map((c) => c[1]), constituents.map((c) => c[9]),
    params], { name: "AccumulationSleeve", gas });
  // Keep the sleeve out of lending and let the core continue to place its idle TOKEN.
  await session.send(basket, "setLendingSleeve", [sleeve.address,
    { lendCapBp: 0, idleFloorBp: 0, ammCapBp: 10000 }], { tag: "eq:accumulation.attach" });
  return sleeve;
}

/** Integer square root (Newton), for the unwind's impact cap. */
function isqrt(n) {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) { x = y; y = (x + n / x) / 2n; }
  return x;
}

/**
 * @param session    a Session (deployer = session.account)
 * @param artifacts  (name) => {abi, bytecode}
 * @param opts.identity   the buck-identity kernel API (REQUIRED)
 * @param opts.urArtifact the parsed UniversalRouter.json (REQUIRED)
 * @param opts.basket     "machine" (the default and the only basket left: the equity basket on the
 *                        basket machine; the pro-rata basket is retired, 2026-11-20)
 * @param opts.tokens     [{sym, name, dec, p0, weightBp?}] basket constituents (the
 *                        machine needs two or more; weights must be supplied for all or none)
 * @param opts.targetBuck TOKEN pool depth, 6-dec (default $10M)
 * @param opts.targetBuckLp BUCK/USDC pool depth, 6-dec (defaults to targetBuck)
 * @param opts.protectedCore opt in to a physically backed native TOKEN recipe
 * @param opts.protectedCoreOpening bootstrap subscription from the funded LP's BUCK, 6-dec
 * @param opts.turnSeconds scheduled time between wheel turns for the controller horizon
 * @param opts.controllerHorizon explicit cap on the controller integrator step
 * @param opts.withDesk use the household economy's funded desk and opening
 * @param opts.basketOpeningBuck total reference value of opening TOKEN deposits, 6-dec, independent of pool seeds
 * @param opts.bootstrapDeposits ordered [{token, amount}] seed deposits in TOKEN base units
 * @param opts.beforeFirstDeposit optional read-only callback for a bootstrap diagnostic
 * @param opts.lending optional MiniMorpho settings in basis points (omit to keep lending disabled)
 * @param opts.sleeveWarmup daily observations before protected timed purchases
 * @param opts.pairTrading false holds the ordinary basket to maintenance and parity sizing
 * @param opts.accumulation enable the experimental accumulation sleeve
 * @param opts.feedSeed / opts.stepBp / opts.feedDays  the reference walks
 * @param opts.feeds      given reference paths instead: [constituent][day] -> USDC base units
 *                        per whole TOKEN (BigInt)
 * @param opts.rng        scalar drawer for the issuer keypair
 */
export async function buildEquilibriumWorld(session, artifacts, opts = {}) {
  const accumulation = opts.accumulation;
  const protectedCore = opts.protectedCore ?? false;
  if (protectedCore && (opts.lending || opts.portfolioLimits === false || opts.bootstrapDeposits)) {
    throw new Error("protected backing requires BUCK subscriptions and net portfolio marks");
  }
  if (opts.pairTrading === false && (accumulation || protectedCore)) throw new Error("pairTrading selects the ordinary basket only");
  if (accumulation && opts.lending) throw new Error("accumulation and lending treatments are mutually exclusive");
  const rebalanceMode = opts.rebalanceMode ?? "motion";
  const signalMode = ["motion", "gap", "turn"].indexOf(rebalanceMode);
  if (signalMode < 0) throw new Error(`Unknown rebalance mode: ${rebalanceMode}`);
  if (!opts.urArtifact) {
    throw new Error("buildEquilibriumWorld needs opts.urArtifact " +
                    "(alberta_buck/sim/artifacts/UniversalRouter.json)");
  }
  const gas = 15_000_000n;
  const kind = opts.basket ?? "machine";
  if (kind !== "machine") {
    throw new Error(`buildEquilibriumWorld: opts.basket is "machine" (the pro-rata basket is retired), not ${kind}`);
  }
  const toks = opts.tokens ?? MACHINE_TOKENS;
  if (toks.length < 2) {
    throw new Error("the basket machine needs two constituents or more: " +
                    "its policy compares them in pairs (opts.tokens)");
  }
  const hasWeights = toks.some((t) => t.weightBp !== undefined);
  if (hasWeights && toks.some((t) => !Number.isSafeInteger(t.weightBp) || t.weightBp <= 0))
    throw new Error("each basket token needs a positive integer weightBp");
  const weights = toks.map((t) => BigInt(hasWeights ? t.weightBp : 1));
  const totalWeight = weights.reduce((a, b) => a + b, 0n);
  const targetBuck = opts.targetBuck ?? 10n ** 13n;
  const targetBuckLp = opts.targetBuckLp ?? targetBuck;
  const openingBuck = opts.protectedCoreOpening ?? 10_000n * 1_000_000n;
  if (protectedCore && (typeof openingBuck !== "bigint" || openingBuck <= 0n)) {
    throw new Error("protectedCoreOpening must be positive raw BUCK");
  }
  const basketOpening = opts.basketOpeningBuck ?? targetBuck * BigInt(toks.length);
  if (opts.basketOpeningBuck != null && (protectedCore || opts.bootstrapDeposits ||
      typeof basketOpening !== "bigint" || basketOpening <= 0n)) {
    throw new Error("Opening basket value requires ordinary weighted TOKEN deposits and a positive amount");
  }
  const bootstrapDeposits = protectedCore ? [] : opts.bootstrapDeposits ?? toks.map((t, token) => ({
    token,
    amount: basketOpening * weights[token] / totalWeight * 10n ** BigInt(t.dec) / t.p0,
  }));
  const seedAmounts = toks.map(() => 0n);
  for (const { token, amount } of bootstrapDeposits) {
    if (!Number.isSafeInteger(token) || token < 0 || token >= toks.length || typeof amount !== "bigint" || amount <= 0n) {
      throw new Error("each bootstrap deposit requires a valid TOKEN index and a positive amount");
    }
    seedAmounts[token] += amount;
  }
  if (!protectedCore && seedAmounts.includes(0n)) throw new Error("bootstrap deposits must fund every TOKEN");

  const world = await buildBuckWorld(session, artifacts,
    { identity: opts.identity, rng: opts.rng, params: opts.params,
      // Synthetic infrastructure still needs the registry harness for SimLP
      // and router binds. Basket/wheel use their governed authorizers.
      registryArtifact: "IdentityRegistryHarness",
      // Every proxy opts into its actual insurer; the NFT is production BuckCredit.
      accounting: "net" });
  const { reg, credit, kctrl, buck } = world;
  const me = session.account.address;
  // The deployer registers a real identity, then binds contracts as the
  // certified operator with its own registered (pk, E).
  const operator = await onboard(world, session.account, OPERATOR_FIELDS,
    { rng: opts.rng });
  const bind = (addr, carrying, tag) =>
    session.send(reg, "bindContract",
      [addr, g(operator.kp.pk), ct(operator.E), true, carrying], { tag });

  // --- factory, basket + venue, wiring (deploy.py order) --------------
  const v3f = world.net.factory;
  // The machine's venue (BasketVenueFacet) refuses a price from a pool that
  // is empty or has no history, so the shell starts on the plain venue,
  // registers its constituents, and takes the machine's venue once the
  // pools are seeded and aged (below).
  const shellName = "BuckBasketEquity";
  const venueName = "BuckBasketUniswapV3";
  const basketArt = artifacts(shellName);
  // Reuse the canonical stack's one linked basket and fund graph. Do not
  // deploy a second basket beside the one already configured in Jubilee.
  const basketShell = world.net.basket;
  const venue = await session.deploy(artifacts(venueName), [], { name: venueName, gas });
  await session.send(basketShell, "setVenue", [venue.address], { tag: "eq:setVenue" });
  await session.send(kctrl, "setBasket", [basketShell.address], { tag: "eq:kctrl.setBasket" });
  // The shell's entry wins a shared name; the facets add their own.
  const union = [...basketArt.abi];
  const seen = new Set(union.map((e) => `${e.type}:${e.name}`));
  const facetNames = [venueName, "BasketVenueFacet", "BasketUpkeepFacet"];
  if (protectedCore) facetNames.push("BasketProtectedCoreFacet", "BasketProtectedCoreUpkeep", "BasketSleeveModule");
  for (const name of facetNames) {
    for (const e of artifacts(name).abi) {
      if (!seen.has(`${e.type}:${e.name}`)) { seen.add(`${e.type}:${e.name}`); union.push(e); }
    }
  }
  const basket = session.contractAt(union, basketShell.address);

  // --- USDC, tokens, SimLP ---------------------------------------------
  const erc20Art = artifacts("MockERC20");
  const usdc = await session.deploy(erc20Art, ["USD Coin", "USDC", 6],
    { name: "USDC", gas });
  const simlp = await session.deploy(artifacts("SimLP"), [], { name: "SimLP", gas });
  await bind(simlp.address, false, "eq:bind:simlp");   // public, NON-carrying
  await session.send(usdc, "mint", [simlp.address, 10n ** 30n],
                     { tag: "eq:stock-usdc" });

  const poolAbi = artifacts("UniswapV3Pool").abi;
  const tokens = [];
  let addedWeight = 0n;
  for (const [i, t] of toks.entries()) {
    const erc20 = await session.deploy(erc20Art, [t.name, t.sym, t.dec],
      { name: t.sym, gas });
    await session.send(erc20, "mint", [simlp.address, 10n ** 30n],
                       { tag: `eq:stock-${t.sym}` });

    // TOKEN/USDC reference pool, whale territory.
    await session.send(v3f, "createPool", [erc20.address, usdc.address, FEES.usdc],
                       { tag: `eq:createPool:${t.sym}-usdc` });
    const pu = await session.call(v3f, "getPool",
      [erc20.address, usdc.address, FEES.usdc]);
    const poolUsdc = session.contractAt(poolAbi, pu);
    const unit = 10n ** BigInt(t.dec);
    const sp = sqrtPriceX96(erc20.address, unit, usdc.address, t.p0);
    await session.send(poolUsdc, "initialize", [sp], { tag: `eq:init:${t.sym}-usdc` });
    const u0 = await session.call(poolUsdc, "token0");
    const u1 = await session.call(poolUsdc, "token1");
    const Lu = usdc.address.toLowerCase() === u0.toLowerCase()
      ? (targetBuck * sp) / Q96 : (targetBuck * Q96) / sp;
    const [lo, hi] = fullRangeTicks(SPACING[FEES.usdc]);
    await session.send(simlp, "mint", [pu, lo, hi, Lu, u0, u1],
                       { tag: `eq:seed:${t.sym}-usdc` });

    // TOKEN/BUCK basket pool (created + initialized by the basket).
    addedWeight += weights[i];
    const sequentialWeight = hasWeights ? (10_000n * weights[i] + addedWeight / 2n) / addedWeight : 0n;
    await session.send(basket, "addBasketToken",
      [erc20.address, t.dec, t.p0, sequentialWeight, FEES.buck], { tag: `eq:addBasketToken:${t.sym}` });
    const pb = await session.call(v3f, "getPool",
      [erc20.address, buck.address, FEES.buck]);
    await bind(pb, true, `eq:bind:pool-${t.sym}-buck`);

    // Stock the bootstrap inventory for the ordered deposits after the machine is wired.
    const seedTok = seedAmounts[i];
    if (seedTok) {
      await session.send(erc20, "mint", [me, seedTok], { tag: `eq:bootstrap-stock:${t.sym}` });
      await session.send(erc20, "approve", [basket.address, seedTok], { tag: `eq:bootstrap-approve:${t.sym}` });
    }
    tokens.push({ ...t, erc20, poolUsdc, seedTok,
                  poolBuck: session.contractAt(poolAbi, pb) });
  }

  // --- floating BUCK/USDC pool: SimLP is the BUCK-backed LP ------------
  // Mint funding with a 20% margin, on a face that covers it at the
  // resting K with a further 20%.
  const k0 = await session.call(kctrl, "buckK");
  // On the machine SimLP also seeds each TOKEN/BUCK pool, a tenth as deep.
  const seedBuck = targetBuck / 10n;
  const depth = targetBuckLp + seedBuck * BigInt(tokens.length);
  const mintAmt = depth * 12n / 10n;
  const face2 = (((mintAmt * E18) / k0) * 12n) / 10n;
  const FACE = 2n * depth > face2 ? 2n * depth : face2;
  const now = (await session.client.getBlock()).timestamp;
  const insurer = world.operator.account;
  const acceptInsurer = (proxy, tag) => session.send(proxy, "exec", [credit.address, encodeFunctionData({
    abi: credit.abi, functionName: "setCreditIssuer", args: [insurer.address, true] })], { tag });
  await acceptInsurer(simlp, "eq:simlp.acceptInsurer");
  await session.send(credit, "createCredit",
    [simlp.address, 0, FACE, 0n, 0, 0, now, 0], { tag: "eq:credit:simlp", account: insurer });
  await session.send(simlp, "exec",
    [buck.address, encodeFunctionData(
      { abi: buck.abi, functionName: "mint", args: [mintAmt] })],
    { tag: "eq:simlp-mint-buck", gas: 3_000_000n });
  await session.send(v3f, "createPool", [buck.address, usdc.address, FEES.ub],
                     { tag: "eq:createPool:buck-usdc" });
  const pub = await session.call(v3f, "getPool", [buck.address, usdc.address, FEES.ub]);
  const poolUB = session.contractAt(poolAbi, pub);
  const spU = sqrtPriceX96(buck.address, 1_000_000n, usdc.address, 1_000_000n);
  await session.send(poolUB, "initialize", [spU], { tag: "eq:init:buck-usdc" });
  await bind(pub, true, "eq:bind:pool-buck-usdc");
  const b0 = await session.call(poolUB, "token0");
  const b1 = await session.call(poolUB, "token1");
  const Lub = usdc.address.toLowerCase() === b0.toLowerCase()
    ? (targetBuckLp * spU) / Q96 : (targetBuckLp * Q96) / spU;
  const [loU, hiU] = fullRangeTicks(SPACING[FEES.ub]);
  await session.send(simlp, "mint", [pub, loU, hiU, Lub, b0, b1],
                     { tag: "eq:seed:buck-usdc" });

  // --- the basket machine: observer, policy, reference, upkeep, wheel ---
  // (BasketMachineIntegration.t.sol's wiring, at the control lab's settings.)
  let parts = null;
  // Seed and age the basket's pools: an independent LP's full-range
  // position in each, a tenth of the common depth, then the TWAP window.
  for (const t of tokens) {
    const unit = 10n ** BigInt(t.dec);
    const sp = sqrtPriceX96(t.erc20.address, unit, buck.address, t.p0);
    const t0 = await session.call(t.poolBuck, "token0");
    const t1 = await session.call(t.poolBuck, "token1");
    const L = buck.address.toLowerCase() === t0.toLowerCase()
      ? (seedBuck * sp) / Q96 : (seedBuck * Q96) / sp;
    const [lo, hi] = fullRangeTicks(SPACING[FEES.buck]);
    await session.send(simlp, "mint", [t.poolBuck.address, lo, hi, L, t0, t1],
                       { tag: `eq:seed:${t.sym}-buck` });
  }
  await advanceTime(world, MACHINE.settle);
  // The price book first: the venue hands K its sample while it is fresh.
  const parity = await session.deploy(artifacts("BasketReference"),
    [basket.address, MACHINE.interval, MACHINE.maxAge, MACHINE.deviationBp],
    { name: "BasketReference", gas });
  const marketLibraries = {
    "src/basket/BasketJubileeMath.sol:BasketJubileeMath": world.net.basketValuationLibrary.address,
    "src/basket/BasketMarketOps.sol:BasketMarketOps": world.net.basketMarketLibrary.address };
  const machineVenueName = protectedCore ? "ProtectedBasketVenueFacet" : "BasketVenueFacet";
  const venueArtifact = artifacts(machineVenueName);
  const machineVenue = await session.deploy(protectedCore ? linkArtifact(venueArtifact, marketLibraries) : venueArtifact,
    [parity.address],
    { name: machineVenueName, gas });
  await session.send(basket, "setVenue", [machineVenue.address],
                     { tag: "eq:setVenue:machine" });

  const observer = await session.deploy(artifacts("PairSignals"),
    [tokens.map((t) => t.erc20.address), [buck.address, usdc.address],
     [...tokens.map((t) => t.poolBuck.address), ...tokens.map((t) => t.poolUsdc.address)],
     ...MACHINE.observer],
    { name: "PairSignals", gas });
  // Each constituent's reference is the price it joined at, never a live one.
  const reference = tokens.map((t) =>
    BigInt(Math.round(Math.log(Number(t.p0) / 1e6) / LOG_TICK * 1e18)));
  const policy = await session.deploy(artifacts("PairRebalancePolicy"),
    [observer.address, basket.address, reference, MACHINE.sizing],
    { name: "PairRebalancePolicy", gas });
  await session.send(policy, "setSignalMode", [signalMode], { tag: "eq:setRebalanceMode" });
  const rebalanceMath = await session.deploy(artifacts("BasketRebalanceMath"), [], { name: "BasketRebalanceMath", gas });
  const sleeveModule = accumulation ? await session.deploy(linkArtifact(artifacts("BasketSleeveModule"),
    marketLibraries), [], { name: "BasketSleeveModule", gas }) : null;
  const upkeepName = protectedCore ? "BasketProtectedCoreUpkeep"
    : accumulation ? "BasketUpkeepAccumulation" : opts.pairTrading === false ? "BasketUpkeepMaintenanceControl" : "BasketUpkeepFacet";
  const upkeepArgs = protectedCore
    ? [sleeveModule?.address ?? "0x0000000000000000000000000000000000000000"]
    : [policy.address, parity.address, MACHINE.parityGain, MACHINE.parityGainDear,
      ...(sleeveModule ? [sleeveModule.address] : [])];
  const upkeep = await session.deploy(linkArtifact(artifacts(upkeepName), {
    ...marketLibraries, "src/basket/BasketRebalanceMath.sol:BasketRebalanceMath": rebalanceMath.address,
  }), upkeepArgs, { name: upkeepName, gas });
  const wheel = await session.deploy(artifacts("BasketMachineWheel"),
    [buck.address, usdc.address, me, 0, 0n], { name: "BasketMachineWheel", gas });
  // The book prices the routes through USDC from the wheel's arbitrage triangles.
  await session.send(parity, "setMarkets", [wheel.address], { tag: "eq:book.setMarkets" });
  await session.send(basket, "setEquityWheel", [upkeep.address], { tag: "eq:setEquityWheel" });
  // These two service bindings use their actual governed authorization
  // APIs, even though the registry harness is still needed for synthetic
  // SimLP/Universal Router infrastructure. Production registry acceptance
  // of the same APIs is separately covered by the contract suites.
  await session.send(basket, "authorizeIdentityBinding",
    [reg.address, me, g(operator.kp.pk), ct(operator.E)], { tag: "eq:basket.authorizeIdentity" });
  await bind(basket.address, true, "eq:bind:basket");
  await session.send(buck, "setApprovedCarryingIssuer", [basket.address, true],
    { tag: "eq:basket.approveCarryingIssuer" });
  await session.send(wheel, "authorizeIdentityBinding",
    [me, g(operator.kp.pk), ct(operator.E)], { tag: "eq:wheel.authorizeIdentity" });
  await bind(wheel.address, true, "eq:bind:wheel");
  await identityApprove(world, operator, { account: { address: wheel.address }, kp: operator.kp,
    fields: { given_name: "WorkWheel" } }, { allowance: 0n, rng: opts.rng });
  // The upkeep facet is written for a credit marked net: K bounds the
  // BUCKs the basket has let out, not those it holds beside its TOKEN.
  await session.send(basket, "setNetMark", [true], { tag: "eq:setNetMark" });
  await session.send(basket, "openCredit", [credit.address, MACHINE.creditFace],
                     { tag: "eq:basket.openCredit" });
  await session.send(basket, "setResponse", [MACHINE.response], { tag: "eq:setResponse" });
  if (opts.refreshBand) await session.send(basket, "setRefreshBand", opts.refreshBand, { tag: "eq:refreshBand" });
  if (opts.portfolioLimits !== false) {
    await session.send(basket, "setPortfolioLimits", [true], { tag: "eq:portfolioLimits" });
  }
  // Leave the protected basket cash for settling exits when the surviving recipe binds.
  if (opts.zeroWalletReserve ?? !protectedCore) {
    const params = [...await session.call(basket, "eq")];
    params[0] = params[1] = 0;
    await session.send(basket, "setEquityParams", [params], { tag: "eq:zeroWalletReserve" });
  }
  if (protectedCore) await session.send(basket, "enableProtectedCore", [], { tag: "eq:protected.enable" });
  const lending = opts.lending ? await deployLending(session, artifacts,
    { basket, buck, tokens, bind, gas, settings: opts.lending }) : null;
  const accumulationSleeve = accumulation ? await attachAccumulation(session, artifacts,
    { basket, tokens, gas, params: protectedCore
      ? { ...ACCUMULATION, warmupDays: opts.sleeveWarmup ?? 60, turn: true, credit: 50_000_000_000_000_000n } : ACCUMULATION }) : null;
  await session.send(basket, "setWheel", [wheel.address], { tag: "eq:setWheel" });
  if (opts.controllerHorizon !== undefined || opts.turnSeconds !== undefined) {
    const dt = Number(await session.call(kctrl, "dT"));
    const horizon = opts.controllerHorizon ?? BigInt(Math.max(2 * MACHINE.interval, dt, opts.turnSeconds));
    await session.send(kctrl, "setDTMax", [horizon], { tag: "eq:kctrl.setDTMax" });
  }
  await session.send(wheel, "setController", [kctrl.address], { tag: "eq:wheel.setController" });
  await session.send(wheel, "setEquity", [basket.address], { tag: "eq:wheel.setEquity" });
  const fund = world.net.fund;
  await session.send(wheel, "setValuationSource", [fund.address], { tag: "eq:wheel.setValuationSource" });
  await session.send(fund, "setValuationWheel", [wheel.address], { tag: "eq:fund.setValuationWheel" });
  await session.send(fund, "setInvestmentKeeper", [wheel.address], { tag: "eq:fund.setInvestmentKeeper" });
  // Use the existing bounded jobs; portfolio trades remain outside Buck's
  // lock. Optional basket-principal scheduling remains a policy parameter.
  const jubileePolicy = opts.jubileePolicy ?? { maturitySteps: 8, saleCapBp: 1000, slippageBp: 100,
    deferredBurnCap: targetBuck / 100n, retirementMinimum: 1_000_000n,
    retirementCap: 1_000_000n * 1_000_000n };      // burn the basket's idle BUCK, $1M a job (owner, 2026-11-21)
  await session.send(wheel, "setJubilee", [fund.address, jubileePolicy], { tag: "eq:wheel.setJubilee" });
  let desk = null, sample = parity;
  if (opts.withDesk) {
    desk = await session.deploy(linkArtifact(artifacts("BasketDesk"), marketLibraries),
      [buck.address, kctrl.address, basket.address, me], { name: "BasketDesk", gas });
    await bind(desk.address, false, "eq:bind:desk");
    await session.send(desk, "enableNetAccounting", [], { tag: "eq:desk.net" });
    await session.send(desk, "openCredit", [credit.address, MACHINE.creditFace], { tag: "eq:desk.credit" });
    await session.send(desk, "mirrorConstituents", [], { tag: "eq:desk.mirror" });
    const capital = 400_000n * 1_000_000n;
    for (const [i, t] of tokens.entries()) {
      const amount = capital * 10n ** BigInt(t.dec) / t.p0;
      await session.send(t.erc20, "mint", [me, amount], { tag: "eq:desk.fund" });
      await session.send(t.erc20, "approve", [desk.address, amount], { tag: "eq:desk.approve" });
      await session.send(desk, "capitalizeMonetary", [BigInt(i), amount], { tag: "eq:desk.capitalize" });
    }
    await session.send(desk, "setOpsParams", [[40, 1000, 1000, true]], { tag: "eq:desk.ops" });
    const budget = capital * BigInt(tokens.length);
    await session.send(desk, "setRiskBudget", [budget, budget / 4n, 500n], { tag: "eq:desk.risk" });
    sample = await session.deploy(artifacts("OuterBandDeskPolicy"),
      [parity.address, 300, 200, 2500, 40, 30], { name: "OuterBandDeskPolicy", gas });
    await session.send(desk, "setVenue", [machineVenue.address], { tag: "eq:desk.venue" });
    await session.send(desk, "setMonetaryDirector", [sample.address], { tag: "eq:desk.policy" });
    await session.send(desk, "setExecutionGuard", [sample.address], { tag: "eq:desk.guard" });
    await session.send(wheel, "setOps", [desk.address, sample.address], { tag: "eq:wheel.setOps" });
  }
  await session.send(wheel, "setSample", [sample.address], { tag: "eq:wheel.setSample" });
  if (desk) {
    await session.send(sample, "observe", [], { tag: "eq:bootstrap-sample" });
    if (!await session.call(parity, "fresh")) throw new Error("the wheel has no opening sample");
  }
  world.net.wheel = wheel;
  world.net.upkeep = upkeep;
  world.net.venue = machineVenue;
  parts = { observer, policy, parity, upkeep, wheel, desk, sample, accumulationSleeve, sleeveModule };
  const configureArb = async () => {
    await session.send(wheel, "setArb", [poolUB.address, basket.address,
      opts.arbCapBp ?? (desk ? 200 : 500), opts.arbMinEdgeBp ?? (desk ? 1 : 0)], { tag: "eq:arb.configure" });
    if (opts.arbFlash ?? !protectedCore) await session.send(wheel, "setArbFlash", [true], { tag: "eq:arb.flash" });
    for (const [i, t] of tokens.entries()) await session.send(wheel, "setTriangle",
      [BigInt(i), [t.erc20.address, t.poolBuck.address, t.poolUsdc.address, BigInt(i)]],
      { tag: `eq:arb.register:${t.sym}` });
  };
  if (desk && opts.wheelArb !== false) await configureArb();
  // A keeper pays up to the block for a tick (recommendation 77): a tick near K = 0 needs 13.9M gas,
  // and a 12M limit stopped five-year worlds in that regime instead of recording it.
  const TICK_GAS = 25_000_000n;
  world.turnWheel = async ({ tag } = {}) => {
    const base = tag ?? "eq:wheel";
    const receipts = [];
    world.lastWheelReceipts = receipts; // Keep confirmed prefixes on a later refusal.
    await session.send(wheel, "rearm", [], { tag: `${base}:rearm` });
    const bounded = await session.call(wheel, "arbRouteCount") > 0n;
    const slots = await session.call(wheel, "slotCount");
    let remaining = slots, budget = 12n, cursor = await session.call(wheel, "cursor");
    do {
      const scan = bounded ? (remaining < 4n ? remaining : 4n) : 0n;
      const receipt = await session.send(wheel, "tick", [bounded ? 1n : budget, scan],
        { tag: `${base}:tick:${receipts.length}`, gas: world.tickGas ?? TICK_GAS });
      receipts.push(receipt);
      const work = parseEventLogs({ abi: wheel.abi, logs: receipt.logs, eventName: "Ticked" })
        .reduce((sum, e) => sum + e.args.work, 0n);
      budget = work < budget ? budget - work : 0n;
      // Publish between batches: later jobs must see the current single
      // receipt key. This source remains read-only inside Buck operations.
      await session.send(wheel, "refreshValuation", [],
        { tag: `${base}:valuation:${receipts.length}`, expect: "either" });
      if (!bounded) break;
      const next = await session.call(wheel, "cursor");
      const delta = (next + slots - cursor) % slots;
      const examined = delta || (scan >= slots ? slots : 0n);
      if (!examined) break;
      remaining = examined < remaining ? remaining - examined : 0n;
      cursor = next;
    } while (remaining > 0n && budget > 0n);
    return receipts.at(-1);
  };
  /** Turns the wheel to completion: while its pending() view reads work, a tick toward the slot it
   *  names (tick(1, steps + 1), at most SETTLE_SCAN slots a transaction), the valuation published
   *  after each. pending() is an eth_call --
   *  no gas -- and exact on the machine's wheel (CompletionMemo): it reads false exactly when a
   *  tick would find nothing. Returns { receipts, settled }; settled is false only when maxTicks
   *  ran out first (Python: basket_machine.settle_receipts). */
  // The machine's tickAt (owner, 2026-11-20) runs the slot pending() names and passes nothing.
  const direct = wheel.abi.some((f) => f.type === "function" && f.name === "tickAt");
  world.settleWheel = async ({ tag, maxTicks = SETTLE_TICKS } = {}) => {
    const base = tag ?? "eq:wheel";
    const receipts = [];
    world.lastWheelReceipts = receipts;
    const count = direct ? await session.call(wheel, "slotCount", []) : 0n;
    for (let i = 0; i < maxTicks; i++) {
      const [due, steps] = await session.call(wheel, "pending", [], { gas: VIEW_GAS });
      if (!due) return { receipts, settled: true };
      if (direct) {
        const slot = ((await session.call(wheel, "cursor", [])) + steps) % count;
        receipts.push(await session.send(wheel, "tickAt", [slot],
          { tag: `${base}:tick:${i}`, gas: world.tickGas ?? TICK_GAS }));
      } else {
        // Toward the slot it names, at most SETTLE_SCAN slots a transaction (each slot passed
        // evaluates its view on-chain; an arbitrage plan is costly): the bounded rotation's rule.
        receipts.push(await session.send(wheel, "tick", [1n, steps + 1n < SETTLE_SCAN ? steps + 1n : SETTLE_SCAN],
          { tag: `${base}:tick:${i}`, gas: world.tickGas ?? TICK_GAS }));
      }
      await session.send(wheel, "refreshValuation", [], { tag: `${base}:valuation:${i}`, expect: "either" });
    }
    const [due] = await session.call(wheel, "pending", [], { gas: VIEW_GAS });
    return { receipts, settled: !due };
  };

  // The wheel pairs the opening deposits with BUCKs the basket issues.
  if (protectedCore) {
    if (opts.beforeFirstDeposit) await opts.beforeFirstDeposit({ basket, buck, amount: openingBuck });
    const execute = (target, functionName, args) => session.send(simlp, "exec", [target.address,
      encodeFunctionData({ abi: target.abi, functionName, args })], { tag: `eq:protected.${functionName}`, gas });
    await execute(buck, "approve", [basket.address, openingBuck]);
    await execute(basket, "deposit", [buck.address, openingBuck, 1n]);
  } else if (opts.beforeFirstDeposit) {
    const { token, amount } = bootstrapDeposits[0];
    await opts.beforeFirstDeposit({ basket, buck, token, amount, market: tokens[token] });
  }
  for (const { token, amount } of bootstrapDeposits) {
    const t = tokens[token];
    await session.send(basket, "depositToken", [t.erc20.address, amount, 0n],
                       { tag: `eq:bootstrap-deposit:${t.sym}`, gas: 3_000_000n });
  }
  if (desk) {
    const sampled = await session.call(sample, "lastSampleAt");
    const now = (await session.client.getBlock()).timestamp;
    const due = sampled + BigInt(MACHINE.interval);
    if (due > now) await advanceTime(world, due - now);
  }
  for (let turn = 0, turns = protectedCore ? 1 : desk ? 2 : 8; turn < turns; turn++) {
    if (!desk) await advanceTime(world, MACHINE.interval + 1);
    await world.turnWheel({ tag: `eq:bootstrap-wheel:${turn}` });
    if (protectedCore) break;
    if (desk) {
      const didWork = world.lastWheelReceipts.some((receipt) =>
        parseEventLogs({ abi: wheel.abi, logs: receipt.logs, eventName: "Ticked" }).some(({ args }) => args.work > 0n));
      if (!didWork) break;
      continue;
    }
    const placed = await Promise.all(tokens.map((_, i) =>
      session.call(basket, "liquidityOf", [BigInt(i)])));
    if (placed.every((l) => l > 0n)) break;
    if (turn === 7) throw new Error("the wheel did not pair the bootstrap deposits");
  }
  if (opts.wheelArb !== false) {
    if (!desk) await configureArb();
    // The book reads these routes' TWAPs: their pools keep the basket's observations.
    await session.send(parity, "widen", [], { tag: "eq:book.widen", gas: 30_000_000n });
  }

  // --- the real router, identity-bound ---------------------------------
  const weth = await session.deploy(artifacts("WETH9"), [], { name: "WETH9", gas });
  const permit2 = await session.deploy(artifacts("Permit2"), [], { name: "Permit2", gas });
  const router = await deployUniversalRouter(session, opts.urArtifact,
    { weth: weth.address, v3Factory: v3f.address,
      ...(permit2 ? { permit2: permit2.address } : {}),
      poolInitCode: artifacts("UniswapV3Pool").bytecode });
  await bind(router.address, true, "eq:bind:router");
  const swapGuard = await session.deploy(artifacts("BuckNetSwapGuard"),
    [buck.address, usdc.address, v3f.address], { name: "BuckNetSwapGuard", gas });

  // --- reference feeds (the whales' walks; refUsd's ground truth) ------
  // The reference prices: given paths (opts.feeds, one array of quote base units per whole TOKEN a
  // day per constituent), or seeded walks from each first price.
  const feeds = opts.feeds ?? tokens.map((t, i) => seededWalk({
    seed: (opts.feedSeed ?? 0xF00D5) + i, start: t.p0,
    stepBp: opts.stepBp ?? 80, steps: opts.feedDays ?? 4000 }));
  if (feeds.length !== tokens.length) throw new Error("opts.feeds needs one price path per constituent");

  Object.assign(world, {
    v3f, basket, usdc, simlp, tokens, poolUB, router, weth, permit2, swapGuard, feeds, lending,
    fees: FEES, series: [], _proxies: new Map(),
    receipts: protectedCore ? 1 : bootstrapDeposits.length,
    basketOpeningBuck: protectedCore || opts.bootstrapDeposits ? null : basketOpening,
    basketKind: kind,
    basketGas: protectedCore ? 15_000_000n : 5_000_000n,
    machine: parts,
    wheel: parts?.wheel ?? null,
  });
  if (protectedCore) {
    world.protectedCore = async () => {
      const vault = await session.call(basket, "protectedCoreVault");
      return Promise.all(tokens.map(async (token, i) => {
        const [subscribed, required, held] = await session.call(basket, "protectedCoreState", [BigInt(i)]);
        const physical = await session.call(token.erc20, "balanceOf", [vault]);
        return { vault, subscribed, required, held, physical };
      }));
    };
  }
  const execute = (owner, contract, name, args, opts = {}) =>
    session.send(session.contractAt(artifacts("SimLP").abi, owner.address ?? owner), "exec",
      [contract.address, encodeFunctionData({ abi: contract.abi, functionName: name, args })],
      { gas: contract === basket ? world.basketGas : 5_000_000n, ...opts });
  // Read-only twin of execute: eth_call the same holder proxy and discard
  // its writes. Backends differ on a direct call whose sender has code.
  const simulate = (owner, contract, name, args, { blockNumber } = {}) => session.client.readContract({
    address: owner.address ?? owner, abi: artifacts("SimLP").abi, functionName: "exec",
    args: [contract.address, encodeFunctionData({ abi: contract.abi, functionName: name, args })], blockNumber });
  const executeCredit = (owner, contract, name, args) =>
    execute(owner, contract, name, args, { tag: `credit:${name}` });
  world.netCreditOps = netCreditOps(session, world.net, executeCredit, { simulate });
  world.netMarket = { usdc, v3f, pool: poolUB, router, permit2, guard: swapGuard, fee: FEES.ub, execute, simulate };
  world.netSettlementOps = settlementOps(session, usdc, { execute });

  // ==== agent-facing op helpers (the doctrine's plumbing layer) ========

  const erc20At = (addr) => session.contractAt(erc20Art.abi, addr);
  world.holderAddress = (account) =>
    world._proxies.get(account.address)?.address ?? account.address;

  world.spotUB = async () => spotFromSqrtPriceX96(
    (await session.call(poolUB, "slot0"))[0], buck.address, 6, usdc.address);
  world.spotUsd = async (i) => spotFromSqrtPriceX96(
    (await session.call(tokens[i].poolUsdc, "slot0"))[0],
    tokens[i].erc20.address, tokens[i].dec, usdc.address);
  world.spotBuck = async (i) => spotFromSqrtPriceX96(
    (await session.call(tokens[i].poolBuck, "slot0"))[0],
    tokens[i].erc20.address, tokens[i].dec, buck.address);
  world.bvib = async () => session.call(basket, "basketValueInBuck");
  world.K = async () => session.call(kctrl, "buckK");
  world.usdcForBuck = async (buckOut) =>
    (buckOut * (await world.spotUB()) / 1_000_000n) * 102n / 100n;
  world.refUsd = (i, day, amount) =>
    (amount * feeds[i][day % feeds[i].length]) / 10n ** BigInt(tokens[i].dec);

  /** The fiat bridge in: income, endowments (MockERC20 mint). */
  world.fiatIn = (account, amount, { tag } = {}) =>
    session.send(usdc, "mint", [world.holderAddress(account), amount],
                 { tag: tag ?? "eq:fiat-in" });

  /** Simulation-only per-holder public ordinary proxy; it explicitly
   *  accepts the same insurer/pool used to create its facilities. */
  world.proxyFor = async (account) => {
    let p = world._proxies.get(account.address);
    if (!p) {
      p = await session.deploy(artifacts("SimLP"), [],
        { name: "HolderProxy", gas });
      await bind(p.address, false, "eq:bind:proxy");
      await acceptInsurer(p, "eq:proxy.acceptInsurer");
      world._proxies.set(account.address, p);
    }
    return p;
  };

  /** Pledge zero-premium credit and mint the requested spendable BUCK. */
  world.pledge = async (account, face, { tag, spendable = face } = {}) => {
    const p = await world.proxyFor(account);
    const ts = (await session.client.getBlock()).timestamp;
    await session.send(credit, "createCredit",
      [p.address, 0, face, 0n, 0, 0, ts, 0], { tag: `${tag}:credit`, account: insurer });
    await session.send(p, "exec",
      [buck.address, encodeFunctionData(
        { abi: buck.abi, functionName: "mint", args: [spendable] })],
      { tag: `${tag}:activate`, gas: 3_000_000n });
    return p;
  };

  // ==== insured-credit ops: the AUDITED debtor's plumbing ==============
  //
  // The honest issuance channel proven by the Python ledger audit
  // (test_debtor_ledger.py): premium-bearing credits make Buck.mint's
  // funding-factor gate REAL, tranches activate against unactivated
  // face, the liability is quoted net of BuckCredit's Jubilee aging,
  // and the unwind bites only below USD par, sized so the buy itself
  // cannot lift the pool past par.

  world._credits = new Map();

  /** Pledge insured assets as PREMIUM-BEARING credits (no upfront mint:
   *  tranches activate later through the live funding gate). */
  world.pledgeInsured = async (account, faces, premiumBp, { tag } = {}) => {
    const p = await world.proxyFor(account);
    const ts = (await session.client.getBlock()).timestamp;
    for (const face of faces) {
      await session.send(credit, "createCredit",
        [p.address, 0, face, 0n, 0, 0, ts, Number(premiumBp)],
        { tag: `${tag}:credit`, account: insurer });
    }
    const ids = [];
    for (let i = 0; i < faces.length; i++) {
      ids.push(await session.call(credit, "tokenOfOwnerByIndex",
                                  [p.address, BigInt(i)]));
    }
    world._credits.set(account.address, ids);
    return p;
  };

  /** The debtor's chain truth in one read: drawn / limit / held /
   *  unactivated face / the Jubilee relief quote (the lien melts:
   *  Buck.reliefOf, ~2%/yr of the drawn balance) / spendable (the
   *  activated headroom, limit - drawn) / capacity (the spendable the
   *  unactivated face can still deliver: K - e per unit, e the premium's
   *  deposit) / headroom (spendable + capacity: the most it can draw). */
  world.creditState = async (account) => {
    const me = world.holderAddress(account);
    const ids = world._credits.get(account.address) ?? [];
    const book = await world.netCreditOps.markHousehold(me, ids);
    const available = await world.netCreditOps.quoteHouseholdActivatedCapacity(me, ids);
    return { drawn: book.state.issued, limit: book.creditLimit, held: book.state.spendable,
      spendable: book.state.spendable, unactivated: available.unactivatedPresent,
      capacity: available.capacity, headroom: book.state.spendable + available.capacity,
      jub: book.reliefScaled / (10n ** 36n), deposit: book.state.premiumNominal,
      insuranceAge: book.state.premiumNominal - book.premiumNetScaled / (10n ** 36n) };
  };

  /** The Buck.mint argument that makes `tranche` spendable: what it
   *  needs beyond the headroom already activated, or MINT_MAX (all the
   *  credits give) once that is within 1% of their capacity -- K moves a
   *  little before the mint runs.  0n when the headroom covers it. */
  world.mintArg = async (account, tranche) => {
    const cs = await world.creditState(account);
    const need = tranche > cs.spendable ? tranche - cs.spendable : 0n;
    if (need === 0n) return 0n;
    return need * 100n >= cs.capacity * 99n ? MINT_MAX : need;
  };

  /** What the funding gate demands before the mint that makes `tranche`
   *  spendable: quoteMint's insurance principal scaled by the
   *  fundingFactor a mint sent now would face, less what the holder's
   *  balanceOf already covers.  Buck.mint runs the controller's cycle
   *  before it reads the factor, so this runs it first (anyone may): a
   *  factor from the last cycle is up to a day old, and at its slope half
   *  a percent in the BUCK is an eighth of a deposit.  Half a percent
   *  over, since the gate is strict. */
  world.gateShortfall = async (account, tranche) => {
    const me = world.holderAddress(account);
    const ids = world._credits.get(account.address) ?? [];
    const arg = await world.mintArg(account, tranche);
    if (arg === 0n) return { required: 0n, shortfall: 0n };
    await session.send(kctrl, "compute", [], { tag: "gate:compute", expect: "either" });
    const quote = await session.call(buck, "quoteMint", [arg, ids]);
    const ff = await session.call(kctrl, "fundingFactor");
    const required = (quote[1] * ff) / E18 * 1005n / 1000n;
    const bal = await session.call(buck, "balanceOf", [me]);
    return { required, shortfall: required > bal ? required - bal : 0n };
  };

  /** Buy the BUCKs the gate asks before `tranche` can be minted, with at
   *  most `budget` dollars: the shortfall at the pool's price, a percent
   *  and a dollar over.  When the budget does not reach, the tranche is
   *  cut to the share it does fund -- so a dearer gate (a cheaper BUCK)
   *  slows a debtor in proportion, and one with nothing to spend waits
   *  and buys nothing.  Returns {tranche, spend, got}: the tranche to
   *  mint (0n: wait). */
  world.buyForGate = async (account, tranche, budget, opts2 = {}) => {
    const E6 = 10n ** 6n;
    const price = await world.spotUB();
    const cost = (s) => s * price / E6 * 101n / 100n + E6;
    let { shortfall } = await world.gateShortfall(account, tranche);
    if (shortfall > 0n && cost(shortfall) > budget) {
      tranche = tranche * budget / cost(shortfall) * 98n / 100n;
      if (tranche < E6) return { tranche: 0n, spend: 0n, got: 0n };
      ({ shortfall } = await world.gateShortfall(account, tranche));
      if (shortfall > 0n && cost(shortfall) > budget) return { tranche: 0n, spend: 0n, got: 0n };
    }
    if (shortfall === 0n) return { tranche, spend: 0n, got: 0n };
    const spend = cost(shortfall);
    return { tranche, spend, got: await world.buyBuck(spend, account, opts2) };
  };

  /** The dollars a household finds for the insurance deposit of
   *  refinancing `amount`, from savings or a relative: the deposit that
   *  mint would pay, at the pool's price.  Arrives on the fiat rail.  A
   *  household about to retire a debt that bears interest does the
   *  arithmetic and finds it; with none it cannot hold the BUCKs the
   *  funding gate asks, and is shut out while the BUCK is near parity. */
  world.findDepositCash = async (account, amount) => {
    const ids = world._credits.get(account.address) ?? [];
    const cs = await world.creditState(account);
    if (cs.capacity === 0n || amount === 0n) return 0n;
    const arg = amount * 100n >= cs.capacity * 99n ? MINT_MAX : amount;
    const quote = await session.call(buck, "quoteMint", [arg, ids]);
    const cash = quote[1] * (await world.spotUB()) / 10n ** 6n;
    if (cash > 0n) await world.fiatIn(account, cash, { tag: "debtor:found-cash" });
    return cash;
  };

  /** Activate what makes `tranche` spendable, through the REAL gate
   *  (nothing, when the activated headroom covers it).  Returns {ok,
   *  premium} -- premium is the insurance principal drawn (signed delta);
   *  a revert is the gate saying "save more" (the caller's throttle). */
  world.mintTranche = async (account, tranche, { tag } = {}) => {
    const p = world._proxies.get(account.address);
    const arg = await world.mintArg(account, tranche);
    if (arg === 0n) return { ok: true, premium: 0n };
    const before = await session.call(buck, "signedBalanceOf", [p.address]);
    const rcpt = await session.send(p, "exec",
      [buck.address, encodeFunctionData(
        { abi: buck.abi, functionName: "mint", args: [arg] })],
      { tag, gas: 3_000_000n, expect: "either" });
    if (rcpt.status !== "success") return { ok: false, premium: 0n };
    const after = await session.call(buck, "signedBalanceOf", [p.address]);
    return { ok: true, premium: before > after ? before - after : 0n };
  };

  /** The most BUCKs a sale can put into the BUCK/dollar pool while moving
   *  its price by at most `bp`: adding dx to a reserve x moves the price
   *  by about 2 dx / x.  A debtor retiring a loan that bears interest is
   *  paced by this, the market's depth, and not by the calendar. */
  world.sellBite = async (bp) =>
    (await session.call(buck, "balanceOf", [poolUB.address])) * bp / 20_000n;

  /** Sell capped by the live spendable balance (held + unused credit). */
  world.sellBuckCapped = async (buckIn, account, opts2 = {}) => {
    const me = world.holderAddress(account);
    const sp = await session.call(buck, "balanceOf", [me]);
    const amt = buckIn < sp ? buckIn : sp;
    if (amt < 10n ** 6n) return { sold: 0n, got: 0n };
    return { sold: amt, got: await world.sellBuck(amt, account, opts2) };
  };

  /** The unwind bite: the pool's USDC spot and the largest BUCK buy
   *  that cannot lift it past par -- buying x of reserve r moves spot p
   *  to p*(r/(r-x))^2, which stays <= 1 for x <= r*(1-sqrt(p)). */
  world.unwindBite = async () => {
    const spot = await world.spotUB();
    const reserve = await session.call(buck, "balanceOf", [poolUB.address]);
    const E6 = 10n ** 6n;
    if (spot >= E6) return { spot, capBuck: 0n };
    const cap = (reserve * (E6 - isqrt(spot * E6))) / E6;
    return { spot, capBuck: cap };
  };

  /** Swap along a [token, fee, token, ...] path through the REAL router
   *  (pre-fund route); returns the output-token delta at the holder. */
  world.route = async (path, amountIn, account, { tag } = {}) => {
    const holder = world.holderAddress(account);
    const proxy = world._proxies.get(account.address);
    const tokenIn = erc20At(path[0]);
    const tokenOut = erc20At(path[path.length - 1]);
    const before = await session.call(tokenOut, "balanceOf", [holder]);
    if (proxy) {
      await session.send(proxy, "exec",
        [path[0], encodeFunctionData({ abi: erc20Art.abi,
          functionName: "transfer", args: [router.address, amountIn] })],
        { tag: `${tag}:fund` });
    } else {
      await session.send(tokenIn, "transfer", [router.address, amountIn],
                         { account, tag: `${tag}:fund` });
    }
    const [commands, inputs] = urExecArgs(holder, amountIn, encodePath(path));
    await session.send(router, "execute", [commands, inputs],
                       { tag, gas: 1_500_000n });
    return (await session.call(tokenOut, "balanceOf", [holder])) - before;
  };

  world.buyBuck = (usdcIn, account, opts2 = {}) => world.route(
    [usdc.address, FEES.ub, buck.address], usdcIn, account, opts2);
  world.sellBuck = (buckIn, account, opts2 = {}) => world.route(
    [buck.address, FEES.ub, usdc.address], buckIn, account, opts2);

  /** Buy TOKEN i with USDC via the better-quoted route (direct vs
   *  through BUCK), quoted client-side from spots + fees. */
  world.buyTokenBest = async (i, usdcIn, account, opts2 = {}) => {
    const t = tokens[i];
    const unit = 10n ** BigInt(t.dec);
    const [pTU, pUB, pTB] = await Promise.all(
      [world.spotUsd(i), world.spotUB(), world.spotBuck(i)]);
    const direct = (usdcIn * unit / pTU) * 9970n / 10000n;
    const buckOut = (usdcIn * 1_000_000n / pUB) * 9995n / 10000n;
    const viaBuck = (buckOut * unit / pTB) * 9970n / 10000n;
    const path = viaBuck > direct
      ? [usdc.address, FEES.ub, buck.address, FEES.buck, t.erc20.address]
      : [usdc.address, FEES.usdc, t.erc20.address];
    const out = await world.route(path, usdcIn, account, opts2);
    return { out, viaBuck: viaBuck > direct };
  };

  /** The equity basket pays its exits in BUCK, and Buck lets a public
   *  contract send a private holder BUCK only once that holder has made the
   *  identity-bound approval of it.  Made once, at the holder's first
   *  deposit, for a holder registered through this world. */
  const approved = new Set();
  const basketParty = { kp: operator.kp, account: { address: basket.address },
                        fields: { given_name: "BuckBasket" } };
  world.approveBasket = async (account) => {
    const key = account.address.toLowerCase();
    if (approved.has(key) || world._proxies.has(account.address)) return;
    const holder = identityOf(world, account.address);
    if (!holder) throw new Error(`${account.address} is not registered: it cannot be paid BUCK`);
    await identityApprove(world, holder, basketParty);
    approved.add(key);
  };

  /** Deposit TOKEN i into the basket; returns {receiptId}.  The pro-rata
   *  basket mints BUCK and LPs the pair at once; the equity basket holds
   *  the TOKEN until its wheel next turns and pairs it. */
  world.basketDeposit = async (i, amount, account, { tag } = {}) => {
    const t = tokens[i];
    await world.approveBasket(account);
    await session.send(t.erc20, "approve", [basket.address, amount],
                       { account, tag: `${tag}:approve` });
    const rcpt = await session.send(basket, "depositToken",
      [t.erc20.address, amount, 0n],
      { account, tag, gas: 3_000_000n });
    const log = rcpt.logs.find((l) =>
      l.address.toLowerCase() === basket.address.toLowerCase()
      && l.topics[0] === DEPOSITED_TOPIC);
    world.receipts += 1;
    return { receiptId: BigInt(log.topics[2]) };
  };

  /** basketDeposit for proxy holders (credit-drawing debtors): the
   *  tokens live at the proxy, so approval and deposit exec through it;
   *  the receipt lands on the proxy.  EOA holders fall through. */
  world.basketDepositAs = async (i, amount, account, { tag } = {}) => {
    const p = world._proxies.get(account.address);
    if (!p) return world.basketDeposit(i, amount, account, { tag });
    const t = tokens[i];
    await session.send(p, "exec",
      [t.erc20.address, encodeFunctionData({ abi: erc20Art.abi,
        functionName: "approve", args: [basket.address, amount] })],
      { tag: `${tag}:approve` });
    const rcpt = await session.send(p, "exec",
      [basket.address, encodeFunctionData({ abi: basket.abi,
        functionName: "depositToken", args: [t.erc20.address, amount, 0n] })],
      { tag, gas: 3_000_000n });
    const log = rcpt.logs.find((l) =>
      l.address.toLowerCase() === basket.address.toLowerCase()
      && l.topics[0] === DEPOSITED_TOPIC);
    world.receipts += 1;
    return { receiptId: BigInt(log.topics[2]) };
  };

  /** Redeem a receipt in full; returns the USD value received (token at
   *  the day's spot + BUCK at the floating spot), 6-dec. */
  world.basketRedeem = async (receiptId, account, { tag } = {}) => {
    const holder = world.holderAddress(account);
    const before = await Promise.all([
      session.call(buck, "balanceOf", [holder]),
      ...tokens.map((t) => session.call(t.erc20, "balanceOf", [holder]))]);
    await session.send(basket, "redeem", [receiptId, 10_000n],
                       { account, tag, gas: 5_000_000n });
    const after = await Promise.all([
      session.call(buck, "balanceOf", [holder]),
      ...tokens.map((t) => session.call(t.erc20, "balanceOf", [holder]))]);
    let usd = (after[0] - before[0]) * (await world.spotUB()) / 1_000_000n;
    for (let i = 0; i < tokens.length; i++) {
      usd += (after[i + 1] - before[i + 1]) * (await world.spotUsd(i))
           / 10n ** BigInt(tokens[i].dec);
    }
    return usd;
  };

  /** Mark a receipt to market: its shares at the share price, in BUCK, at the floating spot. */
  world.receiptValueUsd = async (receiptId, day) =>
    (await session.call(basket, "valueOf", [receiptId])) * (await world.spotUB()) / 1_000_000n;

  /** Sample the loop's observables into world.series (chart food):
   *  the controller pair (K, fundingFactor), the peg observable, and
   *  every pool's spot beside its reference. */
  world.record = async (day) => {
    const [K, bvib, spotUB, ff] = await Promise.all(
      [world.K(), world.bvib(), world.spotUB(),
       session.call(kctrl, "fundingFactor")]);
    const spots = await Promise.all(tokens.map((_, i) => world.spotUsd(i)));
    const spotsBuck = await Promise.all(tokens.map((_, i) => world.spotBuck(i)));
    const refs = tokens.map((_, i) => feeds[i][day % feeds[i].length]);
    world.series.push({ day, K, bvib, spotUB, ff, spots, spotsBuck, refs });
  };

  return installHouseholdOps(world);
}

/** FIRST in agent order. Pin each day to one epoch so keeper settlement
 *  and mined transaction seconds do not accumulate into extra bank days.
 *  Repeating a day's clock is idempotent; overrunning a whole day fails.
 *  With ticksPerDay > 1, tick k of a day starts k / ticksPerDay of a day in
 *  (unless the day's work has already passed that time). */
export class DayClock {
  constructor({ ticksPerDay = 1 } = {}) {
    if (!Number.isSafeInteger(ticksPerDay) || ticksPerDay < 1) throw new Error("ticksPerDay must be a positive integer");
    this.ticksPerDay = ticksPerDay;
  }
  async act(world, day, tick) {
    if (!Number.isSafeInteger(day) || day < 0 || !Number.isSafeInteger(tick) || tick < 0) throw new Error("invalid simulation clock day/tick");
    if (tick !== 0) {
      if (world.householdEpoch === undefined || tick >= this.ticksPerDay) return;
      const now = (await world.session.client.getBlock()).timestamp;
      const target = world.householdEpoch + BigInt(day) * BigInt(DAY) + BigInt(tick) * BigInt(DAY) / BigInt(this.ticksPerDay);
      if (target > now) await advanceTime(world, target - now);
      return;
    }
    const now = (await world.session.client.getBlock()).timestamp;
    // Preserve the existing first-day advance; all households then share
    // that day's start, including households that arrive on later days.
    world.householdEpoch ??= now + BigInt(DAY) - BigInt(day) * BigInt(DAY);
    if (typeof world.householdEpoch !== "bigint" || world.householdEpoch < 0n) throw new Error("invalid simulation clock epoch");
    const target = world.householdEpoch + BigInt(day) * BigInt(DAY);
    if (now >= target + BigInt(DAY)) throw new Error("simulation work exceeded its calendar day");
    if (target > now) await advanceTime(world, target - now);
  }
}

/** Turns the basket machine's work wheel once a tick, after the market's
 *  agents: it samples parity, steps K, and lets the basket pair what waits
 *  and work its constituents toward their targets.  Anyone may turn it.
 *  It first lets the pools' averages take in the tick's trades, as a real
 *  keeper arriving a few minutes later would find them.  The basket's own
 *  trades then move its pools, so the arbitrageur given as opts.arb makes
 *  a second pass after the turn (the control lab's order: arbitrage, the
 *  wheel, arbitrage).  Does nothing on the pro-rata basket, which has no
 *  wheel. */
export class WheelKeeper {
  /** opts.complete: turn the wheel to completion (world.settleWheel): tick while its pending() view
   *  reads work, up to opts.maxTicks a tick -- every arbitrage the forcing opened and every response
   *  the basket owes is taken before the tick ends. Otherwise one bounded rotation (turnWheel).
   *  Its last tick's ticks, the work they did and whether the wheel settled are in .turns, .work
   *  and .settled. */
  constructor({ arb = null, complete = false, maxTicks = SETTLE_TICKS } = {}) {
    Object.assign(this, { arb, complete, maxTicks });
    this.responseCounters = {};
    this.turns = 0;
    this.work = 0n;
    this.settled = true;
  }
  async act(world, day, tick) {
    if (!world.wheel) return;
    await advanceTime(world, MACHINE.settle);
    const tag = `wheel:d${day}t${tick}`;
    if (this.complete) ({ settled: this.settled } = await world.settleWheel({ tag, maxTicks: this.maxTicks }));
    else await world.turnWheel({ tag });
    const receipts = world.lastWheelReceipts ?? [];
    for (const receipt of receipts) {
      const events = parseEventLogs({ abi: world.net.upkeep.abi, logs: receipt.logs, eventName: "Responded" });
      for (const { address, args } of events) {
        if (address.toLowerCase() !== world.basket.address.toLowerCase() || Number(args.action) !== 8) continue;
        const c = this.responseCounters;
        c.wh_eq_refresh = (c.wh_eq_refresh ?? 0n) + args.buySpent;
        c.wh_eq_refresh_n = (c.wh_eq_refresh_n ?? 0) + 1;
        const key = `wh_eq_refresh_${args.buy}_n`;
        c[key] = (c[key] ?? 0) + 1;
      }
    }
    this.turns = receipts.length;
    this.work = receipts.reduce((sum, r) => sum + parseEventLogs(
      { abi: world.wheel.abi, logs: r.logs, eventName: "Ticked" }).reduce((s, e) => s + e.args.work, 0n), 0n);
    if (this.arb) await this.arb.act(world, day, tick);
  }
}

/** Advances the PID every tick -- compute() is permissionless and
 *  no-ops until dT has elapsed, exactly the Python PidKeeperAgent. */
export class PidKeeper {
  async act(world, day, tick) {
    await world.session.send(world.kctrl, "compute", [],
                             { tag: `pid:compute:d${day}` });
  }
}
