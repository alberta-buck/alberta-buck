"""Paired owner labour estimate fixtures."""

import json
from pathlib import Path

import pytest

from alberta_buck.sim.owner_labour import owner_labour


FIXTURE = json.loads((Path(__file__).resolve().parents[2] / "test/fixtures/owner-labour.json").read_text())


def amounts(row):
    return {key: int(value) if isinstance(value, str) else value for key, value in row.items()}


@pytest.mark.parametrize("case", FIXTURE["cases"], ids=lambda case: case["name"])
def test_owner_labour_estimate(case):
    assert owner_labour(**amounts(FIXTURE["inputs"] | case["overrides"])) == amounts(case["expected"])


@pytest.mark.parametrize("overrides", [dict(usd_per_buck=0), dict(k_bp=1.5), dict(premium_bp=10001), dict(cash_usdc=-1)])
def test_owner_labour_rejects_invalid_terms(overrides):
    with pytest.raises(ValueError, match="Invalid owner labour estimate inputs"):
        owner_labour(**(amounts(FIXTURE["inputs"]) | overrides))
