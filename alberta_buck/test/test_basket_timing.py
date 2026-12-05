from datetime import date, timedelta

import pytest

from alberta_buck.sim.basket_overlay import (
    TOKENS,
    deterministic_recovery_prices,
    historical_tape,
    simulate_patient_overlay,
)
from alberta_buck.sim.basket_timing import (
    causal_tape,
    null_anchors,
    overlay_trades,
    published_anchors,
    stamped_anchors,
    tapes_from_anchors,
)


def test_causal_tape_holds_only_published_monthly_anchors():
    prices, tape = causal_tape(1827)
    _, frozen = historical_tape(1827)
    assert (tape["start"], tape["end"]) == (frozen["start"], frozen["end"])
    start = date.fromisoformat(tape["start"])
    anchors = published_anchors()
    for k in (0, 400, 1826):
        today = start + timedelta(days=k)
        for i, sym in enumerate(TOKENS):
            latest = [v for published, v in anchors[sym] if published <= today][-1]
            assert prices[k][i] == latest
    # Between publications the close does not move.
    changes = sum(prices[k][0] != prices[k - 1][0] for k in range(1, len(prices)))
    assert changes <= 1827 // 28


def test_same_day_hold_replay_matches_the_patient_overlay():
    prices = deterministic_recovery_prices()
    trades, ret = overlay_trades(prices, 1e6, .25, fill_delay=0)
    original = list(simulate_patient_overlay(prices, 1e6, .25, "overlay-hold-100"))[-1]
    assert len(trades) == 1 and trades[0].closed
    assert ret == pytest.approx(original["excess_per_share"], abs=1e-12)
    assert sum(t.pnl for t in trades) == pytest.approx(ret * 1e6)


def test_next_day_fill_executes_one_close_after_the_signal():
    prices = deterministic_recovery_prices()
    same, _ = overlay_trades(prices, 1e6, .25, fill_delay=0)
    next_day, _ = overlay_trades(prices, 1e6, .25, fill_delay=1)
    assert same[0].entry_day == same[0].signal_day
    assert next_day[0].signal_day == same[0].signal_day
    assert next_day[0].entry_day == next_day[0].signal_day + 1


def test_null_anchors_keep_dates_volatility_and_reproducibility():
    real = stamped_anchors()
    start, end = date(2015, 9, 2), date(2025, 9, 1)
    first = null_anchors(real, start, end, seed=3)
    assert first == null_anchors(real, start, end, seed=3)
    assert first != null_anchors(real, start, end, seed=4)
    dates = [d for d, _ in first["PAXG"]]
    assert all([d for d, _ in first[sym]] == dates for sym in TOKENS)
    assert first["PAXG"][0] == (dates[0], dict(real["PAXG"])[dates[0]])


def test_null_tapes_pass_through_anchors_or_hold_published_values():
    real = stamped_anchors()
    start = date(2015, 9, 2)
    anchors = null_anchors(real, start, date(2025, 9, 1), seed=5)
    tapes = tapes_from_anchors(anchors, start, 400)
    values = dict(anchors["CNST"])
    k = (date(2016, 1, 1) - start).days
    i = TOKENS.index("CNST")
    assert tapes["bridged"][k][i] == pytest.approx(values[date(2016, 1, 1)])
    # The December 2015 CNST average is published on January 15, 2016.
    k = (date(2016, 1, 15) - start).days
    assert tapes["causal"][k][i] == values[date(2015, 12, 1)]
    assert tapes["causal"][k - 1][i] == values[date(2015, 11, 1)]
