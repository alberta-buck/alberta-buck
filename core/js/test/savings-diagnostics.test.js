import test from "node:test";
import assert from "node:assert/strict";
import { savingsDiagnostics } from "../sandbox/src/savings/diagnostics.js";
import { row } from "../sandbox/src/savings/model.js";

const r = (day, principal, marked) => ({
  day,
  borrower: {
    buckPrincipal: principal,
    mortgage: 400,
    statement: { buck: { buck_debt: marked } },
  },
});

test("marked debt can fall with unchanged principal", () => {
  const d = savingsDiagnostics({ rows: [r(0, 10, 650e6), r(1, 10, 400e6)] });
  assert.equal(d.daily[1].borrower.deltaPrincipal, 0);
  assert.equal(d.daily[1].borrower.deltaMarkedDebtUsd, -250);
});

test("principal payment and dollar mark changes are separate", () => {
  const d = savingsDiagnostics({ rows: [r(2, 10, 500e6), r(3, 8, 480e6)] });
  assert.equal(d.daily[1].borrower.deltaPrincipal, -2);
  assert.equal(d.daily[1].borrower.deltaMarkedDebtUsd, -20);
});

test("missing values remain null and gaps do not create deltas", () => {
  const d = savingsDiagnostics({ rows: [r(1, null, null), r(2, 8, 0), r(4, 7, 4e6), {}] });
  assert.equal(d.daily[0].borrower.markedDebtUsd, null);
  assert.equal(d.daily[1].borrower.markedDebtUsd, 0);
  assert.equal(d.daily[1].borrower.deltaPrincipal, null);
  assert.equal(d.daily[2].borrower.deltaPrincipal, null);
  assert.equal(d.daily[3].day, null);
  assert.equal(d.daily[3].markets.eq_net_issued, null);
  assert.equal(d.daily[3].operating.pending_savings_buck, null);
  assert.equal(d.daily[3].positions, null);
  assert.equal(d.daily[3].rebalances, null);
});

test("settings and metadata are whitelisted, secrets omitted, BigInts JSON safe", () => {
  const d = savingsDiagnostics({
    sets: {
      "scenario.seed": 42,
      "scenario.borrower": "custom",
      "scenario.custom_borrower": { property: 800_000, mortgage: 600_000, apr: 5, cash: 0, owner: "secret" },
      "scenario.custom_loan_rate": 9,
      "scenario.sine_period.APL": 180,
      rpc_url: "secret",
      private_key: "secret",
    },
    info: {
      ticks_per_day: 4n,
      tokens: [{ symbol: "APL", decimals: 18, address: "secret" }],
      buck: "secret",
    },
    books: {
      selected: { member: "member-1", history: [{ day: 2 }] },
      rows: [{ day: 1, debt: "400000000", buckPrincipal: 123n, address: "secret" }],
    },
  });
  assert.equal(d.settings["scenario.seed"], 42);
  assert.equal(d.settings["scenario.sine_period.APL"], 180);
  assert.equal(d.settings["scenario.custom_loan_rate"], undefined);
  assert.deepEqual(d.settings["scenario.custom_borrower"], {
    property: 800_000, mortgage: 600_000, apr: 5, income: null, cash: 0, living: null, insurance: null,
  });
  assert.equal(d.metadata.ticks_per_day, "4");
  assert.deepEqual(d.metadata.tokens, ["APL"]);
  assert.deepEqual(d.metadata.token_decimals, [18]);
  assert.deepEqual(d.selectedHousehold, {
    member: "member-1",
    history: [{
      day: 1, debt: "400000000", buckDebt: null, baselineDebt: null, worth: null,
      baselineWorth: null, buckPrincipalRaw: "123",
    }],
  });
  assert.equal(JSON.stringify(d).includes("secret"), false);
});

test("diagnostics project model rows with exact market amounts and daily fills", () => {
  const close = row({
    day: 5,
    buck_usd: 1_020_000,
    refUsd: [4_000_000],
    spotUsdc: [5_000_000],
    spotBuck: [6_000_000],
    market_diagnostics: {
      pool_usdc: "20000000", basket_price_fresh: false,
    },
    eq_signal_raw: "1030000000000000000", book_net_issued: "-1000000", book_ceiling: "11000000",
    eq_token_exposure: "90071992547409930",
    eq_net_issued: "-22000001",
    eq_hard_limit: "30000000",
    eq_ceiling: "9000000",
    sleeve_value: "1000000",
    sv: { Q: "2000000", relief: "3000000" },
    rebalance_fills: [
      { side: "buy", buck_amount: "90071992547409930", transaction: "secret" },
      { side: "buy", buck_amount: "1" },
      { side: "sell", buck_amount: "5000000" },
    ],
    households: {
      active: 4,
      drawn: "10000000",
      invested_usd: "22000000",
      basket_at_risk: "3000000",
      basket_mark: "4000000",
      investor_wallet_buck: "7000000",
      investor_wait_count: 1,
      investor_basket_count: 1,
    },
    household_positions: [
      { role: "investor", basket_at_risk: "3000000", basket_mark: "4000000" },
      { role: "saver", basket_at_risk: "0", basket_mark: "0" },
    ],
    operating_economy: {
      savings_transfer_buck: "10000000",
      pending_savings_buck: "1000000",
      basket_buck: "9000000",
      basket_receipts: 2,
      daily_flows: { savings_transfer_buck: "2000000", basket_buck: "1500000" },
    },
  });
  const diagnostic = savingsDiagnostics({ rows: [close, row({ day: 6, rebalance_fills: [] })] });
  const [first, second] = diagnostic.daily;
  assert.equal(first.usdPerBuck, 1.02);
  assert.deepEqual(first.commodityReferences, [4]);
  assert.deepEqual(first.tokenUsd, [5]);
  assert.deepEqual(first.tokenBuck, [6]);
  assert.equal(first.markets.basket_price_fresh, false);
  assert.equal(first.markets.eq_token_exposure, "90071992547409930");
  assert.equal(first.markets.eq_net_issued, "-22000001");
  assert.equal(first.markets.eq_hard_limit, "30000000");
  assert.equal(first.markets.eq_ceiling, "9000000");
  assert.equal(first.markets.eq_signal_raw, "1030000000000000000");
  assert.equal(first.markets.book_net_issued, "-1000000");
  assert.equal(first.markets.book_ceiling, "11000000");
  assert.equal(first.markets.basket_cash, "2000000");
  assert.equal(first.markets.basket_relief, "3000000");
  assert.equal(first.markets.sleeve_value, "1000000");
  assert.deepEqual(first.rebalances, {
    buy: { count: 2, buckRaw: "90071992547409931" },
    sell: { count: 1, buckRaw: "5000000" },
  });
  assert.deepEqual(second.rebalances, {
    buy: { count: 0, buckRaw: "0" },
    sell: { count: 0, buckRaw: "0" },
  });
  assert.equal(first.household.drawn, 10);
  assert.equal(first.household.invested_usd, 22);
  assert.equal(first.household.investor_wallet_buck, "7000000");
  assert.equal(first.household.investor_wait_count, 1);
  assert.equal(first.household.investor_basket_count, 1);
  assert.deepEqual(first.positions, {
    count: 2, debtors: 0, savers: 1, investors: 1, atRiskBuck: 3, markBuck: 4,
  });
  assert.equal(first.operating.savings_transfer_buck, "10000000");
  assert.equal(first.operating.pending_savings_buck, "1000000");
  assert.equal(first.operating.basket_buck, "9000000");
  assert.equal(first.operating.basket_receipts, 2);
  assert.equal(first.operating.daily_flows.savings_transfer_buck, "2000000");
  assert.equal(first.operating.daily_flows.basket_buck, "1500000");
  assert.equal(second.operating.basket_receipts, null);
  assert.equal(JSON.stringify(diagnostic).includes("secret"), false);
});

test("conversion reports retain cash, routed approvals and order amounts without wallet secrets", () => {
  const op = {
    household_sales_usdc: "5400000", protected_usdc: "3200000", portfolio_target_buck: "2100000",
    buy_partial_usdc: "1200000", route_buy_approval_stalled_orders: 1, sell_filled_buck: "7700000",
    conversion_trades: [{ private_key: "secret" }], daily_flows: { household_sales_usdc: "3000000" },
  };
  const report = savingsDiagnostics({
    sets: { "scenario.senior_liens": true, "scenario.operating_conversion_route": "best" },
    rows: [{ day: 0, operatingEconomy: op }],
  });
  assert.equal(report.settings["scenario.senior_liens"], true);
  assert.equal(report.settings["scenario.operating_conversion_route"], "best");
  const book = report.daily[0].operating;
  for (const key of ["household_sales_usdc", "protected_usdc", "portfolio_target_buck", "buy_partial_usdc",
    "route_buy_approval_stalled_orders", "sell_filled_buck"]) assert.equal(book[key], op[key]);
  assert.equal(book.daily_flows.household_sales_usdc, "3000000");
  assert.ok(!JSON.stringify(report).includes("secret"));
});

test("mature opening diagnostics preserve amounts and omit wallet addresses", () => {
  const mature_opening = {
    paid_usdc: "2100000", received_buck: 2100000n, reserve_shortfall_buck: "0", portfolio_shortfall_buck: "200000",
    wallets: [{ name: "Citizens", address: "secret", protected_usdc: "9000000" }],
    settlement: {
      issued_buck: "2120000", settled_buck: "2100000",
      issuer: { address: "secret", collateral_usdc: "4000000", liability_buck: "2120000", premium_buck: "20000" },
      funding: { source_address: "secret", advanced_buck: "1000000", returned_buck: "1000000", shortfall_buck: "0" },
      settlements: [{ wallet: "Citizens", address: "secret", buck: "2100000", usdc: "2100000" }],
    },
  };
  const report = savingsDiagnostics({
    sets: { "scenario.operating_mature_opening": true },
    rows: [{ day: 0, operatingEconomy: { mature_opening } }, { day: 1, operatingEconomy: { mature_opening } }, { day: 2 }],
  });
  const opening = report.daily[0].operating.mature_opening;
  assert.equal(report.settings["scenario.operating_mature_opening"], true);
  assert.equal(opening.received_buck, "2100000");
  assert.equal(opening.portfolio_shortfall_buck, "200000");
  assert.equal(opening.wallets[0].protected_usdc, "9000000");
  assert.equal(opening.settlement.issuer.liability_buck, "2120000");
  assert.equal(opening.settlement.funding.advanced_buck, "1000000");
  assert.equal(opening.settlement.settlements[0].usdc, "2100000");
  assert.equal(report.daily[1].operating.mature_opening, null);
  assert.equal(report.daily[2].operating.mature_opening, null);
  assert.ok(!JSON.stringify(report).includes("secret"));
});

test("loan summaries convert micro-units once and leave absent archive fields unavailable", () => {
  const rows = [
    row({ day: 0, households: { mortgage: "1200000" } }),
    row({ day: 1, households: { mortgage: "800000", opening_mortgage: "1200000", refinance: "350000",
      normal_bank_paid: "50000", market_buys: "80000", market_sales: "370000", living_paid: "300000",
      unwound: "12345" } }),
  ];
  const [old, current] = savingsDiagnostics({ rows }).daily.map((entry) => entry.household);
  assert.equal(old.refinance, null);
  assert.equal(current.opening_mortgage, 1.2);
  assert.equal(current.refinance, .35);
  assert.equal(current.normal_bank_paid, .05);
  assert.equal(current.market_sales, .37);
  assert.equal(current.market_buys, .08);
  assert.equal(current.living_paid, .3);
  assert.equal(current.unwound, .012345);
});
