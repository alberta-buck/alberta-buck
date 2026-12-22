"""Pure bid policy for the pooled legacy property owner in Savings.

The established operating opening and the credit-facility execution are
currently available in the JS world. This policy consumes the same integer
observations as its JS counterpart in agents/operating-owner.js.
"""

_MIN_DISCOUNT_BP = 200
_DEPTH_BP = 50
_CASH_DAYS = 30
_BP = 10_000
_RAW = 1_000_000
_SHARES = (100, 75, 50, 25, 10)


def operating_owner_bids(
    *, initial_reserve_usdc: int, spent_usdc: int, cash_usdc: int,
    principal_buck: int, depth_net_buck: int, working_buck: int,
    fair_num: int, fair_den: int, marginal_num: int, marginal_den: int,
) -> list[dict[str, int]]:
    """Return descending bids whose executable net cost must clear the hurdle."""
    budget = min(max(0, initial_reserve_usdc - spent_usdc), cash_usdc,
                 initial_reserve_usdc // _CASH_DAYS)
    if not budget or not principal_buck or min(fair_num, fair_den, marginal_num, marginal_den) <= 0:
        return []
    num, den = fair_num * (_BP - _MIN_DISCOUNT_BP), fair_den * _BP
    if marginal_num * den >= marginal_den * num:
        return []
    size = min(max(0, principal_buck + 1 - working_buck),
               depth_net_buck * _DEPTH_BP // _BP, budget * den // num)
    bids = []
    for amount in dict.fromkeys(size * share // 100 for share in _SHARES):
        if amount < _RAW:
            continue
        max_usdc = min(budget, amount * num // den)
        principal = min(principal_buck, amount + working_buck - 1)
        if max_usdc > 0 and principal > 0:
            bids.append({"purchase_buck": amount, "max_usdc": max_usdc, "principal_buck": principal})
    return bids
