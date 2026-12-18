import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MortgageBook, mortgagePayment } from "../src/agents/household-calendar.js";
import { DayClock } from "../src/scenarios/eqworld.js";

const vectors = JSON.parse(readFileSync(new URL("../../../test/fixtures/household-calendar.json", import.meta.url)));
test("farm mortgage amortizes through year five and the full term", () => {
  const c = vectors.amortization, principal = BigInt(c.principal), rate = BigInt(c.apr_ppb);
  const payment = mortgagePayment(principal, Number(rate) / 1e9), book = new MortgageBook(principal, rate);
  assert.equal(payment, BigInt(c.payment));
  assert.equal(mortgagePayment(301n, 0), 2n);
  for (let day = 30; day <= 9000; day += 30) {
    book.advance(day);
    const amount = book.state.balance < payment ? book.state.balance : payment;
    book.recordPayment(`month:${day}`, day, amount);
  }
  for (const { day, balance, interest, paid } of c.marks) {
    assert.deepEqual(book.at(day), { day, balance: BigInt(balance), interest: BigInt(interest), paid: BigInt(paid) });
  }
});

for (const c of vectors.cases) test(`dated mortgage: ${c.name}`, () => {
  const book = new MortgageBook(BigInt(c.principal), BigInt(c.apr_ppb), c.start_day);
  for (const step of c.steps) {
    if (Object.hasOwn(step, "advance")) book.advance(step.advance);
    if (step.pay) assert.equal(book.recordPayment(step.pay.key, step.pay.day, BigInt(step.pay.amount)), step.changed ?? true);
    const before = book.state;
    const state = Object.hasOwn(step, "at") ? book.at(step.at) : book.state;
    assert.deepEqual(book.state, before);
    assert.deepEqual(state, Object.fromEntries(Object.entries(step.expected).map(([k, v]) => [k, k === "day" ? v : BigInt(v)])));
    assert.equal(state.balance, book.principal + state.interest - state.paid);
  }
});
test("a delayed receipt corrects debt from its effective day", () => {
  const [timely, late, shadow] = Array.from({ length: 3 }, () => new MortgageBook(400_000_000_000n, 60_000_000n));
  timely.advance(10); timely.recordPayment("bank", 10, 100_000_000_000n);
  for (const b of [timely, late, shadow]) b.advance(90);
  const overstated = late.state.interest;
  late.recordPayment("bank", 10, 100_000_000_000n);
  assert.deepEqual(late.state, timely.state);
  assert.ok(late.state.interest < overstated); assert.equal(overstated, shadow.state.interest);
  assert.equal(shadow.state.paid, 0n); assert.ok(shadow.state.balance > late.state.balance);
  const stepped = new MortgageBook(400_000_000_000n, 60_000_000n);
  for (let day = 1; day <= 90; day++) stepped.advance(day);
  assert.deepEqual(stepped.state, shadow.state);
});
test("conflicting history and overpayments refuse atomically", () => {
  const book = new MortgageBook(100n, 0n);
  book.advance(10); assert.equal(book.recordPayment("later", 10, 90n), true);
  const before = book.state, history = book.payments;
  for (const [key, day, amount, error] of [["later", 10, 89n, /allocation changed/],
    ["early", 0, 20n, /effective debt/], ["future", 11, 1n, /invalid/], ["zero", 10, 0n, /invalid/]]) {
    assert.throws(() => book.recordPayment(key, day, amount), error);
    assert.deepEqual(book.state, before); assert.deepEqual(book.payments, history);
  }
  assert.equal(book.recordPayment("later", 10, 90n), false);
  book.payments.set("later", { day: 0, amount: 1n });
  assert.deepEqual(book.payments, history);
  assert.throws(() => { book.state = null; }, TypeError);
});
test("invalid mortgage domains and overflow do not advance the clock", () => {
  for (const args of [[true, 0n], [-1n, 0n], [1n << 256n, 0n], [1n, -1n], [1n, 0n, .5]]) assert.throws(() => new MortgageBook(...args));
  const book = new MortgageBook((1n << 256n) - 1n, 1n), before = book.state;
  assert.throws(() => book.advance(1), /overflows/); assert.deepEqual(book.state, before);
  for (const day of [-1, .5, true, 2 ** 53]) assert.throws(() => book.advance(day));
  const arrived = new MortgageBook(100n, 0n, 5);
  arrived.advance(10);
  assert.throws(() => arrived.advance(9), /backwards/);
  assert.throws(() => arrived.at(4), /unavailable/);
});

test("absolute day clock absorbs five years of keeper work without calendar drift", async () => {
  let now = 1_000_000n, next = now, mines = 0;
  const world = { session: { client: {
    getBlock: async () => ({ timestamp: now }),
    request: async ({ method, params }) => {
      if (method === "evm_setNextBlockTimestamp") next = BigInt(params[0]);
      else if (method === "evm_mine") { now = next; mines++; }
      else throw new Error(`unexpected clock RPC ${method}`);
    },
  } } };
  const clock = new DayClock();
  for (let day = 0; day <= 1826; day++) {
    await clock.act(world, day, 0);
    assert.equal(now - world.householdEpoch, BigInt(day) * 86400n);
    // The existing keeper waits 601 seconds, as well as mining operations.
    now += 1200n;
    const before = now, count = mines;
    await clock.act(world, day, 0); await clock.act(world, day, 1);
    assert.equal(now, before); assert.equal(mines, count);
  }
  const saved = world.householdEpoch;
  await new DayClock().act(world, 1827, 0);
  assert.equal(world.householdEpoch, saved);
  now += 2n * 86400n;
  await assert.rejects(clock.act(world, 1828, 0), /exceeded its calendar day/);
  for (const day of [-1, .5, NaN, 2 ** 53]) await assert.rejects(clock.act(world, day, 0), /invalid/);
});

test("a nearly paid mortgage closes in its remaining 24 installments", () => {
  const principal = 35_000_000_000n;
  const payment = mortgagePayment(principal, .05, 24);
  assert.ok(payment > mortgagePayment(principal, .05));
  assert.equal(mortgagePayment(principal, 0, 24), (principal + 23n) / 24n);
  for (const bad of [0, 1.5, true, "24", 1201]) assert.throws(() => mortgagePayment(principal, .05, bad), /mortgage_payments/);
  const book = new MortgageBook(principal, 50_000_000n);
  for (let n = 1; n <= 24; n++) {
    book.advance(n * 30);
    assert.ok(book.state.balance > 0n);
    book.recordPayment(String(n), n * 30, book.state.balance < payment ? book.state.balance : payment);
  }
  assert.equal(book.state.balance, 0n);
  assert.equal(book.state.paid, principal + book.state.interest);
});
