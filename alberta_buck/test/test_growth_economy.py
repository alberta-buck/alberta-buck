"""The growth economy: what must hold at any setting, and what alberta-buck-levers.org says it shows."""
import copy
from dataclasses import replace

import numpy as np
import pytest

from alberta_buck.sim import consols, insurer_shares
from alberta_buck.sim.growth_economy import CANADA, K_MAX, K_MIN, LEVERS, MIXES, NEUTRAL, dose_for, end, neutral, run


@pytest.mark.parametrize("changes", [
    {}, *MIXES.values(), dict(failure=.2), dict(cash_months=0.), dict(cash_months=12.), dict(reach=.1), dict(pledged=1.)], ids=str)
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


def test_neutral_is_at_rest():
    untouched                   = run(30)
    assert np.abs(untouched["k"] - .5).max() < .01 and np.abs(untouched["bvib"] - 1).max() < .005


def test_a_run_does_not_disturb_the_neutral_start():
    before                      = copy.deepcopy(neutral().stats)
    run(1, cash_months=8.)
    assert neutral().stats == before


@pytest.mark.parametrize("field, rises", [("cash_months", True), ("pledged", False), ("repaying", True), ("to_firms", False),
                                          ("to_homes", False), ("technology", True), ("home_price_drift", False), ("reach", True)])
def test_each_lever_moves_k_one_way(field, rises):
    ends                        = [end(run(30, **{field: d})) for d in LEVERS[field].doses]
    steps                       = np.diff(ends) if rises else -np.diff(ends)
    assert (steps > 0).all(), ends


def test_the_papers_main_claims():
    base, repay                 = run(30), run(30, repaying=1.)
    assert end(repay) > end(base) + .15 and abs(end(repay, "growth") - end(base, "growth")) < .01
    firms                       = run(30, to_firms=.85)
    assert end(firms) < end(base) and end(firms, "growth") > end(base, "growth")
    retiring, builders          = run(30, **MIXES["retiring"]), run(30, **MIXES["business-building, repaying"])
    assert end(retiring) > end(base) and end(retiring, "growth") < end(base, "growth")
    assert end(builders) > .55 and end(builders, "growth") > end(base, "growth")
    assert 5 < dose_for("cash_months", 1., 12., pledged=.4) < 7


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
    run_canada = lambda **c: run(30, CANADA, public=1., business=0., **c)       # noqa: E731
    base, built = run_canada(), run_canada(launch=.04)
    assert end(built, "unspent") == pytest.approx(.03 * 3 / 2, rel=.35)         # half the cost of three years' launches, fewer as the yield rises
    assert end(built, "wealth") > end(base, "wealth")
    assert end(run_canada(launch=.04, creates=0.), "wealth") < end(base, "wealth")
    assert end(run_canada(launch=.04, dealers=1.)) < end(built) - .05           # owners who hold bonds use up room


def test_owners_who_borrow_what_they_need_steady_k():
    start = replace(CANADA, yield_speed=0.)
    settled = neutral(start)
    assert .4 < settled.stats["k"] < .6 and settled.stats["bvib"] == pytest.approx(1, abs=.01)
    assert settled.pledged < .71                                    # K does not cover every loan
    fixed = replace(start, borrowers=0., pledged=settled.pledged)
    rise = lambda s: end(run(30, s, cash_months=10.)) - end(run(30, s))     # noqa: E731
    assert 0 < rise(start) < rise(replace(fixed, pledged=.193))     # more owners come in as K rises


def test_projects_put_idle_people_to_work():
    busy, idle = (run(10, launch=.04, public=1., business=0., idle=i) for i in (0., .04))
    assert end(idle, "consumption") > end(busy, "consumption") * 1.01


def test_every_element_on_rests_near_measured_canada():
    s = neutral(CANADA).stats
    assert .33 < s["issued"] < .54 and .187 < s["invested"] < .229 and 2.3 < s["homes"] < 2.9
    assert .01 < s["time_price"] < .05 and .40 < s["k"] < .55
    thrifty = neutral(replace(CANADA, saving=.17)).stats
    assert thrifty["time_price"] < s["time_price"] - .01                    # savers bid the yield down
    assert thrifty["issued"] > s["issued"]                                  # and money is then cheaper to hold


def test_trust_steadies_the_price_and_trend_chasing_does_not():
    luck = dict(unsteady_output=.02, unsteady_money=.05)
    swing = lambda **c: np.std(run(20, CANADA, **luck, **c)["bvib"][24:])   # noqa: E731
    none, trust = swing(expecting=0.), swing()
    assert trust < none / 3
    assert swing(anchored=.25) > 5 * none


def test_outsiders_who_lend_hide_the_cost_of_consuming():
    bonds = dict(launch=.04, creates=0.)
    alone, lent = run(30, CANADA, **bonds), run(30, CANADA, outside=2., **bonds)
    assert end(lent, "time_price") < end(alone, "time_price")
    assert end(lent, "consumption") > end(alone, "consumption")
    assert end(lent, "abroad") < -.3                                        # owed to them, in years of output


def test_nobody_saves_at_a_loss_for_long():
    glut = run(40, CANADA, saving=.35)
    assert -.015 < end(glut, "time_price") < .01 and end(glut, "homes") < 5


def test_k_follows_owners_against_payments_not_how_far_either_has_spread():
    rest = lambda paid, owners: neutral(replace(CANADA, reach=paid, borrowers=.71 * owners, firms_borrow=.95 * owners)).stats["k"]     # noqa: E731
    assert rest(.2, .2) == pytest.approx(neutral(CANADA).stats["k"], abs=.01)
    assert rest(.2, .1) > .6 and rest(.2, .4) < .4
