"""The growth economy: what must hold at any setting, and what alberta-buck-levers.org says it shows."""
import copy
from dataclasses import replace

import numpy as np
import pytest

from alberta_buck.sim import consols, insurer_shares, plausible
from alberta_buck.sim.growth_economy import BUILDING, K_MAX, K_MIN, LEVERS, MIXES, NEUTRAL, dose_for, end, neutral, run, spread, spreading


@pytest.mark.parametrize("changes", [
    {}, *MIXES.values(), dict(failure=.2), dict(cash_months=0.), dict(cash_months=12.), dict(reach=.1), dict(joined=0.), dict(borrowers=1., firms_borrow=1.)], ids=str)
def test_books_balance_and_stay_positive(changes):
    world                       = copy.deepcopy(neutral())
    world.e                     = replace(NEUTRAL, **changes)
    for _ in range(30 * 12):
        stats                   = world.step()          # asserts that goods and BUCK balance
        assert K_MIN <= stats["k"] <= K_MAX
        for name in ("home", "kf", "bh", "bf", "shares", "basket", "mh", "mf", "dh", "df", "ch", "cf"):
            assert (getattr(world, name) > -1e-6).all(), name
        assert (world.ch <= world.dh * (1 + 1e-9)).all()
        assert abs(world.shares.sum() - 1) < 1e-9


def test_neutral_is_at_rest_and_near_what_is_measured():
    untouched                   = run(30)
    assert np.ptp(untouched["k"]) < .01 and np.abs(untouched["bvib"] - 1).max() < .005
    assert plausible.fits(neutral().stats)


def test_a_run_does_not_disturb_the_neutral_start():
    before                      = copy.deepcopy(neutral().stats)
    run(1, cash_months=8.)
    assert neutral().stats == before


@pytest.mark.parametrize("field, rises", [("cash_months", True), ("joined", False), ("repaying", True), ("saving", True),
                                          ("home_price_drift", False), ("reach", True)])
def test_each_lever_moves_k_one_way(field, rises):
    ends                        = [end(run(30, **{field: d})) for d in LEVERS[field].doses]
    steps                       = np.diff(ends) if rises else -np.diff(ends)
    assert (steps > 0).all(), ends


def test_the_papers_main_claims():
    base, half                  = run(30), run(30, joined=.5)
    assert end(half) > end(base) + .05 and abs(end(half, "growth") - end(base, "growth")) < .01     # room to issue moves, output does not
    building                    = run(30, **BUILDING)
    assert end(building) > end(base) + .1 and end(building, "growth") > 1.05 * end(base, "growth")
    assert end(run(30, **MIXES["... with a little more cash"])) > end(building)
    retiring                    = run(30, **MIXES["retiring"])
    assert end(retiring) > end(base) - .05 and end(retiring, "growth") < .95 * end(base, "growth")  # K is a hint, not a grade
    assert 7 < dose_for("cash_months", 5., 12., target=.6) < 10


def test_the_oldest_homes_pass_with_their_liens():
    world                       = copy.deepcopy(neutral())
    before                      = [world.home[-1], world.dh[-1], world.ch[-1]]
    world._year_end(world.coverage())
    assert np.allclose([world.home[0], world.dh[0], world.ch[0]], before)


def test_the_insurers_pool():
    assert insurer_shares.leverage(0) == 1
    for bond in (.02, .03, .04):
        assert insurer_shares.pool_yield(insurer_shares.k_needed(bond), bond) == pytest.approx(insurer_shares.POOL_NEED)
    assert insurer_shares.k_needed(.0) is None or insurer_shares.k_needed(.0) > .85
    assert insurer_shares.purchasing_power(3000, .05, 10) == pytest.approx(1841.74, abs=.01)


def test_consols():
    assert consols.income(1821, 1821) == 1 and consols.price_level(1913, 1821) == pytest.approx(.984, abs=.001)
    assert consols.real_return(1821, 1913) == pytest.approx(.031, abs=.0005)
    assert consols.real_return(1914, 1975) < 0


def test_projects_hold_money_and_leave_wealth():
    run_works = lambda **c: run(30, public=1., business=0., **c)       # noqa: E731
    base, built = run_works(), run_works(launch=.04)
    assert end(built, "unspent") == pytest.approx(.03 * 3 / 2, rel=.35)         # half the cost of three years' launches, fewer as the yield rises
    assert end(built, "wealth") > end(base, "wealth")
    assert end(run_works(launch=.04, creates=0.), "wealth") < end(base, "wealth")
    assert end(run_works(launch=.04, dealers=1.)) < end(built) - .05           # owners who hold bonds use up room


def test_every_element_on_rests_near_measured_canada():
    s = neutral().stats
    assert .33 < s["issued"] < .54 and .187 < s["invested"] < .229 and 2.3 < s["homes"] < 2.9
    assert .01 < s["time_price"] < .05 and .40 < s["k"] < .55
    thrifty = neutral(replace(NEUTRAL, saving=.17)).stats
    assert thrifty["time_price"] < s["time_price"] - .01                    # savers bid the yield down
    assert thrifty["issued"] > s["issued"]                                  # and money is then cheaper to hold


def test_trust_steadies_the_price_and_trend_chasing_does_not():
    luck = dict(unsteady_output=.02, unsteady_money=.05)
    swing = lambda **c: np.std(run(20, **luck, **c)["bvib"][24:])   # noqa: E731
    none, trust = swing(expecting=0.), swing()
    assert trust < none / 3
    assert swing(anchored=.25) > 5 * none


def test_outsiders_who_lend_hide_the_cost_of_consuming():
    bonds = dict(launch=.04, creates=0.)
    alone, lent = run(30, **bonds), run(30, outside=2., **bonds)
    assert end(lent, "time_price") < end(alone, "time_price")
    assert end(lent, "consumption") > end(alone, "consumption")
    assert end(lent, "abroad") < -.3                                        # owed to them, in years of output


def test_nobody_saves_at_a_loss_for_long():
    glut = run(40, saving=.35)
    assert -.015 < end(glut, "time_price") < .01 and end(glut, "homes") < 5


def test_k_follows_owners_against_payments_not_how_far_either_has_spread():
    rest = lambda paid, owners: neutral(replace(NEUTRAL, reach=paid, joined=owners, wealthy=0.)).stats["k"]     # noqa: E731
    assert rest(.2, .2) == pytest.approx(rest(1., 1.), abs=.01)
    assert rest(.2, .1) > .6 and rest(.2, .4) < .4


def test_owners_without_loans_keep_k_off_its_limit():
    few = dict(joined=.25)
    alone, with_them = run(30, start=replace(NEUTRAL, wealthy=0.), **few), run(30, **few)
    assert end(alone) > .89 and with_them["k"].max() < .75
    half = lambda month: .5 * spreading(month)                              # noqa: E731
    assert (spread(half, start=replace(NEUTRAL, wealthy=0.))["k"] > .89).sum() > 12 * 30
    r = spread(half)
    assert r["k"].max() < K_MAX - .03 and (r["k"] > .75).sum() < 12 * 10 and r["k"][-1] < .55
    assert abs(r["bvib"] - 1).max() < .03


def test_owners_without_loans_come_for_the_yield_and_leave_when_the_buck_is_cheap():
    w = copy.deepcopy(neutral())
    now = w._invest(w.k)
    w.time_price += .02
    assert w._invest(w.k) > now
    w.time_price -= .02
    w.mh = w.mh * 1.5                                                       # more BUCKs than anyone wants
    assert w._invest(w.k) < -w.dw * NEUTRAL.moving / 12
    assert end(run(30, saving=.09)) < end(run(30)) - .05                    # short of savings, so K sinks
