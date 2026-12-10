import math
from dataclasses import replace
from datetime import date, timedelta

import pytest

from alberta_buck.sim import basket_accumulate as acc
from alberta_buck.sim.basket_accumulate import Policy, Sleeve, grid, signals
from alberta_buck.sim.basket_facility import Market, Strategy, simulate_strategy
from alberta_buck.sim.basket_lending import Terms
from alberta_buck.sim.basket_overlay import OUTSIDE_COST, marks_and_core

QUIET = Terms(.55, 0, .02, 0., 0.)
FREE = Market(relief_coverage=0., demurrage=0., lend_apr=0.)
BARE = Strategy("bare", pool=0.)


def dip_tape(days=120, low=.8, fall=(10, 30), rise=(60, 80), top=1., convex=False):
    """LABR falls to ``low`` of its USD price and recovers to ``top``; the others stay flat.

    A ``convex`` recovery accelerates in log price until it stops.
    """
    rows = []
    for day in range(days):
        if day < fall[0]:
            f = 1.
        elif day < fall[1]:
            f = 1. + (low - 1.) * (day - fall[0]) / (fall[1] - fall[0])
        elif day < rise[0]:
            f = low
        elif day < rise[1]:
            x = (day - rise[0]) / (rise[1] - rise[0])
            f = low * (top / low) ** (x * x) if convex else low + (top - low) * x
        else:
            f = top
        rows.append((30. * f, 100., 100., 100., 2000.))
    return rows


@pytest.fixture(autouse=True)
def short_warmup(monkeypatch):
    monkeypatch.setattr(acc, "WARMUP", 5)


def test_fixed_gap_is_log_price_relative_to_the_basket():
    prices = dip_tape()
    _, marks = marks_and_core(prices, 1e6)
    gaps, _ = signals(marks, "fixed", 5)
    assert gaps[0][0] == 0.
    assert gaps[0][45] == pytest.approx(math.log(marks[45][0] / marks[0][0]))
    assert gaps[0][45] < -.15 and gaps[1][45] > 0


def test_sleeve_buys_the_deficit_with_issued_buck_and_sells_on_recovery():
    prices = dip_tape()
    sleeve = Sleeve(Policy("fixed", .05, size=1., credit=1., release="neutral"), prices, 1e6)
    rows = list(simulate_strategy(prices, 1e6, BARE, FREE, QUIET, accumulate=sleeve))
    core, _ = marks_and_core(prices, 1e6)
    g = sleeve.gaps[0][44]
    assert rows[45]["acc_LABR"] == pytest.approx(core[0] * (math.exp(-g) - 1.), rel=1e-6)
    assert rows[45]["debt_per_share"] > rows[45]["acc_buck"] > 0
    # Bought cheap and sold back at the opening price: the gain exceeds the two trading costs.
    # Small scheduled exits leave the per-share gain slightly above the total.
    assert rows[-1]["acc_LABR"] == 0.
    assert rows[-1]["cum_acc_pnl_buck"] > 0
    assert rows[-1]["nav_per_share"] - 1e6 == pytest.approx(
        rows[-1]["cum_acc_pnl_buck"] - rows[-1]["cum_acc_cost_buck"], rel=3e-3)


def test_purchase_costs_only_the_outside_cost():
    prices = dip_tape()
    sleeve = Sleeve(Policy("fixed", .05, size=1., credit=1., release="never"), prices, 1e6)
    rows = list(simulate_strategy(prices, 1e6, BARE, FREE, QUIET, accumulate=sleeve))
    day = next(r["day"] for r in rows if r["acc_LABR"] > 0)
    bought = rows[day]["acc_buck"]
    assert rows[day]["cum_acc_cost_buck"] == pytest.approx(bought * OUTSIDE_COST, rel=1e-9)


def test_credit_share_caps_the_sleeve():
    prices = dip_tape(low=.5)
    for credit in (.01, .02):
        sleeve = Sleeve(Policy("fixed", .05, size=16., credit=credit, release="never"), prices, 1e6)
        rows = list(simulate_strategy(prices, 1e6, BARE, FREE, QUIET, accumulate=sleeve))
        # The opening headroom is K = 0.75 of the core. The cap binds on purchases; a recovery
        # may lift the value of units already held above it.
        assert max(r["acc_buck"] for r in rows[:60]) <= credit * .75e6 * 1.01
        assert max(r["acc_buck"] for r in rows[:60]) >= credit * .75e6 * .9


def test_lent_units_are_sold_as_their_loans_mature():
    prices = dip_tape(days=160)
    policy = Policy("fixed", .05, size=1., credit=1., release="neutral", lend=1., term=20)
    sleeve = Sleeve(policy, prices, 1e6)
    rows = list(simulate_strategy(prices, 1e6, BARE, FREE, QUIET, accumulate=sleeve))
    fired = next(r["day"] for r in rows if r["day"] > 30 and sleeve.gaps[0][r["day"] - 1] >= 0)
    assert rows[fired]["acc_lent_buck"] > 0
    assert rows[fired]["acc_LABR"] > 0
    assert rows[fired + policy.term + 1]["acc_LABR"] == 0.
    unlent = Sleeve(Policy("fixed", .05, size=1., credit=1., release="neutral"), prices, 1e6)
    quick = list(simulate_strategy(prices, 1e6, BARE, FREE, QUIET, accumulate=unlent))
    assert quick[fired]["acc_LABR"] == 0.


@pytest.mark.parametrize("residual,target", [(10., 21.25), (11., 0.)])
def test_reentry_uses_buck_grain_and_budget_after_partial_sale(residual, target):
    prices = dip_tape()
    sleeve = Sleeve(Policy("fixed", size=16., credit=1., release="neutral"), prices, 1e6)
    sleeve.state[0] = "release"
    held = [residual, 0., 0., 0., 0.]
    mark = [80., 100., 100., 100., 2000.]
    # Day 45 observes the existing dip. A residual worth exactly 800 BUCK
    # permits a new buy of 900 BUCK, which is large enough for execution.
    targets = sleeve.targets(45, mark, held, 1700., grain=800.)
    assert targets[0] == pytest.approx(target)
    if target:
        assert (targets[0] - residual) * mark[0] > 800.


def test_simulation_does_not_fill_an_accumulation_purchase_at_or_below_grain():
    prices = dip_tape()
    policy = Policy("fixed", size=1., credit=1., release="never")
    control = Sleeve(policy, prices, 1e6)
    rows = list(simulate_strategy(prices, 1e6, BARE, FREE, QUIET, accumulate=control))
    assert rows[-1]["acc_buck"] > 0.
    threshold = replace(FREE, accumulation_grain=1e6)
    sleeve = Sleeve(policy, prices, 1e6)
    rows = list(simulate_strategy(prices, 1e6, BARE, threshold, QUIET, accumulate=sleeve))
    assert not any(row["acc_buck"] for row in rows)


def test_slowing_release_waits_for_the_recovery_to_decelerate():
    prices = dip_tape(days=200, rise=(60, 120), top=1.2, convex=True)
    rows = {}
    for release in ("neutral", "slowing"):
        sleeve = Sleeve(Policy("fixed", .05, size=1., credit=1., release=release, span=5), prices, 1e6)
        rows[release] = [r["acc_LABR"] for r in simulate_strategy(prices, 1e6, BARE, FREE, QUIET, accumulate=sleeve)]
    first = {k: next(d for d, u in enumerate(v) if d > 30 and u == 0.) for k, v in rows.items()}
    assert first["slowing"] > first["neutral"]


def test_grid_labels_are_unique():
    policies = grid()
    assert len({p.label() for p in policies}) == len(policies)


def test_full_span_uses_final_close_after_last_monthly_checkpoint(monkeypatch):
    prices = dip_tape(days=120, rise=(95, 119), top=1.1)
    dates = [date(2020, 1, 1) + timedelta(days=d) for d in range(len(prices))]
    policy = Policy("fixed", size=1., release="never")
    baseline = [r["nav_per_share"] for r in simulate_strategy(prices, acc.EQUITY, acc.BASE, acc.NO_RELIEF, acc.QUIET)]
    monkeypatch.setattr(acc, "load", lambda *_: (prices, dates))
    monkeypatch.setattr(acc, "baseline", lambda *_: baseline)
    sleeve = Sleeve(policy, prices, acc.EQUITY)
    for last in simulate_strategy(prices, acc.EQUITY, acc.BASE, acc.NO_RELIEF, acc.QUIET, accumulate=sleeve):
        sleeve.shares = last["shares"]
    result = acc.run(("futures", policy, 0., None))
    final_ratio = last["nav_per_share"] / baseline[-1]
    assert result["excess"] == pytest.approx(final_ratio ** (365.25 / (len(prices) - 1)) - 1.)
    assert result["monthly"][-1] != pytest.approx(final_ratio)


def test_weighted_walk_forward_compounds_short_terminal_block_at_its_own_duration():
    blocks = [
        {"block": (date(2020, 1, 1), date(2022, 1, 1)), "test": -.04},
        {"block": (date(2022, 1, 1), date(2022, 7, 1)), "test": .10},
    ]
    expected = ((1. - .04) ** 2 * (1. + .10) ** .5) ** (1. / 2.5) - 1.
    assert acc.duration_weighted_excess(blocks) == pytest.approx(expected)


def _sleeve_world(params):
    """An AccumulationSleeve on pyrevm whose basket and governance are the first account."""
    pytest.importorskip("pyrevm")
    from alberta_buck.sim.chain import Chain
    from alberta_buck.sim.pyrevm_backend import PyrevmAnvil

    evm = PyrevmAnvil()
    evm.__enter__()
    chain = Chain(evm.w3, evm.w3.eth.accounts[0])
    me = evm.w3.eth.accounts[0]
    tokens = [evm.w3.to_checksum_address(f"0x{i + 1:040x}") for i in range(5)]
    sleeve = chain.deploy("AccumulationSleeve", me, me, tokens, [18] * 5, [2553, 2340, 2128, 2128, 851], params)
    return evm, chain, sleeve


def _usd_path(days=160):
    """A dip and convex recovery in LABR while the other four drift apart, at the contract's
    six-decimal precision."""
    rows = []
    for t, (f, *_rest) in enumerate(dip_tape(days=days, rise=(60, 120), top=1.2, convex=True)):
        row = (f, 100. * math.exp(.001 * t), 100. * math.exp(-.0005 * t), 100., 2000. * math.exp(.0008 * t))
        rows.append(tuple(round(p * 1e6) / 1e6 for p in row))
    return rows


@pytest.mark.parametrize("neutral_days,seeded", [(0, False), (60, False), (60, True)])
def test_contract_signals_match_python(neutral_days, seeded):
    weights = [2553, 2340, 2128, 2128, 851]
    prices = _usd_path()
    means = acc.onchain_means([(31., 99., 101., 100., 1990.)] * 3, weights, neutral_days or 60) if seeded else None
    expected = acc.onchain_signals(prices, weights, neutral_days, 5, means)
    params = (neutral_days, 5, 10, 1, False, 5 * 10**16, 5 * 10**16, 10**18, 10**18)
    evm, chain, sleeve = _sleeve_world(params)
    try:
        if seeded:
            chain.send(sleeve.functions.seed([round(m * 1e18) for m in means]))
        start = evm.ts
        for t, row in enumerate(prices):
            evm.warp_to(start + (t + 1) * 86400)
            chain.send(sleeve.functions.plan([round(p * 1e6) for p in row], [10**24] * 5, 10**30, 0))
            if t % 7 == 0 or t == len(prices) - 1:
                for i in range(5):
                    signal = sleeve.functions.signals(i).call()
                    gap, accel = signal[4] / 1e18, signal[3] / 1e18
                    assert gap == pytest.approx(expected[t][i][0], abs=1e-12)
                    assert accel == pytest.approx(expected[t][i][1], abs=1e-12)
    finally:
        evm.__exit__(None, None, None)


def test_contract_asks_for_the_deficit_of_a_cheap_token():
    prices = _usd_path()
    params = (0, 5, 10, 1, False, 5 * 10**16, 5 * 10**16, 10**18, 10**18)
    evm, chain, sleeve = _sleeve_world(params)
    signals = acc.onchain_signals(prices, [2553, 2340, 2128, 2128, 851], 0, 5)
    try:
        start, asked = evm.ts, []
        for t, row in enumerate(prices):
            evm.warp_to(start + (t + 1) * 86400)
            args = ([round(p * 1e6) for p in row], [10**24] * 5, 10**30, 0)
            asked.append(sleeve.functions.plan(*args).call())
            chain.send(sleeve.functions.plan(*args))
    finally:
        evm.__exit__(None, None, None)
    for t, row in enumerate(asked):
        for i in range(5):
            gap = signals[t][i][0]
            if t < 10 or gap >= -.05:
                assert row[i] == 0, (t, i)
            else:
                # size 1: the book's value x (e^-gap - 1), in units at today's price.
                want = 10**24 * (math.exp(-gap) - 1.) * 1e18 / round(prices[t][i] * 1e6)
                assert row[i] == pytest.approx(want, rel=1e-9), (t, i)
    assert any(row[0] for row in asked)
