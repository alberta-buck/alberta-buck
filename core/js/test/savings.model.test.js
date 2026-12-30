// The Savings tab's arithmetic (sandbox/src/savings/model.js): where the
// world is, what a frame says, what a receipt is worth -- and the tab's
// hand-written contract surface (savings/abi.js) against the compiled
// contracts, when this checkout has built them (out/).

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { BASKET, ERC20, POOL, RECEIPT } from "../sandbox/src/savings/abi.js";
import { holdings, tradingGain } from "../sandbox/src/savings/holdings.js";
import { annualized, annualizedSavings, channels, chooseIndex, dateOf, deviationBp, equityWorth, hintIndex, newSid, prices,
         row, serverBase, tokenFor } from "../sandbox/src/savings/model.js";

const loc = (href) => new URL(href);

test("household lite frames preserve counts and convert only currency units", () => {
  const r = row({ households: { active: 24, scheduled: 80, savers: 12, errors: 0, basket_receipts: 50,
    nw: "-2500000000000", hypo: -2600000000000, mortgage: 1_000_000, hypo_mortgage: 2_000_000,
    basket_mark: 5000000, mark_basis: "shares" } });
  assert.equal(r.households.active, 24);
  assert.equal(r.households.basket_receipts, 50);
  assert.equal(r.households.nw, -2500000);
  assert.equal(r.households.hypo, -2600000);
  assert.equal(r.households.basket_mark, 5);
  assert.equal(r.households.mark_basis, "shares");
  assert.equal(row({}).households, null);
});

test("household basket positions keep BUCK basis, share mark and fractional ROI", () => {
  const r = row({ households: { basket_at_risk: "10000000", basket_mtm: "12500000", basket_roi: .25 },
    household_positions: [{ member: "0/saver/1", role: "saver", basket_at_risk: "10000000",
      basket_mark: "12500000", basket_roi: .25 },
    { member: "0/debtor/2", role: "debtor", basket_at_risk: 0, basket_mark: null, basket_roi: null }] });
  assert.equal(r.households.basket_at_risk, 10); assert.equal(r.households.basket_mtm, 12.5);
  assert.deepEqual(r.positions[0], { member: "0/saver/1", label: "0/saver/1", role: "saver", atRisk: 10, mark: 12.5, roi: .25 });
  assert.equal(r.positions[1].roi, null); assert.equal(r.positions[1].mark, null);
});

test("equity weights use the basket response and target instead of the legacy pool formula", () => {
  const r = row({ eq_w: [2500, 7500], eq_lean: [3000, 7000], poolWeights: [[.1, .9], [.9, .1]] });
  assert.deepEqual(r.weights, [[.25, .3], [.75, .7]]);
  assert.deepEqual(row({ poolWeights: [[.1, .9]] }).weights, [[.1, .9]]);
});

test("the world's address: ?sim=, then this browser's choice, then the page's configuration", () => {
  assert.equal(serverBase({ param: "wss://sim.example/", saved: "ws://x:1", location: loc("https://a.example/") }),
    "wss://sim.example");
  assert.equal(serverBase({ param: "same-origin", location: loc("https://a.example/x/") }), "wss://a.example");
  assert.equal(serverBase({ configured: "same-origin", location: loc("http://h:8797/") }), "ws://h:8797");
  assert.equal(serverBase({ configured: "wss://pub.example", location: loc("https://h/") }), "wss://pub.example");
  assert.equal(serverBase({ saved: "ws://x:1/", configured: "same-origin", location: loc("http://h/") }), "ws://x:1");
  assert.equal(serverBase({ location: loc("http://h/") }), "ws://127.0.0.1:8797");
});

test("a world's channels carry the build-time settings, lite and replayed", () => {
  const c = channels("ws://h:1", "ab12", { "scenario.prices": "revert", "scenario.seed": "" });
  assert.equal(c.frames, "ws://h:1/s/ab12/frames?lite=1&replay=1&set=scenario.prices%3Drevert");
  assert.equal(c.control, "ws://h:1/s/ab12/control");
  assert.equal(c.rpc, "ws://h:1/s/ab12/rpc");
  assert.match(newSid(), /^[0-9a-f]{24}$/);
});

test("a frame cut down to what the tab draws", () => {
  const r = row({ day: 3, refUsd: [2_000_000], spotUsdc: [2_010_000], spotBuck: [1_900_000],
                  buck_usd: 1_050_000, basketVal: "1002000000000000000", buckK: "750000000000000000",
                  supply: 5_000_000_000_000, sv: { O: 10, S: 1, P: 9, B: 12, T: 0, D: 1.5 },
                  wh_sol_credited_usd: 42.5, ut_issued_open: 3_000_000 });
  assert.equal(r.bu, 1.05);
  assert.equal(r.bv, 1.002);
  assert.equal(r.k, 0.75);
  assert.equal(r.supply, 5_000_000);
  assert.equal(r.D, 1.5);
  assert.equal(r.credited, 42.5);
  assert.equal(r.utIssued, 3);
  const p = prices(r, 0);
  assert.equal(p.ref, 2);
  assert.equal(p.usdc, 2.01);
  assert.ok(Math.abs(p.viaBuck - 1.9 * 1.05) < 1e-12);
});

test("market diagnostics preserve raw integers and freshness", () => {
  const diagnostics = { pool_usdc: "1000000000", pool_buck: "990000000", pool_liquidity: "9007199254740993",
    basket_price_fresh: false, buck_bid: "998000", buck_ask: "1001000", arb_triangles: 0 };
  const frame = { market_diagnostics: diagnostics, eq_token_exposure: "9007199254740993", eq_net_issued: "-42",
    eq_hard_limit: "0", eq_ceiling: "17", sv: { Q: 0, relief: "123" }, sleeve_value: "5000",
    eq_signal_raw: "1030000000000000000", book_net_issued: "-5042", book_ceiling: "20" };
  assert.deepEqual(row(frame).marketDiagnostics, { ...diagnostics, eq_token_exposure: "9007199254740993",
    eq_net_issued: "-42", eq_hard_limit: "0", eq_ceiling: "17", basket_cash: "0", basket_relief: "123",
    sleeve_value: "5000", eq_signal_raw: "1030000000000000000", book_net_issued: "-5042", book_ceiling: "20" });
  assert.deepEqual(row({ sv: { Q: "0" } }).marketDiagnostics, { eq_token_exposure: null, eq_net_issued: null,
    eq_hard_limit: null, eq_ceiling: null, basket_cash: "0", basket_relief: null, sleeve_value: null,
    eq_signal_raw: null, book_net_issued: null, book_ceiling: null });
  assert.equal(row({}).marketDiagnostics, null);
});

test("a frame's basket and desks: decisions in BUCK, books against holding, the desk's signal", () => {
  const r = row({ day: 40, sv: { E: "5000000000000", L: "3000000000000", Q: "100000000000", D: 1.01 },
                  eq_hold: 1.004, eq_lean: [3400, 3300, 3300], eq_w: [3333, 3333, 3334], eq_decl: [3333, 3333, 3334],
                  dk_q1: "1000000", dk_q4: 4_000_000,
                  desk_nav: "2000000000000", desk_hold: "1990000000000", sh_held: 1_000_000, sh_outstanding: 4_000_000,
                  mk_cm: -191_837_923_414, ut_nw: 7_000_000, ut_hold: 6_500_000 });
  assert.deepEqual([r.E, r.L, r.Q], [5_000_000, 3_000_000, 100_000]);
  assert.equal(r.hold, 1.004);
  assert.deepEqual(r.lean, [3400, 3300, 3300]);
  assert.equal(r.eqSync, null);
  assert.deepEqual(r.dkQ, [1, 0, 0, 4]);
  assert.deepEqual([r.deskNav, r.deskHold, r.deskHeld, r.deskOut], [2_000_000, 1_990_000, 1, 4]);
  assert.ok(Math.abs(r.premium - 1.918) < 1e-3, "the common mode below par: BUCK at a premium");
  assert.deepEqual([r.utNw, r.utHold], [7, 6.5]);
  const bare = row({ day: 1 });
  assert.deepEqual([bare.hold, bare.deskNav, bare.premium, bare.utNw], [null, null, null, null],
    "no source, no number");
});

test("a frame from the basket machine: its responses by what they did, its parity reference as the signal", () => {
  const r = row({ day: 40, eq_lean: [3500, 3200, 3300], eq_w: [3600, 3100, 3300], eq_decl: [3333, 3333, 3334],
                  wh_eq_sync: 12_000_000, wh_eq_place: "2500000000", wh_eq_sell: 750_000_000,
                  eq_signal_raw: "980392156862745098", desk_side: -1, desk_over_days: 12 });
  assert.deepEqual([r.eqPlace, r.eqSell, r.eqBuy, r.eqSync], [2500, 750, null, 12]);
  assert.ok(Math.abs(r.premium - 2) < 1e-9, "a basket costing 0.98 BUCK: BUCK 2% dear");
  assert.deepEqual([r.deskSide, r.deskDays], [-1, 12]);
  assert.deepEqual(r.lean, [3500, 3200, 3300]);
});

test("a growth compounded to a year", () => {
  assert.ok(Math.abs(annualized(1, 1.01, 90) - (1.01 ** (365 / 90) - 1)) < 1e-12);
  assert.equal(annualized(1, 1.01, 0), null);
  assert.equal(annualized(0, 1, 30), null);
  assert.equal(annualizedSavings([{ day: 0, D: null }, { day: 1, D: .98 }, { day: 366, D: .98 }]), 0);
  assert.equal(annualizedSavings([{ day: 0, D: .98 }, { day: 29, D: 1 }]), null);
});

test("an equity receipt pays its shares' value, less the treasury's cut and the exit charge", () => {
  const E18 = 10n ** 18n;
  const sv = { sp: (E18 * 11n) / 10n, lam: 2500, chg: 0n };     // share price 1.1, a quarter of the gain
  // 100 shares bought for 100: worth 110, the treasury takes 2.5 of the 10 gained.
  assert.deepEqual(equityWorth(100n * E18, 100n * E18, sv),
                   { claim: 110n * E18, cut: (25n * E18) / 10n, paid: (1075n * E18) / 10n });
  // At a loss there is no cut.
  assert.equal(equityWorth(100n * E18, 120n * E18, sv).cut, 0n);
  // The exit charge (1e18 scale) comes off what is left.
  assert.equal(equityWorth(100n * E18, 110n * E18, { ...sv, chg: E18 / 100n }).paid, (1089n * E18) / 10n);
  assert.equal(equityWorth(100n * E18, 100n * E18, { sp: null }), null);
  assert.equal(equityWorth(0n, 0n, sv), null);
});

test("dollars into TOKEN units at the pool's price; where a deposit helps most", () => {
  assert.equal(tokenFor(10_000, 2.5, 18), 4_000n * 10n ** 18n);
  assert.equal(tokenFor(100_000, 100_000, 8), 100_000_000n);
  assert.throws(() => tokenFor(1, 0, 18));
  assert.equal(hintIndex(2n, [[0.5, 0.5], [0.3, 0.3], [0.2, 0.2]]), 2);
  assert.equal(hintIndex((1n << 256n) - 1n, [[0.5, 0.4], [0.2, 0.4], [0.3, 0.2]]), 1);
  assert.equal(dateOf("2025-09-01", 30), "2025-10-01");
  // The deposit guard: 200 ticks is about 2% either way; the choice skips a pool past the guard.
  assert.ok(Math.abs(deviationBp(1200, 1000) - 202) < 1);
  assert.ok(Math.abs(deviationBp(1000, 1200) - 202) < 1);
  assert.equal(deviationBp(5, null), 0);
  const w = [[0.2, 0.4], [0.3, 0.35], [0.5, 0.25]];
  assert.equal(chooseIndex(undefined, w, [0, 0, 0], 200), 0);
  assert.equal(chooseIndex(undefined, w, [350, 0, 0], 200), 1);
  assert.equal(chooseIndex(2n, w, [350, 0, 0], 200), 2);
  assert.equal(chooseIndex(0n, w, [350, 0, 0], 200), 1);
  assert.equal(chooseIndex(undefined, w, [900, 500, 300], 200), 2);
  assert.equal(dateOf(null, 3), "");
});

// The tab's ABI against the compiled contracts: every function, event and
// error the tab uses exists with these types (a drifted signature would
// encode calls the basket rejects, or decode garbage).
const OUT = fileURLToPath(new URL("../../../out/", import.meta.url));
const ARTIFACTS = {
  ERC20: ["MockERC20.sol/MockERC20.json"],
  BASKET: ["BuckBasketUniswapV3.sol/BuckBasketUniswapV3.json",
           "BuckBasketEquity.sol/BuckBasketEquity.json", "BasketVenueFacet.sol/BasketVenueFacet.json"],
  POOL: ["UniswapV3Pool.sol/UniswapV3Pool.json"],
  RECEIPT: ["BuckBasketReceipt.sol/BuckBasketReceipt.json"],
};
const have = Object.values(ARTIFACTS).flat().every((f) => existsSync(OUT + f));
const canon = (p) => (p.type.startsWith("tuple")
  ? `(${p.components.map(canon).join(",")})${p.type.slice(5)}` : p.type);
const sig = (it) => `${it.type} ${it.name}(${(it.inputs ?? []).map(canon).join(",")})`
  + (it.type === "function" ? ` -> (${(it.outputs ?? []).map(canon).join(",")})` : "")
  + (it.type === "event" ? ` [${it.inputs.map((p) => (p.indexed ? 1 : 0)).join("")}]` : "");

test("the tab's contract surface matches the compiled contracts", { skip: !have && "out/ not built" }, () => {
  for (const [name, abi] of Object.entries({ ERC20, BASKET, POOL, RECEIPT })) {
    const known = new Set(ARTIFACTS[name].flatMap((f) => JSON.parse(readFileSync(OUT + f, "utf8")).abi.map(sig)));
    for (const it of abi) assert.ok(known.has(sig(it)), `${name}: ${sig(it)} is not in the compiled contracts`);
  }
});

test("basket holdings split plain weights from bets and add up to equity", () => {
  const token = (weight, target, book, sleeve = 0) => ({ weight, target, book_buck: String(book * 1e6), sleeve_buck: String(sleeve * 1e6) });
  const book = (tokens) => ({ tokens, pool_buck: "100000000", cash_buck: "10000000", owed_buck: "50000000", equity_buck: "165000000", has_sleeve: true });
  // Three plain 40s would be 120. The first aims for 50 and holds 45. The second only drifted.
  const h = holdings(book([token(1, 5, 45, 5), token(1, 3, 42), token(1, 4, 33)]));
  assert.deepEqual([h.leaned, h.drift, h.plain, h.sleeve].map((n) => +n.toFixed(6)), [5, 2, 113, 5]);
  assert.equal(h.plain + h.leaned + h.drift + h.sleeve + h.bucks - h.owed, 185);
  assert.equal(holdings(book([token(1, null, 60), token(1, null, 40)])).leaned, 0);
  assert.equal(holdings(null), null);
});

test("the trading gain marks every fill at the latest price", () => {
  const fill = (side, amount, buck) => ({ token: 0, side, token_amount: String(BigInt(amount) * 10n ** 18n), buck_amount: String(buck * 1e6) });
  const rows = [{ sb: [2e6], rebalanceFills: [fill("buy", 10, 20)] }, { sb: [3e6], rebalanceFills: [fill("sell", 4, 13)] }];
  assert.deepEqual(tradingGain(rows, [{ decimals: 18 }]), { gain: 11, traded: 33 });
});
