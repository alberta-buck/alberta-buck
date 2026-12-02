import math

import pytest

from alberta_buck.sim.basket_overlay import TOKENS, marks_and_core
from alberta_buck.sim.basket_panoptic import RANGE_WIDTH, STRIKE_ABOVE_SPOT, writes


def test_call_range_prices_foregone_upside_and_exposure():
    flat = (1.,) * len(TOKENS)
    rally = (1.5, *flat[1:])
    prices = [flat, rally]
    core, marks = marks_and_core(prices, 1_000.)
    call = next(writes(prices, "periodic", term=1, equity=1_000., warmup=0))
    units = .05 * core[0]
    lower = 1 + STRIKE_ABOVE_SPOT
    assert call.foregone_buck == pytest.approx(units * (marks[-1][0] - lower * math.sqrt(1 + RANGE_WIDTH)))
    assert call.worst_core_shortfall == pytest.approx(.05)


def test_close_after_reversion_recovers_principal_but_units_were_at_risk():
    flat = (1.,) * len(TOKENS)
    rally = (1.5, *flat[1:])
    prices = [flat, rally, flat, flat, flat]
    rows = [row for row in writes(prices, "periodic", term=2, warmup=0) if row.token == TOKENS[0]]
    assert [(row.opened, row.closed) for row in rows] == [(0, 2), (2, 4)]
    assert rows[0].foregone_buck == pytest.approx(0.)
    assert rows[0].worst_core_shortfall == pytest.approx(.05)
    assert rows[0].reached_range
    assert rows[1].worst_core_shortfall == pytest.approx(0.)
    assert not rows[1].reached_range
    assert list(writes([flat] * 3, "above-trend", term=2, warmup=0)) == []
