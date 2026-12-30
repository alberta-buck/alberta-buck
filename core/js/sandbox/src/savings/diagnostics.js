import { CUSTOM_BORROWER_FIELDS } from "../../../src/scenarios/savings-presets.js";
import { receiptGroups, supplyGroups } from "./supply.js";

const PRICE_MODES = ["history", "revert", "walk", "three-phase", "sine", "median", "flat"];
const POPULATION_FIELDS = [
  "initial_debtors", "initial_savers", "initial_investors",
  "debtor_rate", "saver_rate", "investor_rate", "surplus_policy", "arrival_days",
];
const SETTINGS_FIELDS = [
  "scenario.seed", "scenario.ticks_per_day", "scenario.community",
  "scenario.citizens_per_household", "scenario.citizen_arrival_rate",
  "scenario.operating_payroll_buffer_days", "scenario.operating_citizens", "scenario.operating_wealth_usd", "scenario.operating_convert_pct",
  "scenario.operating_arrival_days", "scenario.operating_usdc_flows", "scenario.senior_liens", "scenario.business_borrowers",
  "scenario.operating_portfolio_pct", "scenario.operating_portfolio_days", "scenario.operating_conversion_days",
  "scenario.operating_conversion_route", "scenario.operating_trade_diagnostics", "scenario.operating_mature_opening",
  "scenario.operating_owner_reserve_pct", "scenario.operating_improvement_pct",
  "scenario.operating_capital_usd", "scenario.operating_farm", "scenario.borrower",
  "scenario.operating_external_budget_usd", "scenario.operating_external_days",
  "scenario.operating_income_usd", "scenario.operating_adoption_start_pct", "scenario.operating_adoption_end_pct",
  "scenario.operating_adoption_days", "scenario.operating_short_days", "scenario.operating_mid_days",
  "scenario.operating_business_days", "scenario.operating_start_day", "scenario.operating_reserve_currency",
  "scenario.operating_basket_saving_pct", "scenario.owner_cohorts", "scenario.owner_loans_usd", "scenario.owner_loans_per_year_usd",
  "scenario.owner_ltv_pct", "scenario.owner_apr_bp", "scenario.owner_service_pct", "scenario.owner_turnover_pct", "scenario.owner_prepay_x", "scenario.owner_interest_local_pct", "scenario.owner_accept_discount_bp", "scenario.owner_local_lending", "scenario.owner_lender_returns", "scenario.owner_wealthy_pct", "scenario.owner_wealthy_asks_bp", "scenario.owner_wealthy_look_years", "scenario.operating_wages_first", "scenario.operating_save_buck_proceeds", "scenario.operating_firm_cash_days", "scenario.bootstrap_deposit_surplus",
  "scenario.bootstrap_exit_days", "scenario.bootstrap_exit_start", "scenario.bootstrap_floor_pct", "scenario.liquidity_buck",
  "scenario.prices", "scenario.price_noise_pct", "scenario.sine_amplitude_pct",
  "scenario.usd_inflation_pct", "scenario.basket_opening_buck", "scenario.opening_depositor_usdc", "deploy.k0", "machine.rebalance_mode",
  "machine.protected_core", "machine.accumulation_enabled", "machine.sleeve_warmup_days",
  "machine.k_leak_days", "machine.k_anchor_days", "machine.pair_trading", "machine.sleeve_parity",
  "machine.lending_enabled", "agents.BasketWheelAgent.chain",
  ...POPULATION_FIELDS.map((key) => `agents.HouseholdPopulationAgent.${key}`),
];
const HOUSEHOLD_FIELDS = [
  "active", "scheduled", "exited", "errors", "debtors", "savers", "investors",
  "opening_mortgage", "refinance", "normal_bank_paid", "market_buys", "market_sales", "living_paid", "unwound",
  "drawn", "mortgage", "external_paid", "external_interest", "invested_usd",
  "basket_at_risk", "basket_mark", "basket_mtm",
  "investor_wallet_buck", "investor_basket_count", "investor_wait_count",
];
const MARKET_FIELDS = [
  "pool_usdc", "pool_buck", "pooled_net_buck", "outside_pools_buck", "pool_liquidity", "basket_price_fresh",
  "buck_bid", "buck_ask", "arb_triangles", "eq_token_exposure", "eq_net_issued",
  "eq_hard_limit", "eq_ceiling", "eq_signal_raw", "book_net_issued", "book_ceiling",
  "basket_cash", "basket_relief", "sleeve_value",
];
const OPERATING_FLOWS = [
  "improvements_usdc", "released_usdc", "basket_saving_usdc", "cushion_saving_usdc",
  "payroll_due_usdc", "payroll_usdc", "planned_spending_usdc", "spending_usdc", "saved_usdc", "household_sales_usdc",
  "payroll_misses", "spending_misses", "buy_cash_limited_usdc", "buy_quoted_buck", "sell_quoted_usdc",
  "buy_received_buck", "sell_received_usdc",
  ...["buy", "sell"].flatMap((side) => [
    ...["intended", "depth_limited", "unquoted", "quoted", "refused", "filled", "unfilled", "partial", "approval_stalled"]
      .map((stage) => `${side}_${stage}_${side === "buy" ? "usdc" : "buck"}`),
    ...["filled", "partial", "refused", "unquoted", "approval_stalled"].map((stage) => `route_${side}_${stage}_orders`),
  ]),
  "opening_usdc", "entrant_usdc", "external_sales_usdc", "bought_usdc", "sold_usdc", "payroll_buck",
  "spending_buck", "savings_transfer_buck", "basket_buck", "basket_usdc",
  "payroll_accrual_buck", "planned_spending_buck", "spending_gap_buck", "supplier_buck", "supplier_accrual_buck",
];
const OPERATING_FIELDS = [
  "protected_usdc", "convertible_usdc", "citizen_checking_usdc", "citizen_emergency_usdc", "business_usdc",
  "payroll_buffer_usdc", "payroll_buffer_gap_usdc", "portfolio_target_buck", "payroll_arrears_usdc", "spending_arrears_usdc", "spending_gap_usdc",
  ...OPERATING_FLOWS, "external_budget_usdc", "external_remaining_usdc", "banked_usdc", "liquid_operating_buck", "pending_savings_buck",
  "basket_receipts", "citizens", "initial_citizens", "arrived_citizens", "businesses",
  "operating_income_usd", "adoption_bp", "annual_payroll_buck", "business_target_buck", "liquid_target_buck",
  "citizen_short_buck", "citizen_mid_buck", "citizen_short_target_buck", "citizen_mid_target_buck",
  "citizen_mid_shortfall_buck", "business_buck", "supplier_arrears_buck", "payroll_arrears_buck", "payroll_accrued_unpaid_buck",
];
const OWNER_FIELDS = [
  "reserve_pct", "status", "initial_reserve_usdc", "remaining_reserve_usdc", "spent_usdc", "cash_usdc",
  "encumbered_usdc", "credit_limit_buck", "activated_buck", "owner_cost_scaled",
  "bought_buck", "working_buck", "retired_buck", "principal_buck", "premium_refund_buck", "relief_scaled",
];
const OPENING_FIELDS = [
  "opening_usdc", "protected_usdc", "payroll_floor_usdc", "convertible_usdc",
  "reserve_target_buck", "portfolio_target_buck", "paid_usdc", "received_buck",
  "reserve_shortfall_buck", "portfolio_shortfall_buck",
];

function openingSummary(opening) {
  if (!opening) return null;
  const { settlement, wallets } = opening;
  return {
    ...pick(opening, OPENING_FIELDS),
    wallets: Array.isArray(wallets) ? wallets.map((wallet) => pick(wallet, ["name", ...OPENING_FIELDS])) : null,
    settlement: settlement ? {
      ...pick(settlement, [
        "reference_num", "reference_den", "reference_basis", "requested_buck", "requested_usdc",
        "issued_buck", "settled_buck", "settled_usdc", "unfilled_buck", "supply_before_buck", "supply_after_buck", "refusal",
      ]),
      issuer: settlement.issuer ? pick(settlement.issuer, [
        "credit_id", "collateral_description", "collateral_usdc", "collateral_value_basis", "k_wad",
        "face_buck", "activated_buck", "liability_buck", "premium_buck", "premium_rate_bp", "buck_balance", "usdc_balance",
      ]) : null,
      funding: settlement.funding ? pick(settlement.funding, [
        "source_description", "factor_wad", "required_buck", "advanced_buck", "returned_buck",
        "source_before_buck", "source_after_buck", "shortfall_buck",
      ]) : null,
      settlements: Array.isArray(settlement.settlements) ? settlement.settlements.map((sale) => pick(sale, [
        "wallet", "buck", "usdc", "buck_before", "buck_after", "usdc_before", "usdc_after",
      ])) : null,
    } : null,
  };
}

function scalar(value) {
  if (typeof value === "bigint") return String(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  return typeof value === "string" || typeof value === "boolean" ? value : null;
}

const pick = (source, keys) => Object.fromEntries(keys.map((key) => [key, scalar(source?.[key])]));

function supplySummary(books) {
  if (!books) return null;
  return Object.fromEntries(["issuers", "holders"].map((view) => {
    const source = books[view];
    const fields = Object.keys(supplyGroups).filter((key) => Object.hasOwn(source ?? {}, key));
    return [view, source ? pick(source, fields) : null];
  }));
}

function depositorSummary(state) {
  if (!state) return null;
  return {
    ...pick(state, ["shares", "markBuck", "cashUsdc", "cashBuck", "netWorthUsdc",
      "spentUsdc", "boughtBuck", "withdrawnBuck", "retiredShares"]),
    positions: state.positions.map((p) => pick(p, ["id", "symbol", "shares", "markBuck"])),
    plan: state.plan ? pick(state.plan, ["action", "amount", "discountBp", "days"]) : null,
    last: state.last ? pick(state.last, ["day", "action", "status", "paid", "received", "supplyDelta"]) : null,
  };
}

// Books without wallet addresses. Every value is a decimal string or a label.
const WITHOUT_LOANS = ["principal_buck", "applications", "abandoned", "applied", "due_buck", "swapped_buck", "gain_ppm", "status"];

function booksSummary(state) {
  return state ? pick(state, Object.keys(state).filter((key) => /_(usdc|buck)$|^(refusals|status|simlp_liquidity|handed_liquidity)$/.test(key))) : null;
}

function ownershipSummary(book) {
  if (!book) return null;
  const groups = (source) => pick(source, Object.keys(receiptGroups).filter((key) => Object.hasOwn(source ?? {}, key)));
  return { ...pick(book, ["totalShares", "equityBuck"]), shares: groups(book.shares), receipts: groups(book.receipts) };
}

function number(value) {
  if (typeof value === "string" && !/^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(value)) return null;
  if (!["string", "number", "bigint"].includes(typeof value)) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function microToWhole(value) {
  const parsed = number(value);
  return parsed === null ? null : parsed / 1e6;
}

function delta(value, previous) {
  return value === null || previous == null ? null : value - previous;
}

function positionTotal(positions, field) {
  let total = 0;
  for (const position of positions) {
    const amount = number(position[field]);
    if (amount === null) return null;
    total += amount;
  }
  return total;
}

function positionSummary(positions) {
  if (!Array.isArray(positions)) return null;
  return {
    count: positions.length,
    debtors: positions.filter(({ role }) => role === "debtor").length,
    savers: positions.filter(({ role }) => role === "saver").length,
    investors: positions.filter(({ role }) => role === "investor").length,
    atRiskBuck: positionTotal(positions, "atRisk"),
    markBuck: positionTotal(positions, "mark"),
  };
}

function fillTotals(fills, side) {
  let count = 0;
  let buckRaw = 0n;
  let hasAmounts = true;
  for (const fill of fills) {
    if (fill.side !== side) continue;
    count += 1;
    if (/^\d+$/.test(scalar(fill.buck_amount) ?? "")) {
      buckRaw += BigInt(fill.buck_amount);
    } else {
      hasAmounts = false;
    }
  }
  return { count, buckRaw: hasAmounts ? String(buckRaw) : null };
}

function rebalanceSummary(fills) {
  if (!Array.isArray(fills)) return null;
  return { buy: fillTotals(fills, "buy"), sell: fillTotals(fills, "sell") };
}

const UNITS = {
  usdPerBuck: "USD per BUCK",
  basketInBuck: "BUCK per basket",
  k: "ratio",
  supply: "BUCK",
  basketLienBuck: "BUCK",
  basketEquityBuck: "BUCK",
  commodityReferences: "USD per whole token",
  tokenUsd: "USDC per whole token",
  tokenBuck: "BUCK per whole token",
  "borrower.principal": "BUCK",
  "borrower.deltaPrincipal": "BUCK",
  "borrower.mortgageUsd": "USD",
  "borrower.markedDebtUsd": "USD",
  "borrower.deltaMarkedDebtUsd": "USD",
  "household.drawn": "BUCK",
  "household.unwound": "BUCK",
  "household.{opening_mortgage,refinance,normal_bank_paid,market_buys,market_sales,living_paid}": "USD",
  "household.{mortgage,external_paid,external_interest,invested_usd}": "USD",
  "household.{basket_at_risk,basket_mark,basket_mtm}": "BUCK",
  "household.investor_wallet_buck": "BUCK base units (6 decimals)",
  "markets.pool_usdc": "USDC base units (6 decimals)",
  "liveChanges.*": "a setting changed before that day, in the setting's own units",
  "{ownerCohorts,communityLiquidity,bootstrapExit}.*": "USDC or BUCK base units (6 decimals), cumulative except balances",
  "ownersWithoutLoans.*_buck": "BUCK base units (6 decimals)",
  "ownersWithoutLoans.{applications,abandoned,applied}": "owners who applied so far, gave up at closing so far, and are waiting to close",
  "ownersWithoutLoans.gain_ppm": "yearly gain from issuing, in millionths of the home's value",
  "openingDepositor": "Money and shares in 6-decimal base units. A buy spends USDC, a withdrawal consumes shares. Both receive BUCK.",
  "basketOwnership.totalShares": "Total basket shares in base units (6 decimals)",
  "basketOwnership.shares.*": "Basket shares in base units (6 decimals), including internal treasury shares",
  "basketOwnership.receipts.*": "Live BuckBasket receipt NFT count",
  "basketOwnership.equityBuck": "TWAP equity in BUCK base units (6 decimals)",
  "supplyBreakdown.issuers.*": "Outstanding principal in BUCK base units (6 decimals)",
  "supplyBreakdown.holders.*": "Net balances in BUCK base units (6 decimals)",
  "markets.buck_bid": "USDC base units (6 decimals) per full-value BUCK",
  "markets.buck_ask": "USDC base units (6 decimals) per net BUCK",
  "markets.eq_signal_raw": "net BUCK per reference basket, signed fixed point (18 decimals)",
  "markets.book_net_issued": "BUCK base units (6 decimals) at TWAP, less sleeve value",
  "markets.book_ceiling": "BUCK base units (6 decimals) at TWAP",
  "markets.pool_liquidity": "raw Uniswap V3 liquidity",
  "markets.{pool_buck,pooled_net_buck,outside_pools_buck,eq_token_exposure,eq_net_issued,eq_hard_limit,eq_ceiling,basket_cash,basket_relief,sleeve_value}":
    "BUCK base units (6 decimals)",
  "positions.{atRiskBuck,markBuck}": "BUCK",
  "rebalances.*.buckRaw": "BUCK base units (6 decimals)",
  "operating.*_buck": "BUCK base units (6 decimals)",
  "operating.adoption_bp": "basis points of recurring payments in BUCK",
  "operating.operating_income_usd": "reference USD per citizen per year",
  "operating.*_usdc": "USDC base units (6 decimals)",
  "operating.property_owner.*_usdc": "USDC base units (6 decimals)",
  "operating.property_owner.*_buck": "BUCK base units (6 decimals)",
  "operating.property_owner.*_scaled": "BUCK base units multiplied by 10^36",
  "operating.daily_flows.*_buck": "BUCK base units (6 decimals)",
  "operating.daily_flows.*_usdc": "USDC base units (6 decimals)",
  "operating.mature_opening.**.*_buck": "BUCK base units (6 decimals)",
  "operating.mature_opening.**.*_usdc": "USDC base units (6 decimals)",
  "operating.mature_opening.settlement.issuer.buck_balance": "BUCK base units (6 decimals)",
  "operating.mature_opening.settlement.issuer.usdc_balance": "USDC base units (6 decimals)",
  "operating.mature_opening.settlement.settlements.*.{buck,buck_before,buck_after}": "BUCK base units (6 decimals)",
  "operating.mature_opening.settlement.settlements.*.{usdc,usdc_before,usdc_after}": "USDC base units (6 decimals)",
  "operating.mature_opening.settlement.{issuer.k_wad,funding.factor_wad}": "ratio (18 decimals)",
  "operating.mature_opening.settlement.issuer.premium_rate_bp": "basis points",
  "shock.{shockBought,shockSold}": "USD",
  "wheel.{credited,callers,gasUsd}": "USD",
  "selectedHousehold.history.{debt,buckDebt,baselineDebt,worth,baselineWorth}": "USD base units (6 decimals)",
  "selectedHousehold.history.buckPrincipalRaw": "BUCK base units (6 decimals)",
};

export function savingsDiagnostics({ rows = [], sets = {}, info, books, priceMode, priceChangeDay } = {}) {
  const tokens = (info?.tokens ?? []).map(({ symbol, decimals }) => ({
    symbol: typeof symbol === "string" && /^[A-Z0-9_-]{1,16}$/i.test(symbol) ? symbol : null,
    decimals: number(decimals),
  }));
  const periods = tokens.filter(({ symbol }) => symbol !== null)
    .map(({ symbol }) => `scenario.sine_period.${symbol}`);
  const settings = pick(sets, [...SETTINGS_FIELDS, ...periods]);
  const custom = sets["scenario.custom_borrower"];
  settings["scenario.custom_borrower"] = custom && typeof custom === "object"
    ? Object.fromEntries(Object.keys(CUSTOM_BORROWER_FIELDS).map((key) => [key, number(custom[key])]))
    : null;

  const openingIndex = rows.findIndex((row) => row.operatingEconomy?.mature_opening);
  const daily = rows.map((row, i) => {
    const day = number(row.day);
    const previous = rows[i - 1];
    const previousDay = number(previous?.day);
    const consecutive = day !== null && previousDay !== null && day === previousDay + 1;
    const principal = number(row.borrower?.buckPrincipal);
    const markedDebtUsd = microToWhole(row.borrower?.statement?.buck?.buck_debt);
    return {
      day,
      usdPerBuck: number(row.bu),
      basketInBuck: number(row.bv),
      k: number(row.k),
      supply: number(row.supply),
      supplyBreakdown: supplySummary(row.supplyBreakdown),
      basketOwnership: ownershipSummary(row.basketOwnership),
      openingDepositor: depositorSummary(row.openingDepositor),
      ownerCohorts: booksSummary(row.ownerCohorts),
      ownersWithoutLoans: pick(row.ownerCohorts?.cohorts?.find((c) => c.wealthy), WITHOUT_LOANS),
      communityLiquidity: booksSummary(row.communityLiquidity),
      bootstrapExit: booksSummary(row.bootstrapExit),
      liveChanges: (row.liveChanges ?? []).map((change) => pick(change, ["day", "key", "from", "to"])),
      basketLienBuck: number(row.L),
      basketEquityBuck: number(row.E),
      commodityReferences: (row.ref ?? []).map(microToWhole),
      tokenUsd: (row.su ?? []).map(microToWhole),
      tokenBuck: (row.sb ?? []).map(microToWhole),
      household: pick(row.households, HOUSEHOLD_FIELDS),
      borrower: {
        principal,
        mortgageUsd: number(row.borrower?.mortgage),
        markedDebtUsd,
        stale: scalar(row.borrower?.stale),
        deltaPrincipal: consecutive ? delta(principal, number(previous.borrower?.buckPrincipal)) : null,
        deltaMarkedDebtUsd: consecutive
          ? delta(markedDebtUsd, microToWhole(previous.borrower?.statement?.buck?.buck_debt))
          : null,
      },
      positions: positionSummary(row.positions),
      operating: {
        ...pick(row.operatingEconomy, OPERATING_FIELDS),
        daily_flows: pick(row.operatingEconomy?.daily_flows, OPERATING_FLOWS),
        property_owner: row.operatingEconomy?.property_owner ? pick(row.operatingEconomy.property_owner, OWNER_FIELDS) : null,
        mature_opening: i === openingIndex ? openingSummary(row.operatingEconomy.mature_opening) : null,
      },
      markets: pick(row.marketDiagnostics, MARKET_FIELDS),
      rebalances: rebalanceSummary(row.rebalanceFills),
      shock: pick(row, ["shockBought", "shockSold", "shockActive"]),
      wheel: pick(row, ["credited", "callers", "gasUsd", "cycles"]),
    };
  });
  const selected = books?.selected;
  const mode = priceMode ?? info?.prices?.[0];
  return {
    version: 1,
    units: UNITS,
    settings,
    metadata: {
      ...pick(info, [
        "ticks_per_day", "seed", "genesis_timestamp", "start_date", "local", "days", "chain_id", "basket_kind",
        "machine", "basket_opening_buck", "protected_core", "accumulation", "sleeve_warmup_days", "rebalance_mode", "borrower",
      ]),
      priceMode: PRICE_MODES.includes(mode) ? mode : null,
      priceChangeDay: number(priceChangeDay),
      households: pick(info?.households, POPULATION_FIELDS),
      tokens: tokens.map(({ symbol }) => symbol),
      token_decimals: tokens.map(({ decimals }) => decimals),
    },
    days: daily.length,
    daily,
    selectedHousehold: selected ? {
      member: scalar(selected.member),
      history: (books.rows ?? selected.history ?? []).map((point) => ({
        ...pick(point, ["day", "debt", "buckDebt", "baselineDebt", "worth", "baselineWorth"]),
        buckPrincipalRaw: /^-?\d+$/.test(scalar(point.buckPrincipal) ?? "") ? String(point.buckPrincipal) : null,
      })),
    } : null,
  };
}
