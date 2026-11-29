// The savings sandbox's world in the tab (core/js/src/scenarios/savings-world.js), on webevm in Node:
// it boots the basket machine with economy.toml's cast, runs days, and each day's frame has what the
// savings page draws (sandbox/src/savings/model.js row()). The page's own wallet (Saver) then acts in
// it through the world's JSON-RPC, as it does against the Python server: enrolment, a TOKEN deposit,
// its receipt.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parseEventLogs } from "viem";
import { loadAnyArtifact, artifactsAvailable, repoRoot, nodeWebevmSession } from "../src/nodefs.js";
import { SavingsWorld, SAVINGS_NODE_OPTIONS } from "../src/scenarios/savings-world.js";
import { row } from "../sandbox/src/savings/model.js";
import { Saver } from "../sandbox/src/savings/wallet.js";

let identity;
try { identity = (await import("../src/identity.js")).default; } catch { /* kernel unavailable */ }
const urPath = join(repoRoot(), "alberta_buck/sim/artifacts/UniversalRouter.json");
const pricesPath = join(repoRoot(), "core/js/artifacts/savings-prices.json");
const skip = !identity || !artifactsAvailable() || !existsSync(urPath) ? "build kernels and contract artifacts first" : false;

test("the savings world runs days, frames them for the page, and serves the page's wallet", { skip }, async () => {
  const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
  // The economy's TOKENs and price paths (make sandbox-artifacts writes them).
  const prices = existsSync(pricesPath) ? JSON.parse(readFileSync(pricesPath, "utf8")) : null;
  const world = new SavingsWorld({ session, identity, artifacts: loadAnyArtifact, prices,
    urArtifact: JSON.parse(readFileSync(urPath, "utf8")),
    sets: { "agents.HouseholdPopulationAgent.initial_investors": "2", "agents.HouseholdPopulationAgent.debtor_rate": 0,
            "scenario.seed": "7",
            "scenario.borrower": "custom", "scenario.custom_borrower": {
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
  assert.equal(r.ref.length, world.world.tokens.length);
  if (prices) {
    assert.deepEqual(world.world.tokens.map((t) => t.sym), ["LABR", "CNST", "FOOD", "NRGC", "PAXG"],
      "the economy's five TOKENs");
    assert.deepEqual(r.ref, prices.series.history.map((s) => s[2]), "each pool pinned to its history");
  }
  assert.ok(r.su.every((p) => p > 0) && r.sb.every((p) => p > 0), "spot prices on every pool");
  assert.equal(f.sv?.kind, "equity", "the equity basket's savings block");
  assert.ok(r.sp > 0n || Number(f.sv.sp) > 0, "a share price");
  assert.ok(f.households && f.households.active >= 2, "the households' aggregate");
  assert.equal(r.weights.length, world.world.tokens.length, "held and target weights");
  // The wheel turned to completion: its pending() view read no work, or the settle hit its cap.
  assert.ok(f.wh_settled || f.wh_turns === world.keeper.maxTicks, `wheel ${f.wh_turns} ${f.wh_settled}`);

  // The page's wallet, through the world's JSON-RPC, exactly as through the Python server's.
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
  const saver = new Saver({ link, info });
  const householdAddress = world.world.holderAddress(world.pop.featured.account);
  const householdCash = await session.call(world.world.usdc, "balanceOf", [householdAddress]);
  assert.notEqual(householdAddress.toLowerCase(), saver.address.toLowerCase());
  await saver.enroll();
  assert.ok(await session.call(world.world.reg, "isVerified", [saver.address]), "enrolled as an identity");
  assert.equal(await session.call(world.world.buck, "balanceOf", [saver.address]), 0n);
  const tok = info.tokens[0];
  const amount = 10n ** BigInt(tok.decimals);           // one whole TOKEN, minted by the faucet
  const [mint, approve, deposit] = await saver.send([
    { to: tok.address, abi: (await import("../sandbox/src/savings/abi.js")).ERC20, functionName: "mint",
      args: [saver.address, amount] },
    { to: tok.address, abi: (await import("../sandbox/src/savings/abi.js")).ERC20, functionName: "approve",
      args: [info.basket, amount] },
    { to: info.basket, abi: (await import("../sandbox/src/savings/abi.js")).BASKET, functionName: "depositToken",
      args: [tok.address, amount, 0n] },
  ]);
  assert.ok(mint.ok && approve.ok, `${mint.reason} ${approve.reason}`);
  assert.ok(deposit.ok, `the deposit: ${deposit.reason}`);
  assert.equal(await session.call(world.world.usdc, "balanceOf", [householdAddress]), householdCash);
  assert.equal(session.mismatches.length, 0);
});

test("confirmed paired fills include their authoritative sizing limits", {
  skip: skip || (!existsSync(pricesPath) && "build the sandbox price tape first"),
}, async () => {
  const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
  const prices = JSON.parse(readFileSync(pricesPath, "utf8"));
  const sets = { "scenario.prices": "sine", "scenario.ticks_per_day": 1 };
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
