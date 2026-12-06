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
    assert settings.annual_micros == 365_000_000
    assert settings.opening_usdc == 40_000_000_000
    assert settings.start_day == 31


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
