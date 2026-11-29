from collections import defaultdict

import pytest

from alberta_buck.sim.basket_overlay import (
    ASSETS,
    BasePools,
    active_core_sweep,
    causal_trend_and_turn,
    crosses,
    deterministic_divergence_prices,
    deterministic_recovery_prices,
    marks_and_core,
    pair_sides,
    simulate,
    simulate_patient_overlay,
)


def test_direct_pairs_allocate_exact_opening_units_and_leave_unmatched_value_idle():
    prices = [(2., 3., 4., 5., 6.)]
    core, marks = marks_and_core(prices, 100.)
    pools = BasePools(core, marks[0])
    assert len(pools.pools) == 10
    assert pools.inventory() == pytest.approx(core)
    assert pools.idle == pytest.approx([0.] * 5)

    allocated = defaultdict(float)
    for i, j, side in pair_sides([60., 10., 10., 10., 10.]):
        allocated[i] += side
        allocated[j] += side
    assert list(allocated.values()) == pytest.approx([40., 10., 10., 10., 10.])


def test_falling_token_does_not_fill_its_resting_sell_asks():
    posted = [1.] * len(ASSETS)
    held = [10.] * len(ASSETS)
    fills = crosses(held, posted, [.9, *posted[1:]], posted, "symmetric")
    assert fills and all(i != 0 and j == 0 for i, j, *_ in fills)
    assert crosses(held, posted, posted, posted, "symmetric") == []


def test_core_arbitrage_adds_falling_token_and_restoration_spends_credit():
    quotes = [(1., 1., 1., 1., 1.), (.5, 1., 1., 1., 1.)]
    opening, held = list(simulate(quotes, 100., .25, "pool-core", 0.))
    assert held["base_LABR"] > opening["base_LABR"]
    assert held["base_CNST"] < opening["base_CNST"]
    assert held["cum_fees_buck"] > 0
    assert held["cum_execution_vs_close_buck"] + held["cum_fees_buck"] < 0

    _, restored = list(simulate(quotes, 100., .25, "pool-restore", 0.))
    assert restored["restored"] == 1
    assert restored["base_LABR"] == pytest.approx(opening["base_LABR"])
    assert restored["base_CNST"] == pytest.approx(opening["base_CNST"])
    assert restored["extra_BUCK"] < 25

    _, blocked = list(simulate(quotes, 100., 0., "pool-restore", 0.))
    assert blocked["restored"] == 0 and blocked["restore_blocked"] == 1


def test_protected_core_active_fraction_limits_quantity_deficit():
    quotes = [(1., 1., 1., 1., 1.), (1., 1., 1., 1., 2.5)]
    res = active_core_sweep(quotes, 100., fractions=(0., .10, 1.), band=.02)
    assert res[0]["worst_deficit"] == pytest.approx(0.)
    assert res[0]["max_days_outside"] == 0
    assert res[2]["worst_token"] == "PAXG"
    assert res[2]["worst_deficit"] < res[1]["worst_deficit"] < 0.
    assert res[1]["worst_deficit"] == pytest.approx(res[2]["worst_deficit"] * .10, rel=1e-6)


def test_causal_trend_and_turn_uses_only_past_observations():
    base = deterministic_recovery_prices()
    altered = list(base)
    altered[-1] = (5., 1., 1., 1., 1.)
    sig_base = list(causal_trend_and_turn(base))
    sig_alt = list(causal_trend_and_turn(altered))
    assert sig_base[:-1] == sig_alt[:-1]
    assert any(tr[0] for _, _, tr in sig_base)


def test_deterministic_recovery_retires_credit_and_lags_matched_hold():
    prices = deterministic_recovery_prices()
    h100 = list(simulate_patient_overlay(prices, 1000., .25, "overlay-hold-100"))[-1]
    sell = list(simulate_patient_overlay(prices, 1000., .25, "overlay-sell-range"))[-1]
    h50 = list(simulate_patient_overlay(prices, 1000., .25, "overlay-hold-50"))[-1]
    lp = list(simulate_patient_overlay(prices, 1000., .25, "overlay-lp"))[-1]

    for row in (h100, sell, h50, lp):
        assert row["entries"] == 1 and row["exits"] == 1
        assert row["debt_buck"] == pytest.approx(0.)
        assert row["excess_per_share"] > 0.
    assert sell["cum_fees_buck"] > 0.
    assert lp["cum_fees_buck"] > 0.
    # Selling on the way up caps upside relative to holding the same initial TOKEN exposure.
    assert sell["excess_per_share"] < h100["excess_per_share"]
    assert lp["excess_per_share"] < h50["excess_per_share"]


def test_deterministic_divergence_lp_loses_more_than_matched_hold():
    prices = deterministic_divergence_prices()
    h50 = list(simulate_patient_overlay(prices, 1000., .25, "overlay-hold-50"))[-1]
    lp = list(simulate_patient_overlay(prices, 1000., .25, "overlay-lp"))[-1]
    assert lp["entries"] == 1 and lp["exits"] == 0
    assert lp["debt_buck"] > 0.
    assert lp["excess_per_share"] < h50["excess_per_share"] < 0.


def test_partial_redemption_proportional_preserves_per_share_state_unlike_cash_first():
    prices = deterministic_divergence_prices()
    prop_rows = list(simulate_patient_overlay(
        prices, 1000., .25, "overlay-lp", redemptions=((180, .25, "proportional"),)
    ))
    cash_rows = list(simulate_patient_overlay(
        prices, 1000., .25, "overlay-lp", redemptions=((180, .25, "cash-first"),)
    ))
    p_day = prop_rows[180]
    c_day = cash_rows[180]
    assert p_day["exit_cost_today_buck"] > 0.
    assert p_day["nav_ps_shift"] == pytest.approx(0., abs=1e-12)
    assert p_day["debt_ps_shift"] == pytest.approx(0., abs=1e-12)
    assert p_day["max_core_ps_shift"] == pytest.approx(0., abs=1e-12)

    assert c_day["exit_cost_today_buck"] > 0.
    assert c_day["debt_ps_shift"] > 0.
    assert c_day["max_core_ps_shift"] > 0.
