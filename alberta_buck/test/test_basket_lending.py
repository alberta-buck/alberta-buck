from dataclasses import replace

import pytest

from alberta_buck.sim.basket_lending import Loan, SCENARIOS, lending_limits, settle, simulate


def test_debt_and_interest_are_paid_in_native_token_units():
    loan = Loan(100., 100., 200., 1)
    active, returned, interest, loss, liquidations = settle([loan], 1, 1.25, .36525, SCENARIOS["base"])
    assert active == []
    assert returned == pytest.approx(100.1)
    assert interest == pytest.approx(.125)
    assert loss == 0 and liquidations == 0


def test_delayed_liquidation_realizes_only_the_token_units_collateral_can_buy():
    loan = Loan(100., 100., 150., 30)
    terms = SCENARIOS["stress"]
    active, returned, *_ = settle([loan], 5, 2., 0., terms)
    assert active == [loan] and returned == 0
    expected = loan.collateral * (1 - terms.collateral_carry / 365.25) / (2 * (1 + terms.liquidation_cost))
    active, returned, interest, loss, liquidations = settle([loan], 10, 2., 0., terms)
    assert active == [] and liquidations == 1
    assert returned == pytest.approx(expected)
    assert interest == 0 and loss == pytest.approx((100 - expected) * 2)


def test_redemptions_wait_for_token_inventory_and_keep_pro_rata_return():
    quotes = [(1.,) * 5] * 144
    terms = replace(SCENARIOS["stress"], redemption_shock=.85)
    hold = list(simulate(quotes, 100., "hold", terms, seed=42))
    lending = list(simulate(quotes, 100., "fixed-25", terms, seed=42))
    assert all(row["share_return"] == pytest.approx(0.) and row["redemption_queue"] == 0 for row in hold)
    assert [r["requested"] for r in hold] == [r["requested"] for r in lending]
    assert lending[96]["redemption_queue"] == pytest.approx(.85)
    assert lending[-1]["max_wait_days"] > 0 and lending[-1]["redemption_queue"] == 0
    assert lending[-1]["shares"] == pytest.approx(hold[-1]["shares"])
    assert lending[-1]["share_return"] > 0


def test_supply_signal_uses_only_prices_up_to_each_quote():
    prices = [(1.,) * 5] * 90 + [(1.08,) + (1.,) * 4] * 15
    before = list(lending_limits(prices))
    assert before == list(lending_limits(prices + [(9.,) * 5]))[:-1]
    assert any(row[0] == .15 for row in before)
