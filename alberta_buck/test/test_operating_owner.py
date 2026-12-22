"""Shared integer cases for the JS and Python legacy owner policies."""
import json
from pathlib import Path

import pytest

from alberta_buck.sim.operating_owner import operating_owner_bids

_FIXTURE_PATH = Path(__file__).resolve().parents[2] / "test" / "fixtures" / "operating-owner.json"
_FIXTURE = json.loads(_FIXTURE_PATH.read_text())


@pytest.mark.parametrize("case", _FIXTURE["cases"], ids=lambda entry: entry["name"])
def test_legacy_property_bids(case):
    values = {key: int(value) for key, value in (_FIXTURE["base"] | case["overrides"]).items()}
    bids = operating_owner_bids(**values)
    assert len(bids) == case["count"]
    expected = case["first"] and {key: int(value) for key, value in case["first"].items()}
    assert (bids[0] if bids else None) == expected
    assert all(a["purchase_buck"] > b["purchase_buck"] for a, b in zip(bids, bids[1:]))
