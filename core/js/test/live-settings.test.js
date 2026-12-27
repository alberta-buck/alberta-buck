import assert from "node:assert/strict";
import { test } from "node:test";
import { OperatingEconomy, operatingSettings } from "../src/agents/operating-economy.js";
import { CommunityLiquidity } from "../src/agents/community-liquidity.js";
import { OwnerCohorts, ownerCohortSettings, thresholds } from "../src/agents/owner-cohorts.js";
import { ADOPTION_RAMP_DAYS, LIVE_SETTINGS, applyLiveSettings, readLiveSettings } from "../src/scenarios/live-settings.js";

function world({ day = 100, owners = true, books = true } = {}) {
  const sets = { "scenario.citizens_per_household": 10, "scenario.citizen_arrival_rate": 3650,
    "scenario.operating_income_usd": 37500, "scenario.operating_usdc_flows": true,
    "scenario.operating_wealth_usd": 5000, "scenario.operating_portfolio_pct": 5,
    "scenario.operating_asset_books": books ? 1 : 0, ...(books && { "scenario.operating_wage_share_pct": 70, "scenario.operating_firm_spread_pct": 25,
      "scenario.operating_yield_homes_pct": 3 }) };
  const operatingEconomy = new OperatingEconomy(operatingSettings(sets, {}), 10);
  operatingEconomy.fund = async () => {};
  return { day, operatingSettings: { startDay: 0 }, operatingEconomy, liquidity: new CommunityLiquidity(0),
    owners: owners ? new OwnerCohorts(ownerCohortSettings({ "scenario.owner_cohorts": 4, "scenario.owner_wealthy_pct": 50 })) : null };
}

test("every live setting reads back what was applied", () => {
  // Firms insure a share of their wages, or of an asset book. Never both.
  const seen = new Set();
  for (const books of [true, false]) {
    const w = world({ books }), before = readLiveSettings(w);
    const settings = LIVE_SETTINGS.filter(({ key }) => key in before);
    settings.forEach(({ key }) => seen.add(key));
    assert.equal("scenario.operating_firm_assets_pct" in before, !books);
    assert.equal("scenario.operating_asset_insured_pct" in before, books);
    const wanted = Object.fromEntries(settings.map(({ key, min, max, step }) =>
      [key, before[key] + step <= max ? before[key] + step : min]));
    const changes = applyLiveSettings(w, wanted);
    assert.equal(changes.length, settings.length);
    assert.deepEqual(readLiveSettings(w), wanted);
    assert.deepEqual(applyLiveSettings(w, wanted), []);
  }
  assert.equal(seen.size, LIVE_SETTINGS.length);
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

test("people stop waiting for one basket when that trust is turned off", () => {
  const w = world(), e = w.operatingEconomy;
  applyLiveSettings(w, { "scenario.operating_expecting": 9 });
  Object.assign(e, { held: 500_000n, firmsIssue: .2, seenBvib: .92 });
  applyLiveSettings(w, { "scenario.operating_expecting": 0 });
  assert.equal(e.held, 1_000_000n);
  assert.equal(e.firmsIssue, 1);
  assert.equal(e.seenBvib, undefined);
});
