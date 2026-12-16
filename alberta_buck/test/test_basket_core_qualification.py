import math

import pytest

from alberta_buck.sim.basket_core_qualification import Book, Market, Run, overlay, worked_example


RECIPE = (.01, .02, .03, .04, .05)
PAR = Market((20., 10., 20. / 3., 5., 4.), 1.)
PREMIUM = Market(tuple(p * .84 for p in PAR.marks), 1. / .84, bvib=.84)


def test_exact_recipe_is_financed_with_real_cash_and_new_principal():
    book = Book(RECIPE)
    opening = book.deposit("a", 100., 0, PAR)
    assert book.cash == 100.
    assert book.core == pytest.approx([1., 2., 3., 4., 5.])
    assert opening["principal"] == pytest.approx(100.1)
    assert book.nav(PAR) == pytest.approx(99.9)
    before = book.nav(PREMIUM) / book.shares
    later = book.deposit("b", 50., 10, PREMIUM)
    assert before != pytest.approx(1.)
    assert later["shares"] == pytest.approx((50. - .042) / before)
    assert book.nav(PREMIUM) / book.shares == pytest.approx(before)
    assert book.core == pytest.approx([1.5, 3., 4.5, 6., 7.5])


def test_binding_unit_floor_caps_exit_paid_from_later_receipts_basis():
    book = Book(RECIPE)
    book.deposit("a", 100., 0, PAR)
    book.deposit("b", 50., 10, PREMIUM)
    shares = book.holders["b"].shares / 2.
    before = book.nav(PREMIUM)
    result = book.exit("b", shares, 11, 11, PREMIUM, math.inf, .25)
    assert result["basis"] == pytest.approx(25.)
    assert result["surviving_basis"] == pytest.approx(125.)
    assert book.subscribed == pytest.approx(125.)
    assert book.holders["a"].subscribed == 100.
    assert book.core == pytest.approx([125. * q for q in RECIPE])
    assert result["payout_shortfall"] > 0.
    assert result["treasury"] == 0.
    assert before - book.nav(PREMIUM) == pytest.approx(result["payout"] + result["exit_cost"])


def test_smaller_share_slice_leaves_surplus_and_delayed_exit_is_atomic():
    book = Book(RECIPE)
    book.deposit("a", 100., 0, PAR)
    book.deposit("b", 50., 10, PREMIUM)
    shares = book.holders["a"].shares / 2.
    assert book.exit("a", shares, 11, 11, PREMIUM, 1., .25) is None
    assert book.subscribed == 150.
    result = book.exit("a", shares, 11, 15, PREMIUM, math.inf, .25)
    assert result["day"] - result["request_day"] == 4
    assert result["payout_shortfall"] == pytest.approx(0.)
    assert all(q > 100. * target for q, target in zip(book.core, RECIPE, strict=True))
    assert book.subscribed == pytest.approx(100.)


def test_new_credit_or_strict_share_floor_can_reject_full_subscription():
    book = Book(RECIPE)
    discount = Market(tuple(p * 1.5 for p in PAR.marks), 1. / 1.5, bvib=1.5, k=.2)
    assert book.deposit("a", 100., 0, discount)["reason"] == "post-trade credit"
    assert book.cash == book.shares == 0.
    example = worked_example()
    assert example["rejected_strict"]["reason"] == "opening units per share"
    assert example["second"]["event"] == "deposit"


def test_treasury_holds_back_only_gain_above_decayed_basis():
    book = Book(RECIPE)
    book.deposit("a", 100., 0, PAR)
    result = book.exit("a", book.shares, 366, 366, PAR, math.inf, .25)
    expected_gain = 99.9 - 100. * .98 ** (366. / 365.25)
    assert result["treasury"] == pytest.approx(.25 * expected_gain)
    assert result["payout"] + result["treasury"] == pytest.approx(99.8)


def test_timing_never_uses_core_inventory_and_executes_partial_release():
    book = Book(RECIPE)
    book.deposit("a", 10_000., 0, PAR)
    run = Run(limit=.1, grain=.01)
    states = ["flat"] * len(RECIPE)
    events = list(overlay(book, run, 365, PAR, [(-.1, .001)] * 5, states, 0.))
    assert all(e["event"] == "overlay_buy" for e in events)
    issued = sum(book.principal)
    assert issued == pytest.approx(book.core_room(PAR) * .1)
    shallow = Market(PAR.marks, 1., trade_depth=10.)
    events = list(overlay(book, run, 366, shallow, [(.1, -.001)] * 5, states, 0.))
    assert all(e["event"] == "overlay_sell" and e["notional"] <= 10. for e in events)
    assert 0. < sum(book.principal) < issued
    assert book.core == pytest.approx([10_000. * q for q in RECIPE])
