"""Estimate how an owner's unpaid labour affects savings, net worth and credit."""

USDC = 1_000_000
BP = 10_000


def owner_labour(*, cash_usdc, reserve_usdc, materials_usdc, forgone_wages_usdc, added_value_usdc,
                 eligible_before_usdc, principal_buck, usd_per_buck, k_bp, premium_bp, accepted_bp=BP):
    """Use the supplied approved value and financing terms without changing any balances."""
    amounts = (cash_usdc, reserve_usdc, materials_usdc, forgone_wages_usdc,
               added_value_usdc, eligible_before_usdc, principal_buck, usd_per_buck)
    if (any(type(amount) is not int or amount < 0 for amount in amounts) or usd_per_buck == 0
            or any(type(rate) is not int or not 0 <= rate <= BP for rate in (k_bp, premium_bp, accepted_bp))):
        raise ValueError("Invalid owner labour estimate inputs")
    remaining_cash_usdc = cash_usdc - materials_usdc
    affordable = remaining_cash_usdc >= reserve_usdc
    denominator = BP * usd_per_buck

    def available_credit(eligible):
        return max(0, eligible * k_bp * USDC // denominator - principal_buck)

    accepted = added_value_usdc * accepted_bp // BP
    added_credit_buck = available_credit(eligible_before_usdc + accepted) - available_credit(eligible_before_usdc)
    premium_buck = (accepted * premium_bp * USDC + denominator - 1) // denominator
    return dict(affordable=affordable, remaining_cash_usdc=remaining_cash_usdc,
                net_worth_delta_usdc=added_value_usdc - materials_usdc - forgone_wages_usdc,
                added_credit_buck=added_credit_buck, premium_buck=premium_buck,
                spendable_buck=max(0, added_credit_buck - premium_buck) if affordable else 0)
