import assert from "node:assert/strict";
import { test } from "node:test";
import { OperatingEconomy, operatingSettings } from "../src/agents/operating-economy.js";
import { CommunityLiquidity } from "../src/agents/community-liquidity.js";
import { OwnerCohorts, ownerCohortSettings, thresholds } from "../src/agents/owner-cohorts.js";
import { ADOPTION_RAMP_DAYS, LIVE_SETTINGS, applyLiveSettings, readLiveSettings } from "../src/scenarios/live-settings.js";

function world({ day = 100, owners = true } = {}) {
  const sets = { "scenario.citizens_per_household": 10, "scenario.citizen_arrival_rate": 3650,
    "scenario.operating_income_usd": 37500, "scenario.operating_usdc_flows": true,
    "scenario.operating_wealth_usd": 5000, "scenario.operating_portfolio_pct": 5 };
  const operatingEconomy = new OperatingEconomy(operatingSettings(sets, {}), 10);
  operatingEconomy.fund = async () => {};
  return { day, operatingSettings: { startDay: 0 }, operatingEconomy, liquidity: new CommunityLiquidity(0),
    owners: owners ? new OwnerCohorts(ownerCohortSettings({ "scenario.owner_cohorts": 4 })) : null };
}

test("every live setting reads back what was applied", () => {
  const w = world(), before = readLiveSettings(w);
  assert.equal(Object.keys(before).length, LIVE_SETTINGS.length);
  const wanted = Object.fromEntries(LIVE_SETTINGS.map(({ key, min, max, step }) =>
    [key, before[key] + step <= max ? before[key] + step : min]));
  const changes = applyLiveSettings(w, wanted);
  assert.equal(changes.length, LIVE_SETTINGS.length);
  assert.deepEqual(readLiveSettings(w), wanted);
  assert.deepEqual(applyLiveSettings(w, wanted), []);
});

test("an invalid change leaves every setting alone", () => {
  const w = world(), before = readLiveSettings(w);
  const good = { "scenario.operating_portfolio_pct": 20 };
  assert.throws(() => applyLiveSettings(w, { ...good, "scenario.owner_service_pct": 500 }), /from 6 to 30/);
  assert.throws(() => applyLiveSettings(w, { ...good, "deploy.k0": 1 }), /needs a new world/);
  assert.throws(() => applyLiveSettings(w, { "scenario.operating_portfolio_pct": 2.5 }), /from 0 to 50/);
  assert.deepEqual(readLiveSettings(w), before);
  assert.throws(() => applyLiveSettings(world({ owners: false }), { "scenario.owner_turnover_pct": 9 }), /does not apply/);
});

test("a new arrival rate keeps citizens already here", async () => {
  const w = world(), e = w.operatingEconomy;
  await e.admit(null, 100);
  const arrived = e.arrived;
  assert.ok(arrived >= 999 && arrived <= 1000);
  applyLiveSettings(w, { "scenario.citizen_arrival_rate": 0 });
  await e.admit(null, 200);
  assert.equal(e.arrived, arrived);
  w.day = 200;
  applyLiveSettings(w, { "scenario.citizen_arrival_rate": 7300 });
  await e.admit(null, 210);
  assert.ok(e.arrived - arrived >= 199 && e.arrived - arrived <= 201);
});

test("adoption moves gradually from its current level", async () => {
  const w = world(), e = w.operatingEconomy;
  assert.equal(e.adoptionBp, 1000);
  applyLiveSettings(w, { "scenario.operating_adoption_end_pct": 20 });
  const { adoptionBp } = await import("../src/agents/operating-economy.js");
  assert.equal(adoptionBp(e.incomePolicy, 100), 1000);
  assert.equal(adoptionBp(e.incomePolicy, 100 + ADOPTION_RAMP_DAYS / 2), 1500);
  assert.equal(adoptionBp(e.incomePolicy, 100 + ADOPTION_RAMP_DAYS), 2000);
});

test("owners' price limits follow the discount they accept", () => {
  const w = world();
  applyLiveSettings(w, { "scenario.owner_accept_discount_bp": 300 });
  assert.deepEqual(w.owners.cohorts.map((c) => c.threshold), thresholds(4, 300));
});
