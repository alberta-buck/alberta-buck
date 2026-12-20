// This same experiment overlay is resolved by alberta_buck.sim.experiment.load.
// Keep it out of the published JS core, which accepts fully resolved settings.
import business from "../../../../../alberta_buck/sim/experiments/secured-business.json" with { type: "json" };
import mature from "../../../../../alberta_buck/sim/experiments/mature-community.json" with { type: "json" };
import circulationDefaults from "../../../../../alberta_buck/sim/experiments/circulation-v1.json" with { type: "json" };

export { circulationDefaults };
export const maturePopulation = mature.agents.HouseholdPopulationAgent;
export const matureCapital = mature.scenario.operating_capital_usd;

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
