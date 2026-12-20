// Compare funded adoption paths in the mature local Savings world, one process per arm.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { communitySettings } from "../sandbox/src/savings/community.js";
import { loadAnyArtifact, nodeWebevmSession, repoRoot } from "../src/nodefs.js";
import { SavingsWorld, SAVINGS_NODE_OPTIONS } from "../src/scenarios/savings-world.js";

const arms = {
  "fixed-2": { start: 2, end: 2, adoptionDays: 0 },
  "fixed-10": { start: 10, end: 10, adoptionDays: 0 },
  slow: { start: 2, end: 10, adoptionDays: 730 },
  rapid: { start: 2, end: 10, adoptionDays: 90 },
};
const usage = "node core/js/bin/savings-circulation.mjs --arm fixed-2|fixed-10|slow|rapid --days <closes>";
const { values: args } = parseArgs({
  options: { arm: { type: "string" }, days: { type: "string" }, help: { type: "boolean", short: "h" } },
});
if (args.help) {
  console.log(usage);
  console.log("--days is the number of closes, starting with day 0. Default is 31.");
} else {
  await run();
}

async function run() {
  if (!Object.hasOwn(arms, args.arm)) throw new Error(usage);
  const { start, end, adoptionDays } = arms[args.arm];
  const days = Number(args.days ?? "31");
  if (!/^[1-9]\d*$/.test(args.days ?? "31") || !Number.isSafeInteger(days)) {
    throw new Error("--days must be a positive integer");
  }

  const root = repoRoot();
  const pricePath = "core/js/artifacts/savings-prices.json";
  const priceData = readFileSync(join(root, pricePath));
  const prices = JSON.parse(priceData);
  if (!prices.series.history.length || prices.series.history.some((tape) => tape.length < days)) {
    throw new Error("--days exceeds the packaged historical price horizon");
  }

  const sets = communitySettings({
    "scenario.community": "mature",
    "scenario.seed": 41404,
    "scenario.prices": "history",
    "scenario.price_noise_pct": 0,
    "scenario.ticks_per_day": 1,
    "scenario.borrower": "custom",
    "scenario.citizens_per_household": 10,
    "scenario.citizen_arrival_rate": 0,
    "scenario.operating_farm": true,
    "scenario.operating_capital_usd": 1_000_000,
    "scenario.operating_reserve_currency": "BUCK",
    "scenario.operating_income_usd": 37_500,
    "scenario.operating_adoption_start_pct": start,
    "scenario.operating_adoption_end_pct": end,
    "scenario.operating_adoption_days": adoptionDays,
    "scenario.operating_short_days": 14,
    "scenario.operating_mid_days": 7,
    "scenario.operating_business_days": 27,
    "agents.HouseholdPopulationAgent.debtor_rate": 0,
    "agents.HouseholdPopulationAgent.saver_rate": 0,
    "agents.HouseholdPopulationAgent.investor_rate": 0,
    "agents.HouseholdPopulationAgent.surplus_policy": "adaptive",
    "deploy.k0": 0.5,
    "machine.accumulation_enabled": true,
    "machine.protected_core": false,
    "machine.sleeve_warmup_days": 60,
  });
  const { default: identity } = await import("../src/identity.js");
  const session = await nodeWebevmSession({ nodeOptions: SAVINGS_NODE_OPTIONS });
  const world = new SavingsWorld({
    session, identity, prices, sets, artifacts: loadAnyArtifact,
    urArtifact: JSON.parse(readFileSync(join(root, "alberta_buck/sim/artifacts/UniversalRouter.json"), "utf8")),
  });
  await world.boot();
  const { kctrl } = world.world;
  const [info, k0, kMin, kMax] = await Promise.all([
    world.info(),
    session.call(kctrl, "buckK0"),
    session.call(kctrl, "buckKMin"),
    session.call(kctrl, "buckKMax"),
  ]);
  assert.equal(k0, 500_000_000_000_000_000n);
  assert.equal(info.genesis_timestamp, String(SAVINGS_NODE_OPTIONS.genesisTimestamp));
  assert.equal(info.accumulation, true, "expected deployed accumulation sleeve");
  assert.equal(info.protected_core, false, "expected unprotected basket");
  const controls = {
    settings: sets, featured_borrower: world.openingDebtor, genesis_timestamp: info.genesis_timestamp,
    start_date: info.start_date, price_artifact: pricePath,
    price_sha256: createHash("sha256").update(priceData).digest("hex"),
    closes: days, k0: Number(k0) / 1e18, k_min: Number(kMin) / 1e18, k_max: Number(kMax) / 1e18,
  };

  for (let day = 0; day < days; day++) {
    const frame = await world.step();
    const { operating_economy: op, households, sv, market_diagnostics: market } = frame;
    assert.equal(frame.day, day);
    const scaled = (value, field, scale = 1e6) => {
      if (value == null || !/^-?\d+$/.test(String(value)) || !Number.isFinite(Number(value))) {
        throw new Error(`day ${day}: missing or invalid ${field}`);
      }
      return Number(value) / scale;
    };
    const expectedAdoption = adoptionDays > day
      ? start * 100 + Math.floor((end - start) * 100 * day / adoptionDays)
      : end * 100;
    assert.equal(op?.adoption_bp, expectedAdoption, `day ${day}: unexpected adoption`);
    assert.equal(op.citizens, 160, `day ${day}: unexpected operating population`);
    assert.equal(op.arrived_citizens, 0);
    assert.equal(households?.scheduled, 10, `day ${day}: unexpected household roster`);
    assert.equal(op.reserve_currency, "BUCK");
    assert.ok(!session.mismatches.length, `day ${day}: WebEVM transaction expectations failed`);

    const k = scaled(frame.buckK, "K", 1e18);
    const opMoney = [
      "annual_payroll_buck", "liquid_operating_buck", "liquid_target_buck",
      "citizen_buck", "business_buck", "citizen_mid_target_buck", "citizen_mid_shortfall_buck",
      "banked_usdc", "bought_usdc", "sold_usdc", "payroll_buck", "payroll_accrual_buck",
      "payroll_arrears_buck", "spending_buck", "spending_gap_buck", "supplier_buck", "basket_buck",
    ];
    const row = {
      arm: args.arm, day, ...(day === 0 && { controls }),
      k, k_at_floor: BigInt(frame.buckK) === kMin, k_at_ceiling: BigInt(frame.buckK) === kMax,
      price: scaled(frame.buck_usd, "USD/BUCK"),
      bvib: scaled(frame.basketVal, "BVIB", 1e18),
      supply: scaled(frame.supply, "supply"),
      share_price_buck: scaled(sv?.sp, "basket share price", 1e18),
      basket_lien_buck: scaled(sv?.L, "basket lien"),
      net_issued_buck: scaled(frame.eq_net_issued, "LOW net issuance"),
      book_net_issued_buck: scaled(frame.book_net_issued, "TWAP net issuance"),
      book_ceiling_buck: scaled(frame.book_ceiling, "TWAP issuance ceiling"),
      sleeve_value_buck: scaled(frame.sleeve_value, "sleeve value"),
      pool_usdc: scaled(market?.pool_usdc, "USDC pool balance"),
      pool_buck: scaled(market?.pool_buck, "BUCK pool balance"),
      adoption_bp: op.adoption_bp, citizens: op.citizens, businesses: op.businesses,
      ...Object.fromEntries(opMoney.map((field) => [field, scaled(op[field], field)])),
      investor_wallet_buck: scaled(households.investor_wallet_buck, "investor wallet BUCK"),
      investor_wait_count: households.investor_wait_count,
      investor_basket_count: households.investor_basket_count,
      household_principal_buck: scaled(households.drawn, "household principal"),
      household_errors: households.errors, household_exits: households.exited,
    };
    if (day === 0) {
      for (const field of ["pool_usdc", "pool_buck", "supply", "price", "bvib", "annual_payroll_buck",
        "liquid_target_buck", "liquid_operating_buck", "bought_usdc", "payroll_accrual_buck"]) {
        assert.ok(row[field] > 0, `day 0: no funded exposure for ${field}`);
      }
    }
    console.log(JSON.stringify(row));
  }
}
