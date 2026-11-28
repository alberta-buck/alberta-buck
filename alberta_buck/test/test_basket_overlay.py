from collections import defaultdict

import pytest

from alberta_buck.sim.basket_overlay import ASSETS, BasePools, crosses, marks_and_core, pair_sides, simulate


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
