import pytest

from alberta_buck.sim.basket_facility import (
    FacilityConfig,
    Market,
    Strategy,
    simulate_facility,
    simulate_strategy,
)
from alberta_buck.sim.basket_lending import Terms
from alberta_buck.sim.basket_overlay import OUTSIDE_COST

FLAT = (1., 1., 1., 1., 1.)
QUIET = Terms(.55, 0, .02, 0., 0.)


def test_lending_core_preserves_units_and_earns_interest():
    prices = [(1., 1., 1., 1., 1.)] * 90
    terms = Terms(.55, 0, .02, 0., 0., borrow_demand=1.)
    cfg = FacilityConfig("lend-15-prop", .15, 0., .15, .05, "proportional")
    rows = list(simulate_facility(prices, 1000., cfg, terms, seed=41404, annual_cost=.02, relief_rate=.02))
    last = rows[-1]
    assert last["cum_interest_buck"] > 0.
    assert last["share_return"] > 0.
    assert last["worst_deficit"] >= -1e-9
    assert last["cum_fin_cost_buck"] == pytest.approx(0.)


def test_buck_credit_net_financing_cost_reflects_jubilee_relief():
    prices = [(1., 1., 1., 1., 1.)] * 60
    terms = Terms(.55, 0, .02, 0., 0., borrow_demand=0.)
    cfg = FacilityConfig("buffer-only", 0., 0., .15, .10, "proportional")
    no_relief = list(simulate_facility(prices, 1000., cfg, terms, annual_cost=.02, relief_rate=0.))[-1]
    full_relief = list(simulate_facility(prices, 1000., cfg, terms, annual_cost=.02, relief_rate=.02))[-1]
    assert no_relief["cum_fin_cost_buck"] > 0.
    assert full_relief["cum_fin_cost_buck"] == pytest.approx(0.)
    assert full_relief["share_return"] > no_relief["share_return"]


def test_work_wheel_uses_buffer_for_small_exits_and_falls_back_for_stress_burst():
    prices = [(1., 1., 1., 1., 1.)] * 45
    # 78% redemption shock exceeds 15% credit cap -> must trigger proportional fallback.
    terms = Terms(.55, 0, .02, 0., .78, borrow_demand=0.)
    cfg = FacilityConfig("wheel", .15, 0., .15, .05, "buffer-first")
    rows = list(simulate_facility(prices, 1000., cfg, terms, annual_cost=.02, relief_rate=.02))
    shock_day = len(prices) * 2 // 3
    assert rows[-1]["buffer_exits"] >= 1
    assert rows[-1]["prop_fallbacks"] == 1
    assert rows[shock_day]["nav_ps_shift"] == pytest.approx(0., abs=1e-12)
    assert rows[shock_day]["debt_ps_shift"] == pytest.approx(0., abs=1e-12)
    assert rows[shock_day]["max_core_ps_shift"] == pytest.approx(0., abs=1e-12)


def test_capped_amm_sleeve_bounds_quantity_deficit():
    prices = [(1., 1., 1., 1., 1.), (1., 1., 1., 1., 2.5)]
    terms = Terms(.55, 0, .02, 0., 0., borrow_demand=0.)
    cfg_5 = FacilityConfig("amm-5", 0., .05, .15, .05, "proportional")
    cfg_100 = FacilityConfig("amm-100", 0., 1., .15, .05, "proportional")
    r5 = list(simulate_facility(prices, 1000., cfg_5, terms))[-1]
    r100 = list(simulate_facility(prices, 1000., cfg_100, terms))[-1]
    assert r5["deficit_PAXG"] < 0.
    assert r5["deficit_PAXG"] == pytest.approx(r100["deficit_PAXG"] * .05, rel=1e-6)
    assert abs(r5["deficit_PAXG"]) < .02


def _last(prices, strategy, market=Market(), terms=QUIET):
    return list(simulate_strategy(prices, 1e6, strategy, market, terms))[-1]


def test_spent_issuance_earns_relief_without_demurrage():
    rows = list(simulate_strategy([FLAT] * 366, 1e6, Strategy("book", pool=0., book=.5), Market(), QUIET))
    last = rows[-1]
    assert last["cum_demurrage_buck"] == pytest.approx(0.)
    # Relief retires principal as it accrues, and routine exits retire a little more.
    assert last["cum_relief_buck"] == pytest.approx(.5e6 * .02, rel=.02)
    assert last["cum_exec_cost_buck"] == pytest.approx(.5e6 * OUTSIDE_COST)
    no_relief = _last([FLAT] * 366, Strategy("book", pool=0., book=.5), Market(relief_coverage=0.))
    assert no_relief["share_return"] == pytest.approx(-OUTSIDE_COST * .5, abs=1e-9)
    assert last["share_return"] > no_relief["share_return"] + .009


def test_pool_bucks_pay_demurrage_while_all_pool_principal_earns_relief():
    last = _last([FLAT] * 366, Strategy("pool-20"))
    assert last["cum_relief_buck"] == pytest.approx(.2e6 * .02, rel=.01)
    # Only the BUCK half of the pools is held.
    assert last["cum_demurrage_buck"] == pytest.approx(.1e6 * (1 - OUTSIDE_COST) * .02, rel=.01)


def test_pool_drift_stays_on_the_credit_side_of_a_fixed_core():
    prices = [FLAT] * 10 + [(1., 1., 1., 1., 2.5)] * 10
    rows = list(simulate_strategy(prices, 1e6, Strategy("pool-50", pool=.5), Market(), QUIET))
    assert min(r["worst_deficit"] for r in rows) == pytest.approx(0., abs=1e-12)
    assert rows[-1]["pool_vs_hold_buck"] < 0.


def test_burst_exits_are_proportional_and_bounded_by_the_daily_cap():
    burst = Terms(.55, 0, .02, 0., .78)
    rows = list(simulate_strategy([FLAT] * 60, 1e6, Strategy("all", book=.5, lend=.45),
                                  Market(exit_cap=.20, lend_term=3), burst))
    assert max(abs(r["nav_ps_shift"]) for r in rows) == pytest.approx(0., abs=1e-12)
    assert rows[-1]["pending_shares"] == pytest.approx(0.)
    # 1 - 0.8**7 > 0.78 >= 1 - 0.8**6, so a 78% burst takes seven daily batches.
    assert 6 <= rows[-1]["max_wait"] <= 8


def test_fixed_term_loans_lose_units_only_when_collateral_runs_short():
    prices = [FLAT] * 40 + [(1., 1., 1., 1., 1.6)] * 14 + [FLAT] * 20
    thin = _last(prices, Strategy("lend", pool=0., lend=.45), terms=Terms(.76, 5, .08, .02, 0.))
    deep = _last(prices, Strategy("lend", pool=0., lend=.45), terms=Terms(.55, 5, .08, .02, 0.))
    assert thin["cum_bad_debt_buck"] > 0. and thin["deficit_PAXG"] < 0.
    assert deep["cum_bad_debt_buck"] == pytest.approx(0.)
    assert deep["worst_deficit"] >= -1e-12


def test_covered_call_pays_the_rally_above_its_strike():
    # Calls are written on day 390 from a year of 1% daily moves, then PAXG rallies 50%.
    wiggle = [(1., 1., 1., 1., 1. + .01 * (-1) ** k) for k in range(391)]
    rally = [(1., 1., 1., 1., 1.5)] * 40
    calls = Strategy("calls", pool=0., book=.5, calls=.1)
    flat = _last([FLAT] * 431, calls)
    written = _last(wiggle + rally, calls)
    assert flat["cum_premium_buck"] == pytest.approx(0.)
    assert written["cum_premium_buck"] > 0.
    assert written["cum_payout_buck"] > written["cum_premium_buck"]
    assert written["calls_exercised"] >= 1


def test_value_rebalancing_restores_the_pool_weights():
    prices = [FLAT] * 5 + [(1., 1., 1., 1., 3.)] * 5
    rows = list(simulate_strategy(prices, 1e6, Strategy("rebal", pool=.2, rebalance_band=.10), Market(), QUIET))
    assert rows[-1]["rebalances"] == 1
    assert rows[-1]["cum_rebalance_cost_buck"] > 0.


def test_book_tilt_trades_toward_the_tilted_weights_and_conserves_value():
    prices = [FLAT] * 30
    tilt = lambda day: [2., 1., 1., 1., 0.] if day >= 10 else None  # noqa: E731
    rows = list(simulate_strategy(prices, 1e6, Strategy("tilt", pool=0., book=.5), Market(relief_coverage=0.), QUIET,
                                  tilt=tilt))
    assert rows[9]["tilts"] == 0 and rows[10]["tilts"] == 1 and rows[-1]["tilts"] == 1
    # Flat prices: the only loss is the trading cost of the one rebalance.
    assert rows[-1]["share_return"] == pytest.approx(
        rows[9]["share_return"] - rows[-1]["cum_tilt_cost_buck"] / 1e6, abs=1e-9)
    assert rows[-1]["worst_deficit"] == pytest.approx(0., abs=1e-12)


def test_units_held_for_open_calls_are_bought_once():
    wiggle = [(1., 1., 1., 1., 1. + .01 * (-1) ** k) for k in range(400)]
    calls = Strategy("calls", pool=0., book=.5, calls=.1)
    base = _last(wiggle, calls, Market(relief_coverage=0.))
    rows = list(simulate_strategy(wiggle, 1e6, calls, Market(relief_coverage=0.), QUIET,
                                  tilt=lambda day: [1., 1., 1., 1., 0.] if day > 391 else None))
    # Selling PAXG down to the units its open call covers costs trading fees, not a second purchase.
    assert rows[-1]["tilts"] >= 1
    assert rows[-1]["share_return"] > base["share_return"] - .01
