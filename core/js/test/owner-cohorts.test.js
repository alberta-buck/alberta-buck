import assert from "node:assert/strict";
import { test } from "node:test";
import { coverageFor, issueRoom, issueSpeed, ownerCohortSettings, retireSpeed, thresholds } from "../src/agents/owner-cohorts.js";
import { arrivals, issuingGain, shareRedeeming, tradeWealthy } from "../src/agents/wealthy-owners.js";
import { uniform } from "../src/agents/household-policy.js";
import { OperatingUsdcFlows } from "../src/agents/operating-usdc.js";
import { nextAnchor } from "../src/agents/k-anchor.js";
import { sleeveCredit } from "../src/agents/sleeve-parity.js";
import { retirePrincipal } from "../src/agents/retire-principal.js";
import { bootstrapExitSettings } from "../src/scenarios/bootstrap-exit.js";

const WAD = 10n ** 18n;

test("owner and exit settings are off by default and reject invalid terms", () => {
  assert.equal(ownerCohortSettings({}), null);
  assert.equal(bootstrapExitSettings({}), null);
  assert.equal(ownerCohortSettings({ "scenario.owner_cohorts": 4 }).loans_usd, 40_000_000);
  assert.throws(() => ownerCohortSettings({ "scenario.owner_cohorts": 9 }), /owner_cohorts/);
  assert.throws(() => ownerCohortSettings({ "scenario.owner_cohorts": 1, "scenario.owner_service_pct": 5 }), /cover the loan interest/);
  assert.throws(() => bootstrapExitSettings({ "scenario.bootstrap_exit_days": 1.5 }), /bootstrap_exit_days/);
});

test("owners who need no loan come as K, the price or the yield makes it pay", () => {
  const at = (k, premium = 0, rate = .03) => issuingGain({ k, premium, rate });
  assert.ok(at(.4) < .007 && at(.5) < .0071 && at(.75) > .011 && at(.75) < .012 && at(.9) > .014);
  assert.ok(at(.6, .02) > at(.6) && at(.6, 0, .05) > at(.6));
  assert.ok(at(.6, -.02) < 0);                    // a cheap BUCK costs them the relief
  assert.equal(shareRedeeming({ premium: 0 }), 0);
  assert.equal(shareRedeeming({ premium: -.01 }), .5);
  assert.equal(shareRedeeming({ premium: -.03 }), 1);
  assert.equal(shareRedeeming({ premium: -.01, rate: .05 }), 0);
});

test("owners come to look at random, as often as expected", () => {
  const days = Array.from({ length: 5_000 }, (_, day) => arrivals(1.5, (i) => uniform(7, "test", `${day}/${i}`)));
  const mean = days.reduce((a, b) => a + b, 0) / days.length, spread = days.reduce((a, b) => a + (b - mean) ** 2, 0) / days.length;
  assert.ok(Math.abs(mean - 1.5) < .1 && Math.abs(spread - 1.5) < .15);
  assert.equal(arrivals(0, () => .5), 0);
});

function wealthyGroup() {
  const paid = [], cash = [], calls = [];
  const c = { principal: 0n, enrolled: 0n, face: 10n ** 18n, applied: [], applications: 0, abandoned: 0, swapped: 0n, due: 0n, leaving: 0n, cash: 0n, book: { invested_usdc: 0n, prepay_usdc: 0n } };
  const savings = { rate: .03, wanted: 0n };
  const owners = { seed: 7, day: -1, settings: { wealthy_pct: 50, wealthy_asks_bp: 70, wealthy_look_years: 3, turnover_pct: 6 }, cohorts: [c],
    operating: { businesses: [{}], citizen: { address: "0xc" }, openingYearlyWages: () => 10n ** 15n, market: savings,
      usdcFlows: { creditProceeds: (amount) => cash.push(amount), release: async (w, from, to, amount) => amount } },
    issue: async (w, who, market, wanted) => { calls.push("issue"); who.principal += wanted; who.cash += wanted; return true; },
    buy: async (w, who, market, cost) => { calls.push("buy"); who.cash -= cost; who.bought = cost; return true; },
    retire: async (w, who) => { calls.push("retire"); who.principal -= who.bought; } };
  const world = { netSettlementOps: { payExact: async (from, to, amount) => paid.push(amount) } };
  const market = (k, premium = 0n) => ({ k: BigInt(k * 100) * WAD / 100n, premium, q: { price_num: 1n, price_den: 1n, reserve_buck: 10n ** 14n } });
  const run = async (days, now) => { for (let i = 0; i < days; i++) { owners.day++; await tradeWealthy(owners, world, c, now); } };
  return { c, paid, cash, calls, savings, market, run };
}

test("they issue as they come to look, invest it, and sell investments to redeem", async () => {
  const { c, paid, cash, calls, savings, market, run } = wealthyGroup();
  await run(14, market(.8));
  assert.ok(c.applied.length && !c.principal);                             // nobody closes in the first two weeks
  await run(60, market(.8));
  assert.ok(c.principal > 0n && c.cash === 0n && !calls.includes("retire"));
  assert.ok(c.principal < 10n ** 15n * 37n / 10n / 2n * 8n / 10n / 15n);   // two months in, few have looked
  assert.deepEqual(paid, cash);
  assert.equal(paid.reduce((a, b) => a + b, 0n), c.principal);
  assert.equal(savings.wanted, 0n);
  const held = c.principal;
  await run(200, market(.4, -30_000n));
  assert.ok(c.principal < held && c.principal > held * 7n / 10n);           // nor do they all redeem at once
  assert.ok(savings.wanted > 0n);
  assert.ok(c.swapped > 0n);                      // some sold their homes while others were issuing
});

test("at closing they look again, and give up if it no longer pays", async () => {
  const { c, market, run } = wealthyGroup();
  await run(10, market(.8));
  const waiting = c.applied.length;
  await run(60, market(.8, -20_000n));
  assert.ok(waiting > 10 && c.abandoned === c.applications && c.applications >= waiting);
  assert.equal(c.principal, 0n);

  const steady = wealthyGroup();                  // closing costs alone put some of them off
  await steady.run(120, market(.8));
  assert.ok(steady.c.abandoned > 0 && steady.c.abandoned < steady.c.applications / 2);
});

test("cheap BUCK speeds retirement and dear BUCK stops it", () => {
  const speeds = [20_000n, 10_000n, 5_000n, 0n, -10_000n, -30_000n, -90_000n].map(retireSpeed);
  assert.deepEqual(speeds.slice(0, 2), [0n, 0n]);
  for (let i = 1; i < speeds.length; i++) assert.ok(speeds[i] >= speeds[i - 1]);
  assert.equal(speeds.at(-1), 333_333n);
});

test("issuance rises with the premium and starts at different prices", () => {
  const levels = thresholds(4);
  assert.deepEqual(levels, [-11_250n, -3_750n, 3_750n, 11_250n]);
  assert.deepEqual(thresholds(4, 300), levels.map((level) => level - 30_000n));
  const total = (premium) => levels.reduce((sum, level) => sum + issueSpeed(premium, level), 0n);
  assert.equal(total(-20_000n), 0n);
  assert.ok(total(0n) > 0n && total(0n) < total(10_000n) && total(10_000n) < total(30_000n));
});

test("K limits new draws and never calls existing principal", () => {
  const room = (k, principal) => issueRoom({ enrolled: 1_000_000n, k, principal });
  assert.equal(room(WAD / 2n, 0n), 475_000n);
  assert.equal(room(WAD / 10n, 400_000n), 0n);
  assert.ok(room(WAD * 6n / 10n, 400_000n) > room(WAD / 2n, 400_000n));
});

test("a repayment stays under the relief limit, cancels a revert and never repeats an unknown outcome", async () => {
  let outcome = { retired: 1n, status: "partial" }, cancelled = 0, asked;
  const world = { session: { client: { getBlock: async () => ({ timestamp: 1n }) } }, netCreditOps: {
    planReduction: async () => ({ principal: 1_000n, reason: "ready" }), cancelReduction: async () => { cancelled++; },
    retireHousehold: async (owner, ids, amount) => { asked = amount; return outcome; } } };
  const pay = (limit) => retirePrincipal(world, { address: "0x1" }, 1n, limit);
  await pay(5_000n);
  assert.equal(asked, 900n);
  await pay(1_000n);
  assert.equal(asked, 1_000n);
  outcome = { retired: 0n, status: "authorization-pending", pendingReverted: true, pendingPhase: "settlement" };
  assert.equal((await pay(5_000n)).status, "deferred");
  assert.equal(cancelled, 1);
  outcome = { ...outcome, pendingReverted: false };
  await assert.rejects(pay(5_000n), /reconciliation/);
  assert.equal(cancelled, 1);
});

test("released savings stay within wages kept and remain in the books", async () => {
  const balances = new Map([["0xf", 1_000n], ["0xc", 500n], ["0xb", 0n]]);
  const world = { usdc: {}, session: { call: async (_, name, [who]) => balances.get(who) },
    netSettlementOps: { payExact: async (from, to, amount) => {
      balances.set(from, balances.get(from) - amount);
      balances.set(to, balances.get(to) + amount);
    } } };
  const firm = { address: "0xf" }, citizen = { address: "0xc" }, owner = { address: "0xb" };
  const flows = new OperatingUsdcFlows();
  assert.equal(await flows.release(world, citizen, owner, 10n), 0n);
  await flows.act(world, [firm], citizen, [1n], 1_000n, 0);
  assert.equal(flows.reservedCash, 100n);
  assert.equal(await flows.release(world, citizen, owner, 60n), 60n);
  assert.equal(await flows.release(world, citizen, owner, 60n), 40n);      // opening cash is not savings
  assert.equal(await flows.release(world, citizen, owner, 60n), 0n);
  assert.equal(balances.get("0xb"), 100n);
  assert.equal(balances.get("0xc"), 500n);
  assert.equal(flows.frame().saved_usdc, "0");
  assert.equal(flows.frame().released_usdc, "100");
});

test("sleeve credit falls to zero over the first percent of discount", () => {
  const full = WAD / 2n;
  assert.equal(sleeveCredit(full, WAD * 98n / 100n), full);
  assert.equal(sleeveCredit(full, WAD), full);
  assert.equal(sleeveCredit(full, WAD * 1005n / 1000n), full / 2n);
  assert.equal(sleeveCredit(full, WAD * 102n / 100n), 0n);
});

test("the resting K moves a fixed share of the way toward the working K", () => {
  assert.equal(nextAnchor(WAD * 3n / 4n, WAD / 2n, 100), WAD * 3n / 4n - WAD / 400n);
  assert.equal(nextAnchor(WAD / 2n, WAD / 2n, 100), WAD / 2n);
});

test("new cover restores support for existing debt after K falls", () => {
  const full = { principal: 750_000n, activated: 1_000_000n };
  const limit = (k, coverage) => (full.activated + coverage) * k / WAD;
  const later = WAD * 55n / 100n;
  const coverage = coverageFor({ amount: 50_000n, ...full, k: later });
  // Supports the old debt, the draw and a 2.5% premium on the added cover.
  assert.ok(limit(later, coverage) >= full.principal + 50_000n + coverage * 25n / 1000n);
  assert.equal(coverageFor({ amount: 50_000n, ...full, k: WAD * 9n / 10n }), 0n);
  assert.equal(coverageFor({ amount: 1n, ...full, k: WAD / 50n }), null);
});
