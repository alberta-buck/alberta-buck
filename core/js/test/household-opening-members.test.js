import { test } from "node:test";
import assert from "node:assert/strict";
import { population, profile } from "../src/agents/household-policy.js";
import { HouseholdPopulationAgent } from "../src/agents/credit-household.js";
import { SavingsWorld } from "../src/scenarios/savings-world.js";

const debtor = { id: "family", label: "Family mortgages", role: "debtor" };
const investor = { id: "retiree", label: "Retirees", role: "investor" };

test("opening members validate separately from numbered members and retirees", () => {
  assert.deepEqual(population().opening_members, []);
  assert.deepEqual(population({ opening_members: [debtor] }).opening_members,
    [{ ...debtor, represented: 1, settings: {} }]);
  for (const [rows, error] of [
    [null, /list/], [{}, /list/], [[null], /record/],
    [[{ ...debtor, id: "family/1" }], /\.id/], [[{ ...debtor, id: "family\n" }], /\.id/],
    [[{ ...debtor, label: " " }], /label/],
    [[{ ...debtor, role: "retiree" }], /role/],
    [[debtor, { ...investor, id: debtor.id }], /duplicate/],
    [[{ ...debtor, represented: "3" }], /represented/], [[{ ...debtor, represented: 10001 }], /represented/],
    [[{ ...debtor, sale_day: 0 }], /sale_day/], [[{ ...investor, sale_day: 14 }], /sale_day/],
    [[{ ...debtor, settings: [] }], /settings/],
    [[{ ...debtor, settings: { role: "saver" } }], /unknown household settings/],
    [[{ ...debtor, settings: { home: 300 } }], /unknown household settings/],
  ]) assert.throws(() => population({ opening_members: rows }), error);
  const given = { initial_debtors: 1, initial_savers: 1, initial_investors: 0, initial_retirees: 1,
    opening_members: [{ ...debtor, represented: 10000 }] };
  assert.throws(() => population({ ...given, max_members: 3 }), /max_members/);
  assert.doesNotThrow(() => population({ ...given, max_members: 4 }));
  assert.throws(() => new HouseholdPopulationAgent({ ...given, max_members: 4, openingDebtor: {} }), /max_members/);
});

test("named opening members keep their profile, absolute sale date and own stable ID", async () => {
  const openingMembers = [
    { ...debtor, represented: 3, sale_day: 14, settings: { age: 47, home_k: 400, ltv: .5, apr: .045 } },
    { ...investor, represented: 2, settings: { age: 68, invest_income_k: 2 } },
  ];
  const settings = { home_k: 300, ltv: .5, cash_k: [20, 40], divest_rate: 0,
    invest_cash_k: [10, 20], premium_fixed_usd: 100, switch_k: 2 };
  const pop = new HouseholdPopulationAgent({
    makeAccount: (member) => ({ address: member }), population: "opening",
    initial_debtors: 1, initial_savers: 1, initial_investors: 0, initial_retirees: 1,
    debtor_rate: 0, saver_rate: 0, investor_rate: 0, lifecycle: true, mortgage_supply_share: .03,
    retired_age: [70, 70], opening_members: openingMembers,
    settings, openingDebtor: { age: 55, home_k: 800 },
  });
  const world = { tokens: [{}], proxyFor: async () => {}, pledgeInsured: async () => {},
    session: { call: async () => 1_000_000_000n } };
  await pop.setup(world);
  await pop.morning(world, 5);
  assert.deepEqual(pop.members.map((a) => a.member), [
    "opening/debtor/featured", "opening/debtor/named-family", "opening/investor/named-retiree",
    "opening/debtor/0", "opening/saver/0", "opening/investor/r0",
  ]);
  const [featured, family, retirees, numbered] = pop.members;
  assert.equal(featured.p.age, 55);
  assert.equal(featured.p.home_k, 800);
  assert.equal(numbered.p.home_k, 20);
  assert.equal(family.label, debtor.label);
  assert.equal(family.divestDay, 14);
  assert.equal(family.exitDue(13), false);
  assert.equal(family.exitDue(14), true);
  assert.equal(family.face, 1_200_000_000_000n);
  assert.equal(family.mortgage0, 600_000_000_000n);
  assert.equal(retirees.divestDay, null);
  assert.equal(retirees.incomeAnnual, 4_000_000_000n);
  const single = profile(family.seed, family.member, { ...settings, ...openingMembers[0].settings });
  for (const key of ["home_k", "cash_k", "invest_cash_k", "invest_income_k", "buffer_k", "switch_k", "premium_fixed_usd"]) {
    assert.equal(family.p[key], single[key] * 3, key);
  }
  for (const key of ["premium_bp", "age", "apr", "phase", "pay_day", "ltv"]) assert.equal(family.p[key], single[key], key);
  for (const a of pop.members) a.started = true;
  assert.deepEqual(pop.summary.stages, { young: 2, middle: 2, retired: 2 });

  family.ledger.push({ drawn: 0n });
  const sim = Object.assign(Object.create(SavingsWorld.prototype), { pop, borrower: "custom", day: 6 });
  const { roster, selected } = sim.householdView(family.member);
  const details = { label: "Family mortgages × 3", represented: 3, sale_day: 14, age: 47,
    mortgage_payments: 300, payment: String(family.payment) };
  assert.deepEqual(roster, [{ member: family.member, role: "debtor", exited: false, ...details }]);
  assert.deepEqual(Object.fromEntries(Object.keys(details).map((key) => [key, selected[key]])), details);
});

test("investor aggregates track marked BUCK, basket holders and recorded BVIB decisions", () => {
  const decision = (action, day) => ({ day, context: { action, bvib_wad: "1020000000000000000" } });
  const member = (id, role, mark, events, exited = false) => ({
    member: id, p: { role }, ledger: [{ day: 5, ...mark }], exited, refinanceMachine: { events },
  });
  const members = [
    member("waiting", "investor", { held: 30n, basketAtRisk: 2n }, [decision("wait", 4), { day: 5 }]),
    member("investing", "investor", { held: 5n }, [decision("wait", 4), decision("invest", 5)]),
    member("closed", "investor", {}, [decision("wait", 4)], true),
    member("unassessed", "investor", { receipts: 1 }, []),
    member("debtor", "debtor", { held: 100n, basketAtRisk: 50n }, [decision("wait", 4)]),
  ];
  const sim = Object.assign(Object.create(SavingsWorld.prototype), { pop: { members } });
  const { households } = sim.households();
  assert.equal(households.investor_wallet_buck, "35");
  assert.equal(households.investor_basket_count, 1);
  assert.equal(households.investor_wait_count, 1);
});

test("local savings frames read an installed sleeve's valuation", async () => {
  const sleeve = {};
  const observed = [];
  const sim = Object.assign(Object.create(SavingsWorld.prototype), {
    world: { tokens: [], machine: { parity: {}, accumulationSleeve: sleeve }, poolUB: {},
      K: async () => 0n, bvib: async () => 0n, spotUB: async () => 0n },
    session: { async call(contract, name) {
      if (contract === sleeve) observed.push(name);
      return 0n;
    } },
    pop: { members: [] }, liveChanges: [], shock: {}, keeper: { responseCounters: {}, arb: { triangles: 0 } },
    savings: async () => null,
  });
  assert.equal((await sim.frame(0)).sleeve_value, "0");
  delete sim.world.machine.accumulationSleeve;
  assert.equal((await sim.frame(1)).sleeve_value, undefined);
  assert.deepEqual(observed, ["value"]);
});

test("secured business cohort and independent end to detailed arrivals", async () => {
  const { communitySettings } = await import("../sandbox/src/savings/community.js");
  const { arrivalState, arrivalsStep } = await import("../src/agents/household-policy.js");
  const sets = communitySettings({ "scenario.community": "mature", "scenario.business_borrowers": 9 });
  const rows = sets["agents.HouseholdPopulationAgent.opening_members"];
  const p = population({ opening_members: rows, arrival_days: 1 });
  assert.equal(p.opening_members.at(-1).represented, 9);
  assert.equal(p.opening_members.at(-1).settings.mortgage_payments, 180);
  const s = arrivalState(41404, "test");
  arrivalsStep(s, 41404, "test", 0, 5, 1, .5, p);
  const past = { ...s.intensity };
  assert.ok(past.debtor > 0);
  assert.deepEqual(arrivalsStep(s, 41404, "test", 1, 5, .8, .9, p), []);
  assert.deepEqual(s.intensity, past);
});

test("only complete actual statements contribute mortgage and market totals", () => {
  const members = ["123", "456"].map((value) => ({ p: { role: "debtor" },
    ledger: [{ statement: { buck: { opening_mortgage: value, refinance: "12" }, mortgage: { refinance: "0" } } }] }));
  const sim = Object.assign(Object.create(SavingsWorld.prototype), { pop: { members } });
  const { households } = sim.households();
  assert.equal(households.opening_mortgage, "579");
  assert.equal(households.refinance, "24");
  assert.ok(!("market_sales" in households));
  members[0].ledger[0].statement = null;
  assert.ok(!("refinance" in sim.households().households));
});
