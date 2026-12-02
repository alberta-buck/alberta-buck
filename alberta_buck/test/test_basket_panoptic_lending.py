import math
from dataclasses import replace

import pytest

from alberta_buck.sim.basket_lending import SCENARIOS
from alberta_buck.sim.basket_overlay import TOKENS
from alberta_buck.sim.basket_panoptic_lending import (
    DAYS_PER_YEAR, INITIAL_RATE, MIN_RATE, TARGET_UTILIZATION, Policy, Request, accrue_rate, fill_batch, simulate,
)


def test_v2_curve_resets_toward_lower_rates_when_utilization_is_low():
    target, daily = accrue_rate(INITIAL_RATE, TARGET_UTILIZATION)
    assert target == INITIAL_RATE
    assert daily == pytest.approx(math.expm1(INITIAL_RATE / DAYS_PER_YEAR))
    low, _ = accrue_rate(INITIAL_RATE, 0.)
    high, _ = accrue_rate(INITIAL_RATE, 1.)
    assert low < target < high
    assert accrue_rate(MIN_RATE, 0.) == pytest.approx((MIN_RATE, math.expm1(MIN_RATE / 4 / DAYS_PER_YEAR)))


def test_new_and_waiting_requests_receive_same_fraction_and_leave_a_reserve():
    requests = [Request(0, .45), Request(1, .15)]
    policy = Policy(.25, .10)
    paid, scaled = fill_batch(requests, 1., [19., 38.], [100., 200.], policy)
    assert paid == pytest.approx(.10)
    assert scaled == pytest.approx(1 / 6)
    assert [req.shares for req in requests] == pytest.approx([.375, .125])

    # The first TOKEN now lacks liquidity. The common payout leaves exactly one day's reserve.
    paid, _ = fill_batch(requests, .90, [14., 100.], [90., 180.], policy)
    assert paid == pytest.approx(.05 / .90)
    assert 14. - 100. * paid == pytest.approx(.10 * (.90 - paid) * 100.)

    # With 45 TOKEN already locked, only 10 more can leave while keeping at least half liquid.
    guarded = replace(policy, daily_exit_cap=.20, max_locked_after_exit=.50)
    paid, _ = fill_batch([Request(0, .50)], 1., [55., 180.], [100., 200.], guarded)
    assert paid == pytest.approx(.10)


def test_large_redemption_receives_cash_then_waits_for_delayed_closes():
    prices = [(1.,) * len(TOKENS)] * 180
    terms = replace(SCENARIOS["base"], borrow_demand=2.)
    policy = Policy(.50, .20)
    schedule = {120: .50, 126: .35}
    on_time = list(simulate(prices, 1000., terms, policy, schedule=schedule))
    delayed = list(simulate(prices, 1000., terms, policy, close_delay=15, schedule=schedule))
    assert delayed[120]["paid"] == pytest.approx(.20)
    assert delayed[126]["fill_fraction"] < 1.
    assert delayed[-1]["max_wait_days"] > on_time[-1]["max_wait_days"]
    assert delayed[-1]["liquidity_bound_days"] > 0
    assert delayed[-1]["queued"] == pytest.approx(0.)
    assert delayed[-1]["shares"] == pytest.approx(.15)
    assert math.fsum(row["paid"] for row in delayed) == pytest.approx(.85)
    for before, after in zip(delayed[119:], delayed[120:]):
        assert after["paid"] <= before["shares"] * policy.daily_exit_cap + 1e-12
        for token in TOKENS:
            if after["queued"] > 0:
                assert after[f"loan_principal_{token}"] <= before[f"loan_principal_{token}"] + 1e-12
