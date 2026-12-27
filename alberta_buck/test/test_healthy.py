"""What alberta-buck-levers.org says about healthy and degenerate economies, and shocks."""
import numpy as np
import pytest

from alberta_buck.sim import growth_economy as ge
from alberta_buck.sim import healthy


def test_the_treadmill_is_worse_on_every_count_and_both_are_steady():
    treadmill, good = (healthy.measure(healthy.LIVES[name]) for name in ("treadmill", "healthy"))
    assert treadmill["work"] > good["work"] + 1 and treadmill["owes"] > good["owes"] + .5
    assert treadmill["owns"] < good["owns"] and treadmill["runway"] < .7 * good["runway"]
    assert all(r["low"] > .95 and r["high"] < 1.05 and abs(r["miss"]) < .005 for r in (treadmill, good))


def test_an_empty_basket_cannot_be_drawn():
    ge.run(30, saving=.197, basket_months=1.41, cash_months=4.7, joined=.5, home_price_drift=.025, launch=.02, public=.93, business=.04, creates=.79,
           hours=.945)                                                      # the books are checked every month
    w = ge.neutral()
    assert (w.basket > 0).all()


def test_healthy_habits_beat_carrying_on_after_the_lending_stops():
    on, changed = healthy.answer({}), healthy.answer(healthy.HEALTHY)
    year = lambda r, t: r["consumption"][12 * t - 12:12 * t].mean()          # noqa: E731
    assert year(changed, 8) < year(on, 8) and year(changed, 25) > year(on, 25)
    assert changed["runway"][-1] > 1.5 * on["runway"][-1]


def test_a_shock_that_does_not_apply_changes_nothing():
    before, after = healthy.after(healthy.HEALTHY, healthy.SHOCKS["outsiders stop lending"], years=2)
    assert np.allclose(before["consumption"], after["consumption"])


def test_k_hints_at_which_economies_are_healthy_but_does_not_decide_it():
    rows, score = healthy.drawn()
    k = np.array([r["k"] for _, r in rows])
    good, bad = k[score == 4], k[score == 0]
    assert len(rows) == 400 and len(good) > 50 and len(bad) > 50
    assert np.median(good) > np.median(bad) + .15 and bad.max() > good.min() + .2
