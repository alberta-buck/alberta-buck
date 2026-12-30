// This same experiment overlay is resolved by alberta_buck.sim.experiment.load.
// Keep it out of the published JS core, which accepts fully resolved settings.
import business from "../../../../../alberta_buck/sim/experiments/secured-business.json" with { type: "json" };
import mature from "../../../../../alberta_buck/sim/experiments/mature-community.json" with { type: "json" };
import circulationDefaults from "../../../../../alberta_buck/sim/experiments/circulation-v1.json" with { type: "json" };

export { circulationDefaults };
export const maturePopulation = mature.agents.HouseholdPopulationAgent;
export const matureCapital = mature.scenario.operating_capital_usd;
export const establishedOperatingSettings = {
  ...Object.fromEntries(Object.entries(circulationDefaults).map(([key, value]) => [`scenario.${key}`, value])),
  "scenario.community": "mature",
  "scenario.citizens_per_household": 1000,
  "scenario.citizen_arrival_rate": 0,
  "scenario.operating_farm": true,
  "scenario.operating_usdc_flows": true,
  "scenario.operating_mature_opening": true,
  "scenario.operating_wealth_usd": 5000,
  "scenario.operating_convert_pct": 25,
  "scenario.operating_payroll_buffer_days": 1,
  "scenario.operating_portfolio_pct": 5,
  "scenario.operating_portfolio_days": 30,
  "scenario.operating_trade_diagnostics": true,
  "scenario.senior_liens": true,
  // K floats under its PID. The contract default pulls it back over a year.
  "machine.k_leak_days": 0,
  "agents.HouseholdPopulationAgent.debtor_rate": 0,
  "agents.HouseholdPopulationAgent.saver_rate": 0,
  "agents.HouseholdPopulationAgent.investor_rate": 0,
};

/** The default opening: a growing economy that active property owners, firms
 *  and savers take over from its opening funders within six months. BUCK's
 *  share of pay doubles in the first 60 days. Savers and borrowers meet at one
 *  yield, and people expect a BUCK to be worth one basket. This is the economy
 *  measured in alberta-buck-levers.org. */
export const growthSettings = {
  ...establishedOperatingSettings,
  "deploy.k0": 0.5,
  "scenario.ticks_per_day": 1,
  "scenario.operating_adoption_start_pct": 10,
  "scenario.operating_adoption_end_pct": 20,
  "scenario.operating_adoption_days": 60,
  "scenario.operating_portfolio_pct": 10,
  "scenario.operating_convert_pct": 50,
  "scenario.operating_firm_assets_pct": 100,
  "scenario.owner_newcomer_loan_pct": 50,
  "scenario.liquidity_wage_days": 30,
  "scenario.basket_opening_buck": 5_000_000,
  "scenario.citizen_arrival_rate": 8000,
  "scenario.operating_mid_days": 53,
  "scenario.operating_basket_saving_pct": 50,
  "scenario.operating_share_saving_pct": 100,
  "scenario.operating_asset_books": 1,
  "scenario.operating_technology_pct": 1,
  "scenario.operating_wages_follow_basket": 1,
  "scenario.operating_wage_share_pct": 70,
  "scenario.operating_firm_spread_pct": 25,
  "scenario.operating_firm_repay_wear_pct": 100,
  "scenario.operating_sellers_spend_pct": 100,
  "scenario.operating_outside_trade": 1,
  "scenario.operating_cushion_from_savings": 1,
  "scenario.operating_usual_pay_days": 365,
  "scenario.operating_yield_homes_pct": 3,
  "scenario.operating_expecting": 9,
  "scenario.operating_wages_first": true,
  "scenario.operating_save_buck_proceeds": true,
  "scenario.operating_firm_cash_days": 7,
  "scenario.owner_cohorts": 4,
  "scenario.owner_loans_usd": 40_000_000,
  "scenario.owner_accept_discount_bp": 300,
  "scenario.owner_interest_local_pct": 100,
  "scenario.owner_local_lending": 1,
  "scenario.owner_lender_returns": 1,
  "scenario.owner_wealthy_pct": 50,
  "scenario.bootstrap_exit_days": 180,
  "scenario.bootstrap_exit_start": 5,
  "scenario.bootstrap_floor_pct": 10,
  "scenario.bootstrap_deposit_surplus": 1,
};

/** Saved with the settings of each world, so that settings older than today's
 *  default economy are offered and not simply reused. */
export const defaultsStamp = JSON.stringify(growthSettings);

/** Settings the page carries into a new world without a field of their own,
 *  and what each needs switched on. */
export const carriedSettings = {
  "scenario.operating_wages_first": "flows",
  "scenario.operating_save_buck_proceeds": "flows",
  "scenario.operating_firm_cash_days": "flows",
  "scenario.operating_firm_assets_pct": "flows",
  "scenario.operating_firm_credit_days": "flows",
  "scenario.operating_firm_repay_pct": "flows",
  "scenario.operating_firm_repay_wear_pct": "flows",
  "scenario.operating_share_saving_pct": "flows",
  "scenario.operating_share_yield_pct": "flows",
  "scenario.operating_asset_books": "flows",
  "scenario.operating_asset_insured_pct": "flows",
  "scenario.operating_firm_renewal_pct": "flows",
  "scenario.operating_technology_pct": "flows",
  "scenario.operating_wages_follow_basket": "flows",
  "scenario.operating_wage_share_pct": "flows",
  "scenario.operating_firm_spread_pct": "flows",
  "scenario.operating_customer_switch_pct": "flows",
  "scenario.operating_outside_trade": "flows",
  "scenario.operating_cushion_from_savings": "flows",
  "scenario.operating_usual_pay_days": "flows",
  "scenario.operating_yield_homes_pct": "flows",
  "scenario.operating_trust_pct": "flows",
  "scenario.operating_expecting": "flows",
  "scenario.operating_project_pct": "flows",
  "scenario.operating_project_timing_pct": "flows",
  "scenario.operating_project_weeks": "flows",
  "scenario.operating_sellers_spend_pct": "flows",
  "scenario.owner_home_renewal_pct": "owners",
  "scenario.liquidity_wage_days": "exit",
  "scenario.owner_newcomer_loan_pct": "owners",
  "scenario.owner_accept_discount_bp": "owners",
  "scenario.owner_apr_bp": "owners",
  "scenario.owner_prepay_x": "owners",
  "scenario.owner_interest_local_pct": "owners",
  "scenario.owner_local_lending": "owners",
  "scenario.owner_lender_returns": "owners",
  "scenario.owner_wealthy_pct": "owners",
  "scenario.owner_wealthy_asks_bp": "owners",
  "scenario.owner_wealthy_look_years": "owners",
  "scenario.bootstrap_deposit_surplus": "lentExit",
};

export function communitySettings(sets) {
  if (!sets["scenario.community"]) return sets;
  if (sets["scenario.community"] !== "mature") throw new Error("Unknown community preset");
  const resolved = {};
  for (const [key, value] of Object.entries(mature.scenario)) resolved[`scenario.${key}`] = value;
  for (const [key, value] of Object.entries(maturePopulation)) resolved[`agents.HouseholdPopulationAgent.${key}`] = value;
  const result = { ...resolved, ...sets };
  const key = "agents.HouseholdPopulationAgent.opening_members";
  const count = Number(result["scenario.business_borrowers"] ?? 0);
  if (!Number.isSafeInteger(count) || count < 0 || count > 10000) throw new Error("Invalid business borrower count");
  if (count) result[key] = [...result[key], { ...business, represented: count }];
  delete result["scenario.business_borrowers"];
  return result;
}
