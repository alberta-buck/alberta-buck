// Staged admission and its automatic dispatcher share one existing primary
// world. The same chronology runs in Python; no substitute cash/credit ledger.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { nodeWebevmSession } from "../src/nodefs.js";
import { buildEquilibriumWorld } from "../src/scenarios/eqworld.js";
import { CreditHouseholdAgent } from "../src/agents/credit-household.js";
import { HouseholdLivingVendors } from "../src/agents/household-calendar.js";
import { OperatingUsdcFlows } from "../src/agents/operating-usdc.js";
import { TransactionReceiptPending } from "../src/session.js";
import { advanceTime, DAY } from "../src/buckworld.js";
import { artifact } from "../artifacts/bundle.mjs";
import * as identity from "../src/identity.js";
// Pinned to vectors and fixtures computed at one second a block (the clock before 2026-11-15 night):
// these sessions keep it until the vectors are regenerated at Ethereum's 12 s (BLOCK_SECONDS).
const PINNED_CLOCK = { blockSeconds: 1 };

const RAW = 1_000_000n;
const spec = JSON.parse(readFileSync(new URL("../../../test/fixtures/household-refinance.json", import.meta.url))).programme;
const BANK = "0x000000000000000000000000000000000000dEaD";

test("automatic debtors stage closing, resume cash and serialize calendar/receipt work", async (t) => {
  const s = await nodeWebevmSession(PINNED_CLOCK);
  const world = await buildEquilibriumWorld(s, artifact, { identity, wheelArb: false, targetBuck: 1_000_000n * RAW,
    urArtifact: JSON.parse(readFileSync(new URL("../../../alberta_buck/sim/artifacts/UniversalRouter.json", import.meta.url))),
  });
  const actors = spec.members.map((member, i) => new CreditHouseholdAgent({
    account: { address: `0x${(0xabf000n + BigInt(i)).toString(16).padStart(40, "0")}` }, member, settings: spec.settings,
  }));
  const [a, b] = actors, ctr = {};
  for (const x of actors) { await x.setup(world); await world.households.openTrading(x.account); }
  assert.deepEqual(actors.map((x) => x.p.phase), spec.adoption_phases);
  world.householdEpoch = (await s.client.getBlock()).timestamp;
  const at = async (day) => {
    await advanceTime(world, world.householdEpoch + BigInt(day * DAY) - (await s.client.getBlock()).timestamp);
    await world.turnWheel(); await s.send(world.kctrl, "compute");
  };
  const step = (x, day, explicit = false) => x.advanceNetRefinancing(world, day, ctr,
    { forecasts: explicit ? spec.forecasts : {} });
  const principal = async (x) => (await world.netCreditOps.household(world.holderAddress(x.account), world._credits.get(x.account.address))).issued;
  for (const x of actors) {
    assert.equal(await step(x, 0), false);
    assert.ok(x.started); assert.equal(await s.call(world.usdc, "balanceOf", [world.holderAddress(x.account)]), BigInt(spec.seed_usdc));
    assert.equal(await principal(x), 0n); assert.equal(x.netRefinanceDay, null);
  }
  t.diagnostic("actual opening capital; different keyed adoption days");
  await at(1); await a.calendarMachine.prepare(world, 1);
  const before = { block: (await s.client.getBlock()).number, mortgage: a.mortgage, shadow: a.hypoMortgage };
  a.p.utilization = spec.insufficient_utilization;
  assert.equal((await a.assessNetRefinance(world, 1, spec.forecasts)).plan, null, "future K/capacity cannot finance the programme");
  a.p.utilization = spec.settings.utilization;
  world.seniorLiens = true;
  a.mortgage = a.face;
  const locked = await a.assessNetRefinance(world, 1, spec.forecasts);
  assert.equal(locked.plan, null);
  assert.ok(locked.context.rejections["senior-lien"] > 0);
  a.mortgage = before.mortgage;
  world.seniorLiens = false;
  const { plan, verdict, context } = await a.assessNetRefinance(world, 1, spec.forecasts);
  assert.equal((await s.client.getBlock()).number, before.block); assert.equal(a.mortgage, before.mortgage);
  assert.equal(a.hypoMortgage, before.shadow);
  assert.ok(plan, JSON.stringify(context, (_, v) => typeof v === "bigint" ? String(v) : v));
  assert.equal(context.reason, "worthwhile-staged-refinance");
  assert.ok(verdict.go && context.programme.score.go && context.programme.tranches > 1n);
  const fixed = spec.settings.switch_k * 1000, allocated = context.programme.fixed_cost_allocated;
  assert.equal(plan.switch_cost, BigInt(fixed) * RAW);
  assert.ok(allocated > 0 && allocated < fixed);
  assert.ok(verdict.value - fixed + allocated < 0, "the standalone first tranche would decline the full startup fee");
  assert.equal(-context.programme.score.parts.fixed, fixed);
  assert.ok(context.programme.economics.new_spendable > context.selected.economics.new_spendable);
  assert.ok(context.selected.export_cushion_buck > 0n);
  const issue = world.netCreditOps.issueCandidate, observations = [];
  let concurrent;
  try {
    world.netCreditOps.issueCandidate = async (...args) => {
      const result = await issue(...args), owner = world.holderAddress(a.account);
      const before = await s.call(world.buck, "netBalanceScaled", [owner]);
      await advanceTime(world, 60);
      observations.push([before, await s.call(world.buck, "netBalanceScaled", [owner])]);
      return result;
    };
    concurrent = await Promise.allSettled([step(a, 1, true), step(a, 1, true)]);
  } finally { world.netCreditOps.issueCandidate = issue; }
  assert.equal(concurrent.filter((r) => r.status === "fulfilled" && r.value).length, 1);
  assert.equal(concurrent.filter((r) => r.status === "rejected" && /dispatcher is already/.test(r.reason)).length, 1);
  assert.equal(a.refis, 1, a.lastError); assert.ok(a.refinanceClosed); assert.equal(a.switchPaid, BigInt(fixed) * RAW);
  assert.ok(observations.length && observations[0][1] < observations[0][0]);
  assert.ok(await s.call(world.buck, "balanceOf", [world.holderAddress(a.account)]) >= plan.reserve_floor);
  assert.equal(await principal(a), plan.candidate.requestedSpendable + plan.candidate.premium);
  assert.equal(a.nextDecision, 2); assert.equal(await step(b, 1), false);
  let block = (await s.client.getBlock()).number, issued = await principal(a);
  assert.equal(await step(a, 1), false); assert.equal((await s.client.getBlock()).number, block);
  assert.equal(await principal(a), issued);
  t.diagnostic("programme admitted; one full closing fee and no duplicate same-day loan");

  await at(2);
  const pay = world.netSettlementOps.payExact;
  try {
    world.netSettlementOps.payExact = async (...args) => {
      const result = await pay(...args); throw new TransactionReceiptPending(result.receipt.transactionHash);
    };
    await step(a, 2);
  } finally { world.netSettlementOps.payExact = pay; }
  const m = a.refinanceMachine;
  assert.ok(m.active); assert.equal(m.flow.phase, "mortgage"); assert.equal(m.flow.status, "pending");
  issued = await principal(a);
  const paid = a.externalPaid, bank = await s.call(world.usdc, "balanceOf", [BANK]);
  await at(3); assert.ok(await step(a, 3));
  assert.equal(m.active, false); assert.equal(a.refis, 2); assert.equal(await principal(a), issued);
  assert.ok(a.externalPaid > paid); assert.equal(await s.call(world.usdc, "balanceOf", [BANK]), bank);
  assert.equal(a.switchPaid, BigInt(fixed) * RAW);

  await at(4);
  const start = a.startNetRefinance;
  try {
    a.startNetRefinance = (world, plan, ...args) =>
      start.call(a, world, { ...plan, minimum_usdc: plan.export_buck * 2n }, ...args);
    await step(a, 4);
  } finally { a.startNetRefinance = start; }
  assert.ok(m.settlementDue); assert.equal(m.flow.phase, "export"); assert.equal(a.refis, 2);
  issued = await principal(a);
  await at(5);
  const assess = a.assessNetRefinance;
  try {
    a.assessNetRefinance = () => { throw new Error("unsettled export cannot request new credit"); };
    assert.ok(await step(a, 5));
  } finally { a.assessNetRefinance = assess; }
  assert.equal(m.settlementDue, false); assert.equal(a.refis, 3, a.lastError); assert.equal(await principal(a), issued);
  t.diagnostic("lost bank receipt recovered once; next refused export resumed without a new loan");

  await at(6);
  issued = await principal(a); const retired = a.externalPaid, observe = world.netCreditOps.quoteGlobalReliefRate;
  try {
    world.netCreditOps.quoteGlobalReliefRate = () => { throw new Error("fund mark unavailable"); };
    assert.ok(await step(a, 6)); assert.equal(a.lastAction, "refinance-unavailable");
    assert.equal(await step(a, 6), false);
  } finally { world.netCreditOps.quoteGlobalReliefRate = observe; }
  assert.equal(await principal(a), issued); assert.equal(a.externalPaid, retired);
  assert.equal(m.events.at(-1).status, "unavailable"); assert.equal(a.nextDecision, 7);
  await at(7); assert.ok(await step(a, 7)); assert.equal(a.refis, 4, a.lastError);

  await at(9); b.p.utilization = spec.insufficient_utilization;
  assert.ok(await step(b, 9, true)); assert.equal(b.lastAction, "declined"); assert.equal(b.joined, false);
  assert.equal(b.nextDecision, 21); assert.equal(b.refinanceMachine.events.at(-1).status, "declined");
  await at(10); assert.equal(await step(b, 10), false); assert.equal(await principal(b), 0n);
  await at(21); b.p.utilization = spec.settings.utilization;
  assert.ok(await step(b, 21, true)); assert.equal(b.refis, 1, JSON.stringify({ error: b.lastError,
    status: b.refinanceMachine.status(), plan: b.refinanceMachine.flow?.plan,
    accounts: b.refinanceMachine.events.at(-1)?.accounts }, (_, v) => typeof v === "bigint" ? String(v) : v));
  assert.equal(b.nextDecision, 22);
  await at(22); b.divestDay = 22;
  const owed = await principal(b);
  assert.equal(await step(b, 22), false, "a leaving household's work belongs to its exit dispatcher");
  assert.equal(await principal(b), owed); b.divestDay = null;
  t.diagnostic("unavailable marks stop sends; pre-adoption declines retain cadence; issuers assess daily");

  await at(30); issued = await principal(a);
  const mint = a.calendarMachine.mint;
  try {
    a.calendarMachine.mint = async (...args) => {
      const receipt = await mint.apply(a.calendarMachine, args); throw new TransactionReceiptPending(receipt.transactionHash);
    };
    assert.ok(await step(a, 30));
  } finally { a.calendarMachine.mint = mint; }
  assert.ok(a.calendarMachine.active); assert.equal(a.incomeTotal, 0n); assert.equal(await principal(a), issued);
  assert.ok(await step(a, 30));
  assert.equal(a.calendarMachine.active, false); assert.equal(a.incomeTotal, a.incomeAnnual / 12n);
  assert.equal(await principal(a), issued); assert.equal(a.refis, 4);
  await at(31);
  try {
    world.netSettlementOps.payExact = async (...args) => { await pay(...args); throw new TransactionReceiptPending(null); };
    assert.ok(await step(a, 31));
  } finally { world.netSettlementOps.payExact = pay; }
  assert.ok(m.active); assert.equal(m.flow.status, "pending"); assert.equal(m.flow.hash, null);
  issued = await principal(a); const wages = a.incomeTotal, finalBank = await s.call(world.usdc, "balanceOf", [BANK]);
  await at(60); assert.ok(await step(a, 60));
  assert.equal(a.incomeTotal, wages); assert.equal(await principal(a), issued);
  assert.equal(await s.call(world.usdc, "balanceOf", [BANK]), finalBank);
  assert.equal(a.calendarMachine.incomeDue, a.incomeAnnual / 12n);
  assert.ok(a.hypoPaid > 0n && a.hypoInterest > 0n);
  assert.deepEqual(m.events.filter((e) => e.status === "planned" && e.kind !== "calendar").map((e) => e.day), [1, 2, 4, 7, 31]);
  assert.equal(a.netDispatching, false);
  t.diagnostic("wage recovery precedes new credit; unknown bank outcome blocks the next payday send");
});

test("retirement income and fund transfers reconcile both statements", async () => {
  const s = await nodeWebevmSession(PINNED_CLOCK);
  const world = await buildEquilibriumWorld(s, artifact, { identity, wheelArb: false, targetBuck: 1_000_000n * RAW,
    urArtifact: JSON.parse(readFileSync(new URL("../../../alberta_buck/sim/artifacts/UniversalRouter.json", import.meta.url))),
  });
  const { flow } = JSON.parse(readFileSync(new URL("../../../test/fixtures/household-calendar.json", import.meta.url)));
  const a = new CreditHouseholdAgent({ account: { address: "0x0000000000000000000000000000000000abf078" },
    settings: { ...flow.settings, age: 64.9, usd_fund_share: .4, pension_frac: .2, cash_k: 0, pay_day: 0 } });
  await a.setup(world);
  const cal = a.calendarMachine, ctr = {};
  for (const day of [0, 30, 60, 61]) {
    if (day) await advanceTime(world, cal.epoch + BigInt(day * DAY) - (await s.client.getBlock()).timestamp);
    assert.equal(await cal.advance(world, day, ctr), false);
    if (day === 61) assert.equal(await a.advanceNetDrawdown(world, day, ctr), true);
  }
  await a.record(world, 61);
  const mark = a.ledger.at(-1), report = mark.statement;
  assert.equal(report.provisional, false);
  for (const side of ["buck", "mortgage"]) {
    const book = Object.fromEntries(Object.entries(report[side]).map(([k, v]) => [k, BigInt(v)]));
    assert.equal(book.other_cash, 0n);
    assert.equal(book.wages, 20_000n * RAW);
    assert.equal(book.pension, 4_000n * RAW);
    assert.ok(book.fund_draw > 0n && book.fund_return > 0n);
    assert.equal(book.mortgage, book.opening_mortgage + book.interest - book.normal_bank_paid);
    assert.equal(book.net_worth, book.opening_worth + book.wages + book.pension + book.fund_return
      - book.living - book.insurance - book.interest);
    assert.equal(book.net_worth, (side === "buck" ? mark.nw : mark.hypo) + a.face);
  }
});

test("household living payments reach one operating vendor after receipt recovery", async () => {
  const s = await nodeWebevmSession(PINNED_CLOCK);
  const world = await buildEquilibriumWorld(s, artifact, { identity, wheelArb: false, targetBuck: 1_000_000n * RAW,
    urArtifact: JSON.parse(readFileSync(new URL("../../../alberta_buck/sim/artifacts/UniversalRouter.json", import.meta.url))),
  });
  const { flow } = JSON.parse(readFileSync(new URL("../../../test/fixtures/household-calendar.json", import.meta.url)));
  const household = new CreditHouseholdAgent({ account: { address: "0x0000000000000000000000000000000000abf079" },
    member: "named-debtor", settings: { ...flow.settings, pay_day: 0 } });
  await household.setup(world);
  const cal = household.calendarMachine, balance = (address) => s.call(world.usdc, "balanceOf", [address]);
  const at = async (day) => advanceTime(world, cal.epoch + BigInt(day * DAY) - (await s.client.getBlock()).timestamp);
  const living = BigInt(flow.living), regularBankPayment = BigInt(flow.full_premium) + household.payment;
  const bankBefore = await balance(BANK);
  assert.equal(await household.advanceNetCalendar(world, 0), false);
  await at(30);
  assert.equal(await household.advanceNetCalendar(world, 30), false);
  assert.equal(await balance(BANK) - bankBefore, living + regularBankPayment);

  const first = (await world.proxyFor({ address: "test:vendor:0" })).address;
  const second = (await world.proxyFor({ address: "test:vendor:1" })).address;
  const vendors = world.householdLivingVendors = new HouseholdLivingVendors([first, second]);
  assert.equal(vendors.recipient(household.member), second);
  const pay = world.netSettlementOps.payExact;
  await at(60);
  try {
    world.netSettlementOps.payExact = async (...args) => {
      assert.equal(args[1], second);
      const result = await pay(...args);
      throw new TransactionReceiptPending(result.receipt.transactionHash);
    };
    assert.equal(await household.advanceNetCalendar(world, 60), true);
  } finally { world.netSettlementOps.payExact = pay; }
  assert.equal(await balance(second), living);
  assert.equal(vendors.received(second), 0n);
  assert.equal(household.livingPaid, living);
  assert.equal(household.hypoLiving, 2n * living);

  const replacement = world.householdLivingVendors = new HouseholdLivingVendors([first]);
  assert.equal(await household.advanceNetCalendar(world, 60), false);
  assert.equal(await household.advanceNetCalendar(world, 60), false);
  assert.equal(await balance(second), living);
  assert.equal(await balance(first), 0n);
  assert.equal(await balance(BANK) - bankBefore, living + 2n * regularBankPayment);
  assert.equal(vendors.received(second), living);
  assert.equal(replacement.received(first), 0n);
  assert.equal(household.livingPaid, 2n * living);
  assert.deepEqual(household.householdEventsSince().filter((event) => event.recipient).map((event) => event.recipient), [second]);
});

test("complementary USDC payroll rolls arrears and spends only confirmed earnings", async () => {
  const s = await nodeWebevmSession(PINNED_CLOCK);
  const world = await buildEquilibriumWorld(s, artifact, { identity, wheelArb: false, targetBuck: 1_000_000n * RAW,
    urArtifact: JSON.parse(readFileSync(new URL("../../../alberta_buck/sim/artifacts/UniversalRouter.json", import.meta.url))),
  });
  const keys = ["first", "second", "citizen"].map((name) => ({ address: `test:operating-usdc:${name}` }));
  const wallets = [];
  for (const key of keys) wallets.push(await world.proxyFor(key));
  const [first, second, citizen] = wallets, firms = [first, second], shares = [3n, 2n];
  await world.fiatIn(keys[0], 30n); await world.fiatIn(keys[1], 100n);
  const balances = () => Promise.all(wallets.map((wallet) => s.call(world.usdc, "balanceOf", [wallet.address])));
  const flows = new OperatingUsdcFlows(), pay = world.netSettlementOps.payExact;
  try {
    world.netSettlementOps.payExact = async (...args) => {
      const result = await pay(...args);
      if (args[0] === citizen.address) throw new TransactionReceiptPending(result.receipt.transactionHash);
      return result;
    };
    await assert.rejects(flows.act(world, firms, citizen, shares, 100n, 0), TransactionReceiptPending);
  } finally { world.netSettlementOps.payExact = pay; }
  assert.equal(flows.frame().payroll_usdc, "70");
  assert.equal(flows.frame().spending_usdc, "0");
  assert.deepEqual(await balances(), [37n, 60n, 33n]);

  await flows.act(world, firms, citizen, shares, 100n, 0);
  await flows.act(world, firms, citizen, shares, 100n, 0);
  assert.deepEqual(await balances(), [37n, 86n, 7n]);
  assert.equal(flows.frame().payroll_arrears_usdc, "30");
  assert.equal(flows.frame().spending_gap_usdc, "27");
  assert.equal(flows.reservedCash, 7n);
  await flows.act(world, firms, citizen, shares, 20n, 1);
  assert.equal(flows.frame().payroll_arrears_usdc, "5");
  await flows.act(world, firms, citizen, shares, 0n, 2);
  assert.deepEqual(await balances(), [22n, 96n, 12n]);
  const { firms: rows, ...frame } = flows.frame();
  assert.deepEqual(frame, { payroll_due_usdc: "120", payroll_usdc: "120", payroll_arrears_usdc: "0", payroll_misses: 2,
    planned_spending_usdc: "108", spending_usdc: "108", spending_arrears_usdc: "0", spending_gap_usdc: "0",
    spending_misses: 0, saved_usdc: "12" });
  assert.deepEqual(rows.map((firm) => firm.payroll_usdc), ["72", "48"]);
});
