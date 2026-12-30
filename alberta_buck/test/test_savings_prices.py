"""The savings sandbox's price tapes."""
from datetime import date

import pytest

from alberta_buck.sim.savings_prices import WINDOWS, resolve


@pytest.fixture(scope="module")
def data():
    return resolve()


def growth(data, name):
    """Yearly rise of the basket's USD price over the first five years of a tape."""
    weights                     = [t["weightBp"] for t in data["tokens"]]
    total                       = sum(w * s[1826] / s[0] for w, s in zip(weights, data["series"][name], strict=True))
    return (total / sum(weights)) ** .2 - 1


def test_every_tape_opens_at_the_same_prices(data):
    assert set(data["series"]) == {"history", "revert", "three-phase", *WINDOWS}
    for name in WINDOWS:
        tape                    = data["series"][name]
        assert [s[0] for s in tape] == [t["p0"] for t in data["tokens"]]
        assert {len(s) for s in tape} == {data["days"]}
        assert date.fromisoformat(data["starts"][name]) == WINDOWS[name]


def test_the_windows_are_high_median_and_flat(data):
    assert growth(data, "history") == pytest.approx(.067, abs=.002)
    assert growth(data, "median") == pytest.approx(.027, abs=.002)
    assert growth(data, "flat") == pytest.approx(-.002, abs=.002)
