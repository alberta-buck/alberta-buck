const USDC = 1_000_000n;
const BP = 10_000n;
const nonnegative = (amount) => amount > 0n ? amount : 0n;

/** Estimate a project using only the supplied approved property value and financing terms. */
export function ownerLabour({
  cash_usdc, reserve_usdc, materials_usdc, forgone_wages_usdc, added_value_usdc,
  eligible_before_usdc, principal_buck, usd_per_buck, k_bp, premium_bp, accepted_bp = 10000,
}) {
  const amounts = [cash_usdc, reserve_usdc, materials_usdc, forgone_wages_usdc,
    added_value_usdc, eligible_before_usdc, principal_buck, usd_per_buck];
  if (amounts.some((amount) => typeof amount !== "bigint" || amount < 0n) || usd_per_buck === 0n ||
      [k_bp, premium_bp, accepted_bp].some((rate) => !Number.isInteger(rate) || rate < 0 || rate > Number(BP))) {
    throw new RangeError("Invalid owner labour estimate inputs");
  }
  const remaining_cash_usdc = cash_usdc - materials_usdc;
  const affordable = remaining_cash_usdc >= reserve_usdc;
  const denominator = BP * usd_per_buck;
  const availableCredit = (eligible) => nonnegative(eligible * BigInt(k_bp) * USDC / denominator - principal_buck);
  const accepted = added_value_usdc * BigInt(accepted_bp) / BP;
  const added_credit_buck = availableCredit(eligible_before_usdc + accepted) - availableCredit(eligible_before_usdc);
  const premium_buck = (accepted * BigInt(premium_bp) * USDC + denominator - 1n) / denominator;
  return {
    affordable,
    remaining_cash_usdc,
    net_worth_delta_usdc: added_value_usdc - materials_usdc - forgone_wages_usdc,
    added_credit_buck,
    premium_buck,
    spendable_buck: affordable ? nonnegative(added_credit_buck - premium_buck) : 0n,
  };
}
