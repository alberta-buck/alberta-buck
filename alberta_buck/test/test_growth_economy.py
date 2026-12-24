"""The growth economy: what must hold for any settings, and the directions it was built to test."""
from dataclasses import replace

import numpy as np
import pytest

from alberta_buck.sim.growth_economy import CHANGES, ECONOMIES, K_MAX, K_MIN, Economy, World, run

CASE                            = {e.name: e for e in ECONOMIES + CHANGES}


@pytest.mark.parametrize("economy", ECONOMIES + (replace(Economy(), failure=.2), replace(Economy(), buck_savings=0.)),
                         ids=lambda e: f"{e.name}-{e.failure}-{e.buck_savings}")
def test_books_balance_and_stay_positive(economy):
    world                       = World(economy)
    for _ in range(40 * 12):
        stats                   = world.step()          # asserts that goods and BUCK balance
        assert K_MIN <= stats["k"] <= K_MAX
        for name in ("home", "kf", "savings", "mh", "mf", "dh", "df", "ch", "cf"):
            assert (getattr(world, name) > -1e-9).all(), name
        assert (world.ch <= world.dh * (1 + 1e-9)).all()
        assert world.fund > -1e-6


def test_the_steady_economy_is_steady():
    rows                        = run(ECONOMIES[1], 30)
    assert abs(rows[-1]["k"] - rows[0]["k"]) < .01


def test_the_oldest_homes_pass_with_their_liens():
    world                       = World(Economy())
    for _ in range(11):
        world.step()
    world.step()
    before                      = np.array([world.home[-1], world.dh[-1], world.ch[-1]])
    world._year_end(world.coverage())
    assert np.allclose([world.home[0], world.dh[0], world.ch[0]], before)


def test_closing_firms_lose_their_limit_and_growing_ones_do_not():
    row                         = run(CASE["retiring, steady population"], 30)[-1]
    assert row["closing_over_limit"] > .9 and row["closing_under_water"] < .1


def test_what_moves_k():
    end                         = lambda name: run(CASE[name], 30)[-1]["k"]      # noqa: E731
    steady                      = end("steady")
    assert end("new BUCK all to firms") < steady < end("firms repay")
    assert end("retired draw on homes") < steady
    assert end("home prices +2%") < steady
    assert end("20% of savings in BUCK") < steady < end("80% of savings in BUCK")
    assert end("business-building, repay") > end("business-building") + .1
