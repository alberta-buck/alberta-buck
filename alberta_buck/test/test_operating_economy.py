"""Operating population configuration and durable daily records."""

from alberta_buck.sim.household_policy import population
from alberta_buck.sim.operating_economy import OperatingEconomy, operating_settings
from alberta_buck.sim.runrecord import frame_record


def test_operating_settings_link_only_opening_debtors_investors_and_retirees():
    households = population(dict(initial_debtors=6, initial_savers=9, initial_investors=30,
                                 initial_retirees=4, debtor_rate=6, saver_rate=99, investor_rate=30.5))
    assert operating_settings({}, [households]) is None
    settings = operating_settings(dict(citizens_per_household=20, operating_start_day=31), [households])
    assert settings.initial_citizens == 800
    assert settings.annual_micros == 730_000_000
    assert settings.opening_usdc == 40_000_000_000
    assert settings.start_day == 31
    override = operating_settings(dict(citizens_per_household=100, citizen_arrival_rate=12.5,
                                       operating_capital_usd=190_000), [households])
    assert override.initial_citizens == 4_000
    assert override.annual_micros == 12_500_000
    assert override.opening_usdc == 190_000_000_000


def test_operating_settings_use_opening_household_equivalents():
    households = population(dict(initial_debtors=2, initial_investors=3, initial_retirees=1,
                                 opening_members=[
                                     dict(id="family", label="Families", role="debtor", represented=40),
                                     dict(id="saver", label="Savers", role="saver", represented=500),
                                     dict(id="investor", label="Investors", role="investor", represented=20),
                                 ]))
    settings = operating_settings(dict(citizens_per_household=5), [households])
    assert settings.initial_citizens == 330
    assert settings.annual_micros == 15_000_000
    assert settings.opening_usdc == 16_500_000_000


def test_delayed_entrant_funding_is_cumulative():
    settings = operating_settings(dict(citizen_arrival_rate=365.25, operating_start_day=31), [])
    operating = OperatingEconomy(settings)
    funding = []
    operating._fund = lambda _world, capital, _reason: funding.append(capital)
    operating._admit(None, 31)
    operating._admit(None, 32)
    operating._admit(None, 32)
    operating._admit(None, 35)
    assert funding == [50_000_000, 150_000_000]
    assert operating.arrived == 4
    assert operating.flows["entrant_usdc"] == 200_000_000


def test_run_record_preserves_optional_operating_balances_and_flows():
    economy = {"liquid_operating_buck": "12345", "daily_flows": {"spending_buck": "330"}}
    assert "operating_economy" not in frame_record({"day": 0}, [])
    assert frame_record({"day": 1, "operating_economy": economy}, [])["operating_economy"] == economy


def test_funded_purse_bridges_staggered_paydays_and_is_only_spent_once():
    settings = operating_settings(dict(citizens_per_household=10, operating_capital_usd=100_000), [])
    economy = OperatingEconomy(settings)
    economy.citizen, economy.mid_term, economy.savings = "short", "mid", "saving"
    economy.firms = ("small", "medium", "large")
    daily = economy.daily_spending
    balances = dict(short=14 * daily, mid=45 * daily, saving=0, small=0, medium=0, large=0)

    def transfer(_, sender, recipient, requested, tag):
        amount = min(balances[sender], requested)
        balances[sender] -= amount
        balances[recipient] += amount
        return amount

    economy._transfer = transfer
    economy._balance = lambda _, wallet: balances[wallet]
    for day in range(1, 57):
        wages = sum(settings.opening_usdc * share // (365 * 10_000) * period
                    for share, period in [(4000, 7), (2500, 14), (1000, 28)] if day % period == 0)
        balances["short"] += wages
        economy._citizen_budget(None, daily, wages)
    flows = economy.flows
    assert flows["spending_buck"] == 56 * daily
    assert flows["spending_gap_buck"] == 0
    assert 7 * daily < flows["funded_cash_spent_buck"] <= 14 * daily
    assert flows["reserve_funded_spending_buck"] <= flows["reserve_release_buck"]
