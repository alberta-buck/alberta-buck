// Independent external reserve and total reference value of the five opening deposits.
export const DEFAULT_DEPOSITOR_USDC = 1_000_000;
export const DEFAULT_BASKET_OPENING_BUCK = 50_000_000;

// Opening profiles for the local Savings world. Currency amounts are in
// thousands of USD, as in the shared household policy.
export const SAVINGS_POPULATION = {
  initial_debtors: 2, initial_savers: 2, initial_investors: 6,
  debtor_rate: 2.0, saver_rate: 2.0, investor_rate: 6.0,
  growth: "steady", gain: 200.0, gain_cap: 8.0, k_ref: 0.75, signal_halflife_days: 30.0,
};

export const SAVINGS_BORROWERS = {
  farm: { label: "Farm land mortgage", settings: {
    home_k: 4000, ltv: 0.75, income_frac: 0.125, living_frac: 0.35,
    cash_k: 100, apr: 0.055,
  } },
  home: { label: "Home mortgage", settings: {
    home_k: 800, ltv: 0.75, income_frac: 0.2, living_frac: 0.55,
    cash_k: 40, apr: 0.05,
  } },
  custom: { label: "Custom household" },
};

export const CUSTOM_BORROWER_FIELDS = {
  property: { label: "Property value (USD)", min: 1, max: 1e9, value: 800_000 },
  mortgage: { label: "Opening mortgage (USD)", min: 0, max: 1e9, value: 600_000 },
  apr: { label: "Mortgage APR (%)", min: 0, max: 100, value: 5 },
  income: { label: "Annual income (USD)", min: 0, max: 1e9, value: 160_000 },
  cash: { label: "Opening household cash (USD)", min: 0, max: 1e9, value: 40_000 },
  living: { label: "Living expenses (% of income)", min: 0, max: 100, value: 55 },
  insurance: { label: "Annual insurance (% of property)", min: 0, max: 100, value: .7 },
};

export function borrowerSettings(preset, custom = {}) {
  if (preset !== "custom") return SAVINGS_BORROWERS[preset].settings;
  if (!custom || typeof custom !== "object" || Array.isArray(custom)) throw new Error("Invalid custom household");
  const values = {};
  for (const [key, field] of Object.entries(CUSTOM_BORROWER_FIELDS)) {
    const value = Object.hasOwn(custom, key) ? custom[key] : field.value;
    if (!Number.isFinite(value) || value < field.min || value > field.max) {
      throw new Error(`${field.label} must be between ${field.min} and ${field.max}`);
    }
    values[key] = value;
  }
  return {
    home_k: values.property / 1000, ltv: values.mortgage / values.property, apr: values.apr / 100,
    income_frac: values.income / values.property, cash_k: values.cash / 1000, living_frac: values.living / 100,
    premium_bp: Math.round(values.insurance * 100), premium_fixed_usd: 0,
  };
}
