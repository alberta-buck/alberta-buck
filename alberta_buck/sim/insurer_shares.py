"""What a share of a BUCK insurer could pay.

An insurer takes ten years of premium up front and must earn POOL_NEED a year on
it to meet claims. It buys bonds, insures them, issues BUCKs against them and
buys more. K limits how far that goes, so K sets what the pool can earn.
"""
from __future__ import annotations

from alberta_buck.sim.growth_economy import RELIEF, UTILIZATION

POOL_NEED                       = .10           # ten years' premium up front, BuckNet's POOL_ROI_INV = 10
PREMIUM                         = .0025         # yearly insurance on the bonds themselves, as in the sandbox


def leverage(k):
    """Bonds held for each BUCK of premium when the insurer issues to its limit and buys more."""
    return 1 / (1 - UTILIZATION * k)


def pool_yield(k, bond, relief=RELIEF, premium=PREMIUM):
    """Yearly return on the premium pool. Issued BUCKs pay no interest and earn Jubilee relief."""
    held                        = leverage(k)
    return held * (bond - premium) + (held - 1) * relief


def k_needed(bond, relief=RELIEF, premium=PREMIUM, need=POOL_NEED):
    """The K at which the pool earns what its policies need. None if no K below 1 does."""
    held                        = (need + relief) / (bond - premium + relief)
    k                           = (1 - 1 / held) / UTILIZATION
    return k if 0 <= k < 1 else None


def share_yield(k, bond, capital=.4, **terms):
    """Yearly return on insurers' shares: what the pool earns above its need, over the capital behind it."""
    return (pool_yield(k, bond, **terms) - POOL_NEED) / capital


def purchasing_power(pension, inflation, years):
    """What a fixed payment still buys, in today's money."""
    return pension / (1 + inflation) ** years
