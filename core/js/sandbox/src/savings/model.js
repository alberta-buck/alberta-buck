// The Savings tab's arithmetic, apart from the page so node can test it:
// where the world is, what a frame says, and what a receipt is worth.
//
// Units, as the server sends them (alberta_buck/sim/snapshot.py): prices in
// micro-USD (refUsd, spotUsdc, buck_usd) or micro-BUCK (spotBuck) per whole
// TOKEN; basketVal and buckK 1e18 fixed point (strings past 2^53); BUCK
// amounts 6-decimal base units; the savings block sv (server.py _savings):
// a pro-rata basket's O / S / P / B / T in BUCK base units, an equity
// basket's share price sp (1e18), treasury cut lam (bp) and exit charge chg
// (1e18); D a plain ratio either way.

/** The world's base URL: ?sim= wins, then the one this browser was told to
 *  use (World settings), then the page's own configuration (sim-server.json:
 *  "same-origin" when the sim server serves the page, or a server's URL),
 *  then a local server. */
export function serverBase({ param, configured, saved, location }) {
  const fromLoc = () => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`;
  const pick = param || saved || configured || "ws://127.0.0.1:8797";
  return pick === "same-origin" ? fromLoc() : pick.replace(/\/+$/, "");
}

/** The three channels of one world.  `sets` are applied only when the world
 *  is built (the first connection to a new session id). */
export function channels(base, sid, sets = {}) {
  const q = Object.entries(sets).filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `set=${encodeURIComponent(`${k}=${v}`)}`);
  const at = `${base}/s/${encodeURIComponent(sid)}`;
  return {
    frames: `${at}/frames?${["lite=1", "replay=1", ...q].join("&")}`,
    control: `${at}/control`,
    rpc: `${at}/rpc`,
  };
}

/** A fresh, unguessable session id: whoever holds it can drive the world. */
export function newSid(rand = (n) => crypto.getRandomValues(new Uint8Array(n))) {
  return [...rand(12)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const big = (v) => (v === null || v === undefined ? 0n : BigInt(v));
const e18 = (v) => Number(big(v)) / 1e18;
/** BUCK base units (6 decimals) as BUCK; null stays null (no source). */
const bk = (v) => (v === null || v === undefined ? null : Number(big(v)) / 1e6);

/** A growth from `a` to `b` over `days`, a year's worth (compounded). */
export function annualized(a, b, days) {
  if (!(a > 0) || !(b > 0) || !(days > 0)) return null;
  return (b / a) ** (365 / days) - 1;
}

/** Annualized change between observed share prices once a month of marks exists. */
export function annualizedSavings(rows) {
  const first = rows.find((r) => r.D > 0);
  const last = rows.at(-1);
  if (!first || last.day - first.day < 30) return null;
  return annualized(first.D, last.D, last.day - first.day);
}

/** BUCK's premium over its basket, %: the older desk's signal (the common
 *  mode on its 20-day rung, sign flipped), or the basket machine's (its parity
 *  reference: the basket's cost in BUCK as last sampled, 1e18). */
function premiumOf(f) {
  if (f.mk_cm !== undefined && f.mk_cm !== null) return -Number(f.mk_cm) / 1e11;
  const cost = Number(f.eq_signal_raw ?? 0);
  return cost > 0 ? (1e18 / cost - 1) * 100 : null;
}

/** One frame, cut down to what the tab draws (a few dozen numbers). */
export function row(f) {
  const sv = f.sv ?? {};
  const hh = f.households;
  const core = f.protected_core;
  const basketDiagnostics = {
    eq_token_exposure: f.eq_token_exposure, eq_net_issued: f.eq_net_issued,
    eq_hard_limit: f.eq_hard_limit, eq_ceiling: f.eq_ceiling,
    eq_signal_raw: f.eq_signal_raw, book_net_issued: f.book_net_issued, book_ceiling: f.book_ceiling,
    basket_cash: sv.Q, basket_relief: sv.relief, sleeve_value: f.sleeve_value,
  };
  const marketDiagnostics = f.market_diagnostics || Object.values(basketDiagnostics).some((value) => value != null)
    ? { ...f.market_diagnostics, ...Object.fromEntries(Object.entries(basketDiagnostics)
      .map(([key, value]) => [key, value == null ? null : String(value)])) }
    : null;
  const weights = f.eq_w?.length && f.eq_w.length === f.eq_lean?.length
    ? f.eq_w.map((w, i) => [w / 10000, f.eq_lean[i] / 10000]) : (f.poolWeights ?? []);
  return {
    day: f.day,
    ref: f.refUsd ?? [], su: f.spotUsdc ?? [], sb: f.spotBuck ?? [],
    weights,
    bu: (f.buck_usd ?? 0) / 1e6,                   // USD per BUCK, the pool
    marketDiagnostics,
    bv: e18(f.basketVal),                          // the basket, in BUCK
    k: e18(f.buckK),
    supply: Number(big(f.supply)) / 1e6,
    supplyBreakdown: f.supply_breakdown ?? null,
    basketOwnership: f.basket_ownership ?? null,
    openingDepositor: f.opening_depositor ?? null,
    ownerCohorts: f.owner_cohorts ?? null,
    communityLiquidity: f.community_liquidity ?? null,
    liveSettings: f.live_settings ?? null,
    liveChanges: f.live_changes ?? null,
    bootstrapExit: f.bootstrap_exit ?? null,
    D: sv.D ?? null, O: sv.O ?? null, S: sv.S ?? null, P: sv.P ?? null, B: sv.B ?? null,
    T: sv.T ?? null,
    kind: sv.kind ?? null, sp: sv.sp ?? null, lam: sv.lam ?? null, chg: sv.chg ?? null,
    credited: f.wh_sol_credited_usd ?? 0,          // the wheel's harvest to depositors
    callers: f.wh_sol_share_usd ?? 0,
    gasUsd: f.wh_sol_gas_usd ?? 0,
    cycles: f.wh_sol_cycles ?? 0,
    utIssued: Number(f.ut_issued_open ?? 0) / 1e6,
    utAbsorbed: Number(f.ut_absorbed_open ?? 0) / 1e6,
    // The equity basket's decisions and its credit (BUCK), and its day-0
    // weights simply held (an index from 1): snapshot.py _eqsave_frame.
    E: bk(sv.E), L: bk(sv.L), Q: bk(sv.Q),
    protectedCore: core ? {
      vault: core.vault, cashRaw: core.cash_raw, targetRaw: core.cash_target_raw,
      coreDebt: bk(core.core_debt_raw), overlayDebt: bk(core.overlay_debt_raw),
      tokens: core.tokens ?? [],
    } : null,
    hold: f.eq_hold ?? null,
    lean: f.eq_lean ?? null, w: f.eq_w ?? null, decl: f.eq_decl ?? null,
    eqSync: bk(f.wh_eq_sync),
    // The basket machine's responses instead (basket_machine.py book_receipt):
    // BUCKs issued beside deposited TOKEN, and the commodities it has sold
    // and bought toward their targets, in BUCK.
    eqPlace: bk(f.wh_eq_place), eqSell: bk(f.wh_eq_sell), eqBuy: bk(f.wh_eq_buy),
    // The monetary desk (the BasketDesk): BUCK moved per quadrant, its book,
    // its net value against its founding grant held, and its signal --
    // BUCK's premium over its basket, % -- with, on the basket machine, the
    // side its policy has taken (+1 cheap BUCK, -1 dear) and for how many days.
    dkQ: [1, 2, 3, 4].map((q) => bk(f[`dk_q${q}`]) ?? 0),
    deskNav: bk(f.desk_nav), deskHold: bk(f.desk_hold),
    deskHeld: bk(f.sh_held), deskOut: bk(f.sh_outstanding),
    premium: premiumOf(f),
    deskSide: f.desk_side ?? null, deskDays: f.desk_over_days ?? null,
    // The undertakings' book, marked, against their opening book held.
    utNw: bk(f.ut_nw), utHold: bk(f.ut_hold),
    shockBought: f.shk_bought_usd ?? 0,
    shockSold: f.shk_sold_usd ?? 0,
    shockActive: f.shk_active ?? 0,
    pace: f.pace ?? 0,
    paused: !!f.paused,
    rebalanceFills: f.rebalance_fills ?? [],
    basketHoldings: f.basket_holdings ?? null,
    operatingEconomy: f.operating_economy ?? null,
    borrower: f.borrower ? { mortgage: bk(f.borrower.mortgage), baseline: bk(f.borrower.baseline),
      buckPrincipal: bk(f.borrower.buck_principal), paid: bk(f.borrower.mortgage_paid),
      error: f.borrower.error, stale: f.borrower.stale, statement: f.borrower.statement } : null,
    households: hh ? { ...hh, ...Object.fromEntries(
      ["opening_mortgage", "refinance", "normal_bank_paid", "market_buys", "market_sales", "living_paid"]
        .filter((key) => hh[key] != null).map((key) => [key, bk(hh[key])])), ...Object.fromEntries([
      "nw", "hypo", "mortgage", "hypo_mortgage", "cash", "hypo_cash", "drawn", "basket", "basket_mark",
      "basket_at_risk", "basket_mtm",
      "invested_usd", "issued_invest", "pending_usd", "unwound", "external_interest", "hypo_interest",
      "external_paid", "hypo_paid", "arrears", "hypo_arrears"].map((key) => [key, bk(hh[key])])) } : null,
    positions: (f.household_positions ?? []).map((a) => ({ member: a.member, label: a.label ?? a.member, role: a.role,
      atRisk: bk(a.basket_at_risk), mark: bk(a.basket_mark), roi: a.basket_roi ?? null })),
  };
}

/** A constituent's three prices, USD per whole TOKEN: the real commodity
 *  (the reference), the TOKEN/USDC pool, and TOKEN/BUCK times BUCK/USDC. */
export function prices(r, i) {
  return { ref: (r.ref[i] ?? 0) / 1e6, usdc: (r.su[i] ?? 0) / 1e6,
           viaBuck: ((r.sb[i] ?? 0) / 1e6) * r.bu };
}

/** Where a deposit helps most: the director's hint, else the most
 *  underweight pool (target less actual value weight). */
export function hintIndex(hint, weights) {
  const n = weights.length;
  if (hint !== undefined && hint !== null && BigInt(hint) < BigInt(n)) return Number(hint);
  let best = 0;
  let gap = -Infinity;
  weights.forEach(([actual, target], i) => {
    if (target - actual > gap) { gap = target - actual; best = i; }
  });
  return best;
}

/** How far a pool's price is from its recent average, in basis points --
 *  what the deposit guard measures (spot against the TWAP).  From ticks, so
 *  for either token order: the larger of the two readings. */
export function deviationBp(tick, twapTick) {
  if (tick === null || tick === undefined || twapTick === null || twapTick === undefined) return 0;
  const d = Number(tick) - Number(twapTick);
  return Math.max(1.0001 ** d - 1, 1 - 1.0001 ** -d, 1.0001 ** -d - 1, 1 - 1.0001 ** d) * 10_000;
}

/** Where a deposit helps most and is accepted: the director's hint when its
 *  pool is within the guard, else the most underweight pool within it, else
 *  the calmest pool. */
export function chooseIndex(hint, weights, devBp, guardBp) {
  const ok = (i) => (devBp?.[i] ?? 0) <= guardBp;
  if (hint !== undefined && hint !== null && BigInt(hint) < BigInt(weights.length) && ok(Number(hint))) {
    return Number(hint);
  }
  let best = -1;
  let gap = -Infinity;
  weights.forEach(([actual, target], i) => {
    if (ok(i) && target - actual > gap) { gap = target - actual; best = i; }
  });
  if (best >= 0) return best;
  best = 0;
  (devBp ?? []).forEach((d, i) => { if (d < devBp[best]) best = i; });
  return best;
}

/** TOKEN base units for `usd` dollars at `priceUsd` per whole TOKEN. */
export function tokenFor(usd, priceUsd, decimals) {
  if (!(priceUsd > 0)) throw new Error("no price for that token yet");
  const micro = BigInt(Math.round(usd * 1e6));
  const p = BigInt(Math.round(priceUsd * 1e6));
  return (micro * 10n ** BigInt(decimals)) / p;
}

/** An equity receipt's worth at a frame's book (sv), in BUCK base units:
 *  its shares at the share price, less the treasury's cut (lam bp of the
 *  gain over the receipt's cost basis), less the exit charge.  Mirrors
 *  BuckBasketEquity.redeem, which values the exit at the pools' low marks:
 *  this quote, at the TWAP marks, is a little above what it pays. */
export function equityWorth(shares, basis, sv) {
  if (sv?.sp === null || sv?.sp === undefined || big(shares) === 0n) return null;
  const E18 = 10n ** 18n;
  const worth = (big(shares) * big(sv.sp)) / E18;
  const b = big(basis);
  const cut = worth > b ? ((worth - b) * BigInt(sv.lam ?? 0)) / 10_000n : 0n;
  const paid = ((worth - cut) * (E18 - big(sv.chg))) / E18;
  return { claim: worth, cut, paid };
}

/** Days since the world began as a date, when the world says when it began. */
export function dateOf(startDate, day) {
  if (!startDate) return "";
  const t = Date.parse(`${startDate}T00:00:00Z`);
  return Number.isNaN(t) ? "" : new Date(t + day * 86_400_000).toISOString().slice(0, 10);
}

/** 12,345 / 1.23M / 0.0123: a compact number for a chart label. */
export function compact(v, digits = 3) {
  if (v === null || v === undefined || Number.isNaN(v)) return "–";
  const a = Math.abs(v);
  if (a >= 1e9) return `${(v / 1e9).toPrecision(digits)}B`;
  if (a >= 1e6) return `${(v / 1e6).toPrecision(digits)}M`;
  if (a >= 1e4) return `${(v / 1e3).toPrecision(digits)}k`;
  if (a >= 1) return v.toFixed(a >= 100 ? 0 : 2);
  return v.toPrecision(digits);
}

/** USD, to the cent. */
export const usd = (v) => (v === null || v === undefined ? "–"
  : `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
