// The savings sandbox's world in the tab (core/js/src/scenarios/savings-world.js), on webevm in Node:
// it boots the basket machine with economy.toml's cast, runs days, and each day's frame has what the
// savings page draws (sandbox/src/savings/model.js row()). A manual USD
// deposit and withdrawal use the featured household's own EVM account.
import { holdings } from "../sandbox/src/savings/holdings.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { getAddress, parseEventLogs } from "viem";
import { loadAnyArtifact, artifactsAvailable, repoRoot, nodeWebevmSession } from "../src/nodefs.js";
import { SavingsWorld, SAVINGS_NODE_OPTIONS } from "../src/scenarios/savings-world.js";
import { operatingSettings } from "../src/agents/operating-economy.js";
import { row } from "../sandbox/src/savings/model.js";

let identity;
try { identity = (await import("../src/identity.js")).default; } catch { /* kernel unavailable */ }
const urPath = join(repoRoot(), "alberta_buck/sim/artifacts/UniversalRouter.json");
const pricesPath = join(repoRoot(), "core/js/artifacts/savings-prices.json");
const skip = !identity || !artifactsAvailable() || !existsSync(urPath) ? "build kernels and contract artifacts first" : false;

/** The parts of the basket the page shows make up the equity the contract reports. */
function addsUp(frame) {
  const h = holdings(row(frame).basketHoldings);
  const parts = h.plain + h.leaned + h.drift + h.sleeve + h.bucks - h.owed;
  assert.ok(h.equity > 0 && Math.abs(parts - h.equity) < .001, `parts ${parts}, equity ${h.equity}`);
}

test("the savings world runs days, frames them for the page, and serves the page's wallet", { skip }, async () => {
  const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
  // The economy's TOKENs and price paths (make sandbox-artifacts writes them).
  const prices = existsSync(pricesPath) ? JSON.parse(readFileSync(pricesPath, "utf8")) : null;
  const world = new SavingsWorld({ session, identity, artifacts: loadAnyArtifact, prices,
    urArtifact: JSON.parse(readFileSync(urPath, "utf8")),
    sets: { "agents.HouseholdPopulationAgent.initial_investors": "2", "agents.HouseholdPopulationAgent.debtor_rate": 0,
            "scenario.seed": "7",
            "scenario.custom_borrower": {
              property: 2_000_000, mortgage: 1_000_000, income: 250_000, cash: 75_000, apr: 4.5,
              living: 50, insurance: .65,
            },
            "scenario.ticks_per_day": "4", "machine.rebalance_mode": "turn" } });
  let t = performance.now();
  await world.boot();
  const bootMs = performance.now() - t;
  assert.equal(world.population.initial_investors, 2, "the page's settings reach the population");
  assert.equal(world.ticksPerDay, 4, "ticks a day, from the page's settings");
  assert.equal(await session.call(world.world.kctrl, "dTMax"), 21_600n);

  t = performance.now();
  const frames = [];
  const lowMarks = () => Promise.all(world.world.tokens.map(async (_, i) =>
    Number((await session.call(world.world.basket, "marks", [BigInt(i), 0n])).pLow)));
  frames.push(await world.step());
  const openingMarks = await lowMarks();
  const weights = await Promise.all(world.world.tokens.map(async (_, i) =>
    Number((await session.call(world.world.basket, "constituents", [BigInt(i)]))[9])));
  for (let d = 1; d < 3; d++) frames.push(await world.step());
  const closingMarks = await lowMarks();
  const weightsTotal = weights.reduce((a, b) => a + b, 0);
  const passive = closingMarks.reduce((sum, p, i) => sum + weights[i] * p / openingMarks[i], 0) / weightsTotal;
  assert.equal(row(frames[0]).hold, 1);
  assert.equal(row(frames.at(-1)).hold, passive, "fixed opening TOKEN quantities marked at today's LOW prices");
  const dayMs = (performance.now() - t) / 3;
  console.log(JSON.stringify({ bootMs: Math.round(bootMs), dayMs: Math.round(dayMs),
                               members: world.pop.members.length,
                               wheel: frames.map((f) => [f.wh_turns, f.wh_work, f.wh_settled]) }));
  const f = frames.at(-1);
  assert.equal(f.day, 2);
  // The clock: four ticks a day, each a quarter of a day in, the day still its own.
  const now = (await session.client.getBlock()).timestamp;
  const epoch = world.world.householdEpoch;
  assert.ok(now >= epoch + 2n * 86400n + 3n * 21600n && now < epoch + 3n * 86400n, "the last tick is late in day 2");
  const r = row(f);
  assert.ok(r.k > 0.5 && r.k < 1, `K ${r.k}`);
  assert.ok(r.bv > 0.9 && r.bv < 1.1, `BVIB ${r.bv}`);
  assert.ok(r.bu > 0.9 && r.bu < 1.1, `BUCK/USD ${r.bu}`);
  const { usdc, buck, poolUB, machine: { parity } } = world.world;
  assert.deepEqual(f.market_diagnostics, {
    pool_usdc: String(await session.call(usdc, "balanceOf", [poolUB.address])),
    pool_buck: String(await session.call(buck, "balanceOf", [poolUB.address])),
    pool_liquidity: String(await session.call(poolUB, "liquidity")),
    basket_price_fresh: await session.call(parity, "fresh"),
    buck_bid: String(await session.call(parity, "buckBid")),
    buck_ask: String(await session.call(parity, "buckAsk")),
    arb_triangles: world.keeper.arb.triangles,
  });
  assert.ok(frames.every((frame, i) => i === 0 ||
    frame.market_diagnostics.arb_triangles >= frames[i - 1].market_diagnostics.arb_triangles));
  assert.equal(r.ref.length, world.world.tokens.length);
  if (prices) {
    assert.deepEqual(world.world.tokens.map((t) => t.sym), ["LABR", "CNST", "FOOD", "NRGC", "PAXG"],
      "the economy's five TOKENs");
    assert.deepEqual(r.ref, prices.series.history.map((s) => s[2]), "each pool pinned to its history");
  }
  assert.ok(r.su.every((p) => p > 0) && r.sb.every((p) => p > 0), "spot prices on every pool");
  assert.equal(f.sv?.kind, "equity", "the equity basket's savings block");
  addsUp(f);
  assert.ok(r.sp > 0n || Number(f.sv.sp) > 0, "a share price");
  assert.ok(f.households && f.households.active >= 2, "the households' aggregate");
  assert.equal(r.weights.length, world.world.tokens.length, "held and target weights");
  // The wheel turned to completion: its pending() view read no work, or the settle hit its cap.
  assert.ok(f.wh_settled || f.wh_turns === world.keeper.maxTicks, `wheel ${f.wh_turns} ${f.wh_settled}`);

  // The page's wallet, through the local world's JSON-RPC.
  const link = {
    call: async (method, params = []) => {
      const [res] = await world.rpc([{ jsonrpc: "2.0", id: 1, method, params }]);
      if (res.error) throw Object.assign(new Error(res.error.message), res.error);
      return res.result;
    },
    batch: (reqs) => world.rpc(reqs.map((q, i) => ({ jsonrpc: "2.0", id: i + 1, ...q }))),
  };
  const info = await link.call("sim_info");
  assert.equal(info.basket_kind, "equity");
  assert.equal(info.tokens.length, world.world.tokens.length);
  const household = await link.call("sim_households");
  assert.equal(household.selected.member, world.pop.featured.member);
  assert.deepEqual(household.selected.history.map(({ day, buckPrincipal }) => [day, buckPrincipal]),
    world.pop.featured.ledger.filter((mark) => mark.statement).map((mark) => [mark.day, String(mark.drawn)]));
  assert.equal(household.roster[0].label, "Custom household");
  assert.equal(household.roster.filter((member) => member.label === "Custom household").length, 1);
  assert.equal(household.roster.filter((member) => member.role === "debtor").length, world.population.initial_debtors + 1);
  assert.deepEqual(household.selected.profile, {
    property: "2000000000000", mortgage: "1000000000000", income: "250000000000", apr: .045, insurance: .65,
  });
  assert.equal(household.selected.statement.buck.opening_cash, "75000000000");
  assert.equal(household.selected.statement.buck.closing, "0");
  assert.equal(household.selected.statement.buck.penalty, "0");
  assert.ok(world.pop.members.every((member) => member.p.switch_k === 0 && member.p.penalty_months === 0));
  assert.ok(BigInt(household.selected.statement.buck.insurance_paid) > 0n);
  const investor = household.roster.find((member) => member.role === "investor").member;
  const details = (await link.call("sim_households", [investor, 1])).selected;
  assert.equal(details.member, investor);
  assert.deepEqual(details.history.map((point) => point.day), [2]);
  assert.equal(details.statement.mortgage.mortgage, "0");
  assert.equal(info.rebalance_mode, "turn", "the selected policy reaches the deployed world");
  await session.send(world.world.machine.policy, "setSignalMode", [1]);
  assert.equal((await link.call("sim_info")).rebalance_mode, "gap", "the governor can switch the running policy");
  const a = world.pop.featured, m = a.refinanceMachine;
  const wallet = () => link.call("sim_household_wallet");
  const command = (action, amount) => link.call("sim_household_wallet_action", [action, amount]);
  const before = await wallet();
  assert.equal(before.owner, world.world.holderAddress(a.account));
  assert.equal(info.borrower, "custom", "fresh worlds have a custom household by default");
  await assert.rejects(command("save", String(BigInt(before.available) + 1n)), /exceeds household USD/);
  assert.equal((await wallet()).cash, before.cash);

  // Retain the confirmed BUCK purchase across a refused basket quote and retry the deposit alone.
  const prepareDeposit = m.prepareDeposit;
  m.prepareDeposit = async () => { throw new Error("basket mark temporarily unavailable"); };
  try { assert.match((await command("save", "1000000000")).message, /can be retried/); }
  finally { m.prepareDeposit = prepareDeposit; }
  const waiting = await wallet();
  assert.equal(BigInt(before.cash) - BigInt(waiting.cash), 1_000_000_000n);
  assert.ok(waiting.retry);
  await assert.rejects(command("save", "1000000000"), /pending basket deposit/);
  assert.match((await command("retry", null)).message, /Saved in BUCK/);
  const saved = await wallet();
  assert.equal(saved.cash, waiting.cash);
  assert.equal(BigInt(saved.buckCash.primaryUsd) + BigInt(saved.buckCash.otherUsd), BigInt(saved.statement.buck.held));
  assert.equal(BigInt(saved.buckCash.total), BigInt(saved.buck) + BigInt(saved.buckCash.other));
  const [receipt] = saved.receipts, tokenId = BigInt(receipt.id);
  assert.ok(BigInt(receipt.basis) > 0n);
  assert.ok(BigInt(saved.statement.buck.basket) > BigInt(before.statement.buck.basket));
  assert.equal(saved.basket.manualMark, receipt.mark);
  assert.equal(BigInt(saved.basket.mark), BigInt(receipt.mark) + BigInt(saved.basket.automaticMark));
  assert.equal(await session.call(world.world.basket, "deposits", [tokenId]).then((d) => d[2].toLowerCase()),
    info.buck.toLowerCase());
  const nft = session.contractAt([{ type: "function", name: "ownerOf", stateMutability: "view",
    inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] }], info.receipt);
  assert.equal((await session.call(nft, "ownerOf", [tokenId])).toLowerCase(), saved.owner.toLowerCase());
  assert.ok(a.receipts.includes(tokenId) && !a.automaticReceipts.includes(tokenId));
  const close = await world.step();
  const position = close.household_positions.find((p) => p.member === a.member);
  assert.ok(BigInt(position.basket_at_risk) >= BigInt(receipt.basis));
  const statement = (await link.call("sim_households")).selected.statement.buck;
  assert.ok(BigInt(statement.basket) > 0n);
  assert.equal(statement.other_cash, "0");
  assert.match((await command("redeem", receipt.id)).message, /Redeemed receipt/);
  const redeemed = await wallet();
  assert.ok(BigInt(redeemed.receipts[0].paid) > 0n);
  assert.ok(BigInt(redeemed.buck) > BigInt(saved.buck));
  assert.ok(BigInt(redeemed.basket.manualMark) < BigInt(saved.basket.manualMark));
  assert.equal(session.mismatches.length, 0);
});

test("confirmed paired fills include their authoritative sizing limits", {
  skip: skip || (!existsSync(pricesPath) && "build the sandbox price tape first"),
}, async () => {
  const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
  const prices = JSON.parse(readFileSync(pricesPath, "utf8"));
  const sets = { "scenario.prices": "sine", "scenario.ticks_per_day": 1, "scenario.borrower": "" };
  for (const role of ["debtor", "saver", "investor"]) {
    sets[`agents.HouseholdPopulationAgent.initial_${role}s`] = 0;
    sets[`agents.HouseholdPopulationAgent.${role}_rate`] = 0;
  }
  const budgets = [13n, 5n, 10n, 10n, 10n];
  const bootstrapDeposits = prices.tokens.map((t, token) => ({
    token, amount: budgets[token] * 10n ** (12n + BigInt(t.dec)) / BigInt(t.p0),
  }));
  const world = new SavingsWorld({ session, identity, prices, artifacts: loadAnyArtifact, sets, bootstrapDeposits,
    urArtifact: JSON.parse(readFileSync(urPath, "utf8")) });
  await world.boot();
  await session.send(world.world.basket, "setResponse", [{ leashBp: 25, interval: 1800, tiltBp: 0, leanCapBp: 0 }]);
  const { rebalance_fills: fills } = await world.step();
  assert.ok(fills.some((fill) => fill.side === "buy") && fills.some((fill) => fill.side === "sell"));
  assert.equal(new Set(fills.map((fill) => fill.group)).size, 1);
  const receipt = await session.client.getTransactionReceipt({ hash: fills[0].transaction });
  assert.equal(receipt.status, "success");
  const [plan] = parseEventLogs({ abi: world.world.net.upkeep.abi, logs: receipt.logs, eventName: "RebalancePlan" });
  for (const fill of fills) {
    const buy = fill.side === "buy";
    assert.equal(fill.planned_amount, String(plan.args[buy ? "buys" : "sells"][fill.token]));
    assert.equal(fill.limits, plan.args[buy ? "buyLimits" : "sellLimits"][fill.token]);
    assert.ok(BigInt(fill.planned_amount) > 0n);
    assert.notEqual(fill.urgency, null);
  }
  assert.ok(fills.some((fill) => fill.limits !== 0), "at least one sizing cap constrained the response");
});

test("the local world runs the campaign's accumulation sleeve within the EVM code size limit", { skip }, async () => {
  const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
  const prices = existsSync(pricesPath) ? JSON.parse(readFileSync(pricesPath, "utf8")) : null;
  const world = new SavingsWorld({ session, identity, artifacts: loadAnyArtifact, prices,
    urArtifact: JSON.parse(readFileSync(urPath, "utf8")),
    sets: { "scenario.ticks_per_day": "1", "scenario.borrower": "",
      "machine.accumulation_enabled": "true" } });
  await world.boot();
  const { basket, machine, tokens } = world.world;
  const { upkeep, accumulationSleeve: sleeve, sleeveModule } = machine;
  const call = (contract, name, args) => session.call(contract, name, args);
  assert.equal(await call(basket, "equityWheel"), getAddress(upkeep.address));
  assert.equal(await call(upkeep, "sleeveModule"), getAddress(sleeveModule.address));
  assert.equal(await call(basket, "lendingSleeve"), getAddress(sleeve.address));
  assert.equal(await call(sleeve, "basket"), getAddress(basket.address));
  assert.equal(await call(sleeve, "governance"), await call(basket, "governance"));
  assert.deepEqual(await call(basket, "lending"), [0, 0, 10_000]);
  assert.deepEqual(await call(sleeve, "params"), [1095, 30, 60, 1, false,
    50_000_000_000_000_000n, 50_000_000_000_000_000n, 16_000_000_000_000_000_000n, 500_000_000_000_000_000n]);
  for (const [i, token] of tokens.entries()) {
    const index = [BigInt(i)];
    const constituent = await call(basket, "constituents", index);
    assert.equal(await call(sleeve, "tokens", index), getAddress(token.erc20.address));
    assert.equal(await call(sleeve, "scales", index), 10n ** BigInt(token.dec));
    assert.equal(await call(sleeve, "weights", index), constituent[9]);
  }
  const code = await session.client.getCode({ address: upkeep.address });
  assert.ok(code && (code.length - 2) / 2 <= 24_576);
  await world.step();
  const observed = await call(sleeve, "observed");
  const next = await world.step();
  assert.equal(next.day, 1);
  assert.equal(await call(sleeve, "observed"), observed + 1n);
  assert.equal(next.basket_holdings.has_sleeve, true);
  addsUp(next);
});

test("implied citizen arrival rate uses the configured multiplier", () => {
  const pop = { debtor_rate: 6, investor_rate: 30 };
  assert.equal(operatingSettings({}, pop).annualMicros, 360_000_000n);
  const sets = { "scenario.citizens_per_household": "100", "scenario.operating_start_day": "2" };
  assert.equal(operatingSettings(sets, pop).annualMicros, 3_600_000_000n);
  assert.equal(operatingSettings(sets, pop).startDay, 2);
  assert.equal(operatingSettings({ ...sets, "scenario.citizen_arrival_rate": 0 }, pop).annualMicros, 0n);
});

test("falling K cannot fund a maintenance buy past the cheap-BUCK absorption limit", {
  skip: skip || (!existsSync(pricesPath) && "build the historical prices first"),
}, async () => {
  const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
  const sets = { "scenario.ticks_per_day": 1, "scenario.borrower": "", "scenario.citizens_per_household": 0,
    "machine.accumulation_enabled": true, "deploy.k0": 0.5 };
  for (const key of ["initial_investors", "initial_debtors", "initial_savers", "initial_retirees",
    "investor_rate", "debtor_rate", "saver_rate"]) sets[`agents.HouseholdPopulationAgent.${key}`] = 0;
  const sim = new SavingsWorld({ session, identity, artifacts: loadAnyArtifact, sets,
    prices: JSON.parse(readFileSync(pricesPath, "utf8")), urArtifact: JSON.parse(readFileSync(urPath, "utf8")) });
  await sim.boot();
  await sim.step();
  sim.shock.arm("sell", 10_000_000, 1);
  const shock = await sim.step();
  assert.ok(shock.shk_sold_usd > 0);
  await sim.step();
  const before = await sim.step();
  // Isolate a reduction in the controller's ceiling while the sleeve is still warming up.
  const floor = 10n ** 17n;
  await session.send(sim.world.kctrl, "setRails", [floor, floor], { tag: "test:lower-K" });
  for (const frame of [await sim.step(), await sim.step()]) {
    assert.equal(BigInt(frame.buckK), floor);
    assert.ok(frame.market_diagnostics.basket_price_fresh);
    assert.ok(BigInt(frame.eq_signal_raw) > 1_100_000_000_000_000_000n);
    assert.ok(BigInt(frame.book_net_issued) < -BigInt(frame.book_ceiling));
    assert.equal(frame.rebalance_fills.some((f) => f.side === "buy"), false);
    assert.ok(BigInt(frame.sv.L) <= BigInt(before.sv.L));
  }
});

test("funded operating wallets settle accrued payroll and refill depleted reserves from wages", { skip }, async () => {
  const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
  const prices = existsSync(pricesPath) ? JSON.parse(readFileSync(pricesPath, "utf8")) : null;
  const world = new SavingsWorld({ session, identity, artifacts: loadAnyArtifact, prices,
    urArtifact: JSON.parse(readFileSync(urPath, "utf8")),
    sets: {
      "scenario.ticks_per_day": "1", "scenario.borrower": "",
      "scenario.citizens_per_household": "1000", "scenario.operating_capital_usd": "500000",
      "scenario.citizen_arrival_rate": "36.525",
      "agents.HouseholdPopulationAgent.initial_debtors": 0,
      "agents.HouseholdPopulationAgent.initial_savers": 0,
      "agents.HouseholdPopulationAgent.initial_investors": 2,
      "agents.HouseholdPopulationAgent.debtor_rate": 0,
      "agents.HouseholdPopulationAgent.saver_rate": 0,
      "agents.HouseholdPopulationAgent.investor_rate": 0,
    } });
  await world.boot();
  const frames = [];
  for (let day = 0; day <= 28; day++) {
    if ([5, 12, 19].includes(day)) {
      // Move the liquid reserve and its unused fiat to a firm. All funds
      // remain inside the economy, but the reserve must now rely on wages.
      const op = world.operatingEconomy;
      const w = world.world;
      for (const token of [w.buck, w.usdc]) {
        const owned = await op.balance(w, op.midTerm, token);
        const amount = token === w.buck ? owned * 9999n / 10_000n : owned;
        if (amount) await w.netMarket.execute(op.midTerm, token, "transfer", [op.businesses[0].wallet.address, amount]);
      }
    }
    const frame = (await world.step()).operating_economy;
    assert.equal(frame.initial_citizens, 2000);
    assert.equal(frame.arrived_citizens, Math.floor(day / 10));
    assert.equal(frame.citizens, 2000 + Math.floor(day / 10));
    assert.equal(BigInt(frame.entrant_usdc), 250_000_000n * BigInt(Math.floor(day / 10)));
    assert.equal(BigInt(frame.opening_usdc) + BigInt(frame.entrant_usdc)
      + BigInt(frame.sold_usdc) - BigInt(frame.bought_usdc), BigInt(frame.banked_usdc));
    assert.ok(BigInt(frame.business_buck) > 0n && BigInt(frame.citizen_buck) > 0n);
    assert.equal(BigInt(frame.citizen_buck), BigInt(frame.citizen_short_buck) + BigInt(frame.citizen_mid_buck));
    assert.equal(frame.business_cohorts.length, 3);
    assert.equal(BigInt(frame.payroll_accrual_buck) - BigInt(frame.payroll_buck), BigInt(frame.payroll_accrued_unpaid_buck));
    if (day < 6) assert.equal(frame.payroll_buck, "0");
    const flow = frame.daily_flows;
    assert.equal(BigInt(flow.spending_buck) + BigInt(flow.spending_gap_buck), BigInt(flow.planned_spending_buck));
    assert.ok(BigInt(flow.reserve_refill_buck) <= BigInt(flow.payroll_buck) * 7n / 100n);
    assert.ok(BigInt(flow.reserve_funded_spending_buck) <= BigInt(flow.reserve_release_buck));
    frames.push(frame);
  }
  const [open, close] = [frames[0], frames.at(-1)];
  assert.ok(BigInt(close.bought_usdc) > 0n);
  assert.ok(BigInt(close.payroll_buck) > BigInt(open.payroll_buck));
  assert.ok(BigInt(close.spending_buck) > BigInt(open.spending_buck));
  assert.ok(BigInt(close.supplier_buck) > BigInt(open.supplier_buck));
  const receipts = world.operatingEconomy.receipts;
  assert.ok(receipts.length > 0, "some long-term saving is deposited into the basket");
  assert.equal(close.basket_receipts, receipts.length);
  const holdings = await Promise.all(receipts.map((rid) => session.call(world.world.basket, "holdings", [rid])));
  const basis = holdings.reduce((sum, [, amount]) => sum + amount, 0n);
  assert.ok(basis > 0n && BigInt(close.basket_usdc) > 0n);
  assert.equal(BigInt(close.basket_buck), basis, "contributions match actual receipt basis");
  assert.ok(frames.filter((frame) => BigInt(frame.daily_flows.reserve_refill_buck) > 0n).length >= 2);
});

for (const reserve of ["BUCK", "USDC"]) test(`ordinary citizens keep ${reserve} reserves on WebEVM`, { skip }, async () => {
  const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
  const prices = existsSync(pricesPath) ? JSON.parse(readFileSync(pricesPath, "utf8")) : null;
  const world = new SavingsWorld({ session, identity, artifacts: loadAnyArtifact, prices,
    urArtifact: JSON.parse(readFileSync(urPath, "utf8")),
    sets: {
      "scenario.operating_reserve_currency": reserve, "scenario.ticks_per_day": "1", "scenario.borrower": "",
      "agents.HouseholdPopulationAgent.initial_debtors": 0,
      "agents.HouseholdPopulationAgent.initial_savers": 1,
      "agents.HouseholdPopulationAgent.initial_investors": 1,
      "agents.HouseholdPopulationAgent.debtor_rate": 0,
      "agents.HouseholdPopulationAgent.saver_rate": 0,
      "agents.HouseholdPopulationAgent.investor_rate": 0,
    } });
  await world.boot();
  const frame = (await world.step()).operating_economy;
  assert.equal(frame.citizens, 10);
  assert.equal(frame.opening_usdc, "500000000");
  assert.equal(frame.entrant_usdc, "0");
  assert.equal(frame.reserve_currency, reserve);
  assert.ok(BigInt(frame.citizen_mid_reserve_buck_equivalent) > 0n);
  if (reserve === "USDC") {
    assert.equal(frame.citizen_mid_buck, "0");
    assert.ok(BigInt(frame.bought_usdc) > 0n && BigInt(frame.sold_usdc) > 0n);
  } else {
    assert.ok(BigInt(frame.citizen_short_buck) > 0n && BigInt(frame.citizen_mid_buck) > 0n);
  }
  assert.ok(BigInt(frame.spending_buck) > 0n && BigInt(frame.funded_cash_spent_buck) > 0n);
  assert.equal(frame.payroll_buck, "0");
  assert.equal(world.operatingEconomy.receipts.length, 0);
});

test("a citizen population can grow from an empty opening cohort on WebEVM", { skip }, async () => {
  const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
  const prices = existsSync(pricesPath) ? JSON.parse(readFileSync(pricesPath, "utf8")) : null;
  const world = new SavingsWorld({ session, identity, artifacts: loadAnyArtifact, prices,
    urArtifact: JSON.parse(readFileSync(urPath, "utf8")),
    sets: {
      "scenario.ticks_per_day": "1", "scenario.borrower": "",
      "scenario.citizens_per_household": 0, "scenario.citizen_arrival_rate": 365.25,
      "scenario.operating_start_day": 1,
      "agents.HouseholdPopulationAgent.initial_debtors": 0,
      "agents.HouseholdPopulationAgent.initial_savers": 0,
      "agents.HouseholdPopulationAgent.initial_investors": 0,
      "agents.HouseholdPopulationAgent.debtor_rate": 0,
      "agents.HouseholdPopulationAgent.saver_rate": 0,
      "agents.HouseholdPopulationAgent.investor_rate": 0,
    } });
  await world.boot();
  assert.equal((await world.step()).operating_economy, undefined);
  const open = (await world.step()).operating_economy;
  assert.equal(open.citizens, 0);
  assert.equal(open.opening_usdc, "0");
  assert.equal(open.bought_usdc, "0");
  const frame = (await world.step()).operating_economy;
  assert.equal(frame.citizens, 1);
  assert.equal(frame.arrived_citizens, 1);
  assert.equal(frame.entrant_usdc, "50000000");
  assert.ok(BigInt(frame.citizen_short_buck) > 0n && BigInt(frame.citizen_mid_buck) > 0n);
});

test("fixed units cover subscriptions through a household deposit and redemption", { skip }, async () => {
  const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
  const prices = existsSync(pricesPath) ? JSON.parse(readFileSync(pricesPath, "utf8")) : null;
  const world = new SavingsWorld({ session, identity, artifacts: loadAnyArtifact, prices,
    urArtifact: JSON.parse(readFileSync(urPath, "utf8")),
    sets: { "scenario.ticks_per_day": 1, "machine.protected_core": "true",
      "machine.accumulation_enabled": "true" } });
  await world.boot();
  const w = world.world;
  const checkBacking = async () => {
    const rows = await w.protectedCore();
    for (const [i, row] of rows.entries()) {
      const c = await session.call(w.basket, "constituents", [BigInt(i)]);
      const numerator = row.subscribed * c[2] * 10n ** BigInt(c[1]);
      assert.equal(row.required, (numerator + 10n ** 36n - 1n) / 10n ** 36n);
      assert.ok(row.physical >= row.held && row.held >= row.required && row.required > 0n);
    }
    return rows[0].subscribed;
  };
  assert.ok(await checkBacking() >= 10_000_000_000n); // Jubilee may also subscribe during bootstrap.
  const params = await session.call(w.machine.accumulationSleeve, "params");
  assert.ok(await session.call(w.basket, "liquidityTarget") > 0n);
  assert.equal(params[4], true);
  assert.equal(params[8], 50_000_000_000_000_000n);
  const opening = (await world.step()).basket_ownership;
  assert.equal(opening.receipts.simlp, 1);
  assert.equal(opening.receipts.deployer, undefined);
  const ownership = async () => world.readReceipts(world, await world.savings());
  const rpc = async (method, params = []) => {
    const [reply] = await world.rpc([{ jsonrpc: "2.0", id: 1, method, params }]);
    assert.ifError(reply.error);
    return reply.result;
  };
  const before = await checkBacking();
  const save = await rpc("sim_household_wallet_action", ["save", "100000000"]);
  assert.match(save.message, /Saved in BUCK/);
  const [receipt] = (await rpc("sim_household_wallet")).receipts;
  assert.equal(await checkBacking(), before + BigInt(receipt.basis));
  const deposited = await ownership();
  assert.equal(BigInt(deposited.shares.debtor) - BigInt(opening.shares.debtor ?? 0), BigInt(receipt.shares));
  const closing = (await world.step()).basket_ownership;
  const funded = await checkBacking();
  assert.match((await rpc("sim_household_wallet_action", ["redeem", receipt.id])).message, /Redeemed receipt/);
  assert.ok(await checkBacking() < funded);
  const exited = await ownership();
  assert.equal(BigInt(closing.shares.debtor) - BigInt(exited.shares.debtor ?? 0), BigInt(receipt.shares));
  assert.equal(exited.receipts.debtor ?? 0, closing.receipts.debtor - 1);
  assert.ok(BigInt((await rpc("sim_household_wallet")).receipts[0].paid) > 0n);
});
