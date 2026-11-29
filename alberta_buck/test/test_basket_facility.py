import pytest

from alberta_buck.sim.basket_facility import FacilityConfig, simulate_facility
from alberta_buck.sim.basket_lending import Terms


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
