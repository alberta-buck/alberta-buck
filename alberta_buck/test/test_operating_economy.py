"""Operating population configuration and durable daily records."""

from types import SimpleNamespace

import pytest

from buck_core import TransactionReverted
from buck_core.net_market_quote import NetMarketQuote
from alberta_buck.sim import operating_economy
from alberta_buck.sim.household_calendar import HouseholdLivingVendors
from alberta_buck.sim.household_policy import population
from alberta_buck.sim.loop import run
from alberta_buck.sim.operating_economy import OperatingEconomy, operating_settings
from alberta_buck.sim.runrecord import frame_record


@pytest.mark.parametrize("enabled", [True, "true"])
def test_mature_opening_requires_javascript_simulator(enabled):
    settings = {"operating_mature_opening": enabled}
    scenario = SimpleNamespace(experiment=SimpleNamespace(scenario=settings))
    message = r"scenario\.operating_mature_opening is only supported by the JavaScript simulator"
    with pytest.raises(ValueError, match=message):
        operating_settings(settings, [])
    with pytest.raises(ValueError, match=message):
        run(scenario, None)


@pytest.mark.parametrize("disabled", [False, "false"])
def test_disabling_mature_opening_keeps_existing_python_settings(disabled):
    settings = {"operating_citizens": 100}
    assert operating_settings({**settings, "operating_mature_opening": disabled}, []) == operating_settings(settings, [])


def test_owner_reserve_requires_mature_opening():
    with pytest.raises(ValueError, match=r"operating_owner_reserve_pct requires scenario\.operating_mature_opening"):
        operating_settings({"operating_owner_reserve_pct": 50}, [])


@pytest.mark.parametrize("value", [-1, 101, "0.5", True])
def test_home_improvement_requires_whole_percentage(value):
    with pytest.raises(ValueError, match=r"operating_improvement_pct must be a whole number from 0 to 100"):
        operating_settings({"operating_improvement_pct": value}, [])


def test_home_improvement_requires_usdc_flows():
    with pytest.raises(ValueError, match=r"operating_improvement_pct requires scenario\.operating_usdc_flows"):
        operating_settings({"operating_improvement_pct": 50}, [])


def test_wealth_wallets_reconcile_opening_entrants_and_protected_cash():
    households = population(dict(initial_debtors=75, initial_investors=0, initial_retirees=0))
    settings = operating_settings(dict(citizens_per_household=1, citizen_arrival_rate=5478.75,
                                       operating_capital_usd=1, operating_wealth_usd=1000,
                                       operating_convert_pct="25.00"), [households])
    economy = OperatingEconomy(settings)
    wallets = [SimpleNamespace(address=name) for name in ("short", "mid", "saving", "small", "medium", "large")]
    economy.citizen, economy.mid_term, economy.savings, *economy.firms = wallets
    balances = {wallet.address: 0 for wallet in wallets}

    def mint(address, amount):
        balances[address] += amount

    world = SimpleNamespace(
        chain=SimpleNamespace(send=lambda *args, **kwargs: None),
        usdc=SimpleNamespace(functions=SimpleNamespace(
            mint=mint, balanceOf=lambda address: SimpleNamespace(call=lambda: balances[address]))),
    )
    economy._balance = lambda *_: 0
    economy._fund(world, settings.opening_usdc, "opening")
    economy._admit(world, 1)
    assert economy.arrived == 15
    assert settings.opening_usdc == 75_000_000_000
    assert economy.flows["entrant_usdc"] == 15_000_000_000
    assert balances == dict(short=18_000_000_000, mid=18_000_000_000, saving=0,
                            small=28_800_000_000, medium=18_000_000_000, large=7_200_000_000)
    frame = economy.frame(world, 1)
    assert {k: frame[k] for k in ("citizen_checking_usdc", "citizen_emergency_usdc", "business_usdc",
                                  "protected_usdc", "convertible_usdc", "banked_usdc")} == {
        "citizen_checking_usdc": "18000000000", "citizen_emergency_usdc": "18000000000",
        "business_usdc": "54000000000", "protected_usdc": "67500000000",
        "convertible_usdc": "22500000000", "banked_usdc": "90000000000",
    }
    balances["short"] = 100
    assert economy._protected_cash(economy.citizen, balances["short"]) == 100
    arrival_settings = operating_settings(dict(citizen_arrival_rate=365.25, operating_wealth_usd=1000), [])
    arrivals = OperatingEconomy(arrival_settings)
    arrivals._fund = lambda *_: None
    arrivals._admit(None, 1)
    assert arrivals.flows["entrant_usdc"] == 1_000_000_000


@pytest.mark.parametrize(("field", "value"), [
    ("operating_wealth_usd", 0), ("operating_wealth_usd", 2.5),
    ("operating_convert_pct", -1), ("operating_convert_pct", 100.01), ("operating_convert_pct", "0.125"),
    ("operating_payroll_buffer_days", -1), ("operating_payroll_buffer_days", 365.01),
    ("operating_payroll_buffer_days", "0.5"), ("operating_payroll_buffer_days", True),
])
def test_wealth_policy_validates_setting_units(field, value):
    with pytest.raises(ValueError, match=field):
        operating_settings({field: value}, [])


def test_portfolio_marks_at_reference_parity_and_freezes_funded_target(monkeypatch):
    settings = operating_settings(dict(operating_citizens=75, citizen_arrival_rate=365.25,
                                       operating_arrival_days=1, operating_convert_pct=20,
                                       operating_portfolio_pct=50, operating_portfolio_days=2,
                                       operating_conversion_days=2, operating_trade_diagnostics=True), [])
    economy = OperatingEconomy(settings)
    economy._fund = lambda *_: None
    economy._admit(None, 3)
    assert settings.initial_citizens == 75
    assert economy.arrived == 1
    economy.citizen, economy.mid_term = map(lambda address: SimpleNamespace(address=address), ("short", "mid"))
    economy.firms = ()
    economy.endowments["short"] = 10_000
    buck = 0
    economy._balance = lambda *_: buck
    quote = NetMarketQuote(7, 1_000_000, 1_000_000, 1_000_000, 1_000_000, 0, 1, 1)
    monkeypatch.setattr(operating_economy, "observe_net_market", lambda *_: quote)
    monkeypatch.setattr(operating_economy, "fair_usdc", lambda *_: (2, 1, "fixture"))

    def buy(owner, _pool, amount, minimum, recipient):
        assert (owner, amount, minimum, recipient) == ("short", 2500, 2468, "short")
        raise TransactionReverted("buy", "test refusal", {})

    world = SimpleNamespace(chain=None, buck=None, usdc=SimpleNamespace(functions=SimpleNamespace(
        balanceOf=lambda _: SimpleNamespace(call=lambda: 11_000))),
        pool_ub=None, fee_ub=None, net_market_ops=SimpleNamespace(buy_exact_input=buy))
    economy._mark_portfolio(world, 0)
    assert not economy.portfolio_targets
    economy._mark_portfolio(world, 1)
    assert economy.portfolio_targets["short"] == 1250
    economy._rebalance(world, economy.citizen, 4000)
    totals = {k: v for k, v in economy.flows.items() if k.startswith("buy_")}
    assert totals == dict(buy_intended_usdc=5250, buy_cash_limited_usdc=2250, buy_depth_limited_usdc=500,
                          buy_unquoted_usdc=0, buy_refused_usdc=2500, buy_filled_usdc=0, buy_unfilled_usdc=0,
                          buy_quoted_buck=2493, buy_quoted_usdc=2500, buy_received_buck=0)
    buck = 4750
    economy._mark_portfolio(world, 2)
    economy._rebalance(world, economy.citizen, 4000)
    assert not economy.portfolio_active
    assert economy.portfolio_targets["short"] == 750
    assert totals == {k: v for k, v in economy.flows.items() if k.startswith("buy_")}


@pytest.mark.parametrize("improvement_pct", [0, 50])
def test_direct_payroll_and_household_sales_reconcile_cash_by_day(improvement_pct):
    settings = operating_settings(dict(operating_citizens=10, citizen_arrival_rate=0, operating_wealth_usd=1000,
                                       operating_income_usd=365, operating_adoption_start_pct=0,
                                       operating_adoption_end_pct=0, operating_usdc_flows=True,
                                       operating_improvement_pct=improvement_pct), [])
    economy = OperatingEconomy(settings)
    addresses = [f"0x{i:040x}" for i in range(1, 7)]
    wallets = [SimpleNamespace(address=address) for address in addresses]
    economy.citizen, economy.mid_term, economy.savings, *economy.firms = wallets
    economy._balance = lambda *_: 0
    economy._reserve = lambda *_: None
    balances = dict.fromkeys(addresses, 0)
    vendors = HouseholdLivingVendors(firm.address for firm in economy.firms)

    def mint(address, amount):
        balances[address] += amount

    def pay(sender, recipient, amount):
        assert amount <= balances[sender]
        balances[sender] -= amount
        balances[recipient] += amount

    world = SimpleNamespace(
        chain=SimpleNamespace(send=lambda *args, **kwargs: None), household_living_vendors=vendors,
        usdc=SimpleNamespace(functions=SimpleNamespace(
            mint=mint, balanceOf=lambda address: SimpleNamespace(call=lambda: balances[address]))),
        net_settlement_ops=SimpleNamespace(pay_exact=pay),
    )
    economy._fund(world, settings.opening_usdc, "opening")
    sales = {0: 10_000_000, 1: 20_000_000}
    for day in range(32 if improvement_pct else 2):
        sale = sales.get(day, 0)
        if sale:
            firm = economy.firms[day].address
            balances[firm] += sale
            vendors.record(firm, sale)
        economy.act(world, None, day, 0, None)
        frame = economy.frame(world, day)
        assert economy.frame(world, day) == frame
        assert int(frame["banked_usdc"]) == settings.opening_usdc + int(frame["household_sales_usdc"])
        assert int(frame["daily_flows"]["household_sales_usdc"]) == sale
        assert int(frame["daily_flows"]["payroll_usdc"]) == 10_000_000
        assert int(frame["daily_flows"]["spending_usdc"]) == 9_000_000
        improvements = 15_000_000 if day >= 30 else 0
        assert int(frame["protected_usdc"]) == (day + 1) * 1_000_000 - improvements
        assert sum(int(cohort["daily_flows"]["household_sales_usdc"]) for cohort in frame["business_cohorts"]) == sale
        if improvement_pct:
            assert int(frame["improvements_usdc"]) == improvements
            assert int(frame["daily_flows"]["improvements_usdc"]) == (improvements if day == 30 else 0)
            assert sum(int(cohort["improvements_usdc"]) for cohort in frame["business_cohorts"]) == improvements
        else:
            assert "improvements_usdc" not in frame
            assert "improvements_usdc" not in frame["daily_flows"]


@pytest.mark.parametrize(("start", "first_spending_day"), [(0, 2), (1, 0)])
def test_citizen_reserves_are_funded_before_spending_opens(start, first_spending_day):
    settings = operating_settings(dict(operating_citizens=10, citizen_arrival_rate=0, operating_income_usd=365,
                                       operating_adoption_start_pct=start, operating_adoption_end_pct=1,
                                       operating_adoption_days=200), [])
    economy = OperatingEconomy(settings)
    economy.citizen, economy.mid_term, economy.savings = "short", "mid", "savings"
    economy.firms = ("small", "medium", "large")
    balances = dict.fromkeys((economy.citizen, economy.mid_term, economy.savings, *economy.firms), 0)
    trace = []

    def reserve(_, wallet, target, *, portfolio=False):
        if wallet in (economy.citizen, economy.mid_term):
            trace.append(wallet)
            balances[wallet] = max(balances[wallet], target)

    def transfer(_, sender, recipient, requested, tag):
        if tag == "spending":
            trace.append(tag)
        delivered = min(balances[sender], requested)
        balances[sender] -= delivered
        balances[recipient] += delivered
        return delivered

    economy._balance = lambda _, wallet: balances[wallet]
    economy._reserve = reserve
    economy._transfer = transfer
    for day in range(first_spending_day + 2):
        trace.clear()
        spent = economy.flows["spending_buck"]
        economy.act(None, None, day, 0, None)
        assert (economy.daily_spending > 0) == (day >= first_spending_day)
        prefill = ["short", "mid"] if day in (0, first_spending_day) else []
        assert trace == [*prefill, "spending", "spending", "spending", "short", "mid"]
        assert economy.flows["spending_buck"] - spent == economy.daily_spending
        assert economy.flows["spending_gap_buck"] == 0


def test_firm_conversion_protects_larger_cash_floor_and_exactly_allocated_payroll_buffer(monkeypatch):
    knobs = dict(operating_citizens=1, citizen_arrival_rate=0, operating_income_usd=1,
                 operating_adoption_start_pct=10, operating_adoption_end_pct=50, operating_adoption_days=1,
                 operating_convert_pct=50, operating_portfolio_pct=5)
    wallets = [SimpleNamespace(address=f"0x{i:040x}") for i in range(1, 7)]
    citizen, mid, savings, small, medium, large = wallets

    def setup(flows, days):
        settings = operating_settings(dict(knobs, operating_usdc_flows=flows, operating_payroll_buffer_days=days), [])
        economy = OperatingEconomy(settings)
        economy.citizen, economy.mid_term, economy.savings, *economy.firms = wallets
        economy._balance = lambda *_: 0
        economy._reserve = lambda *_, **__: None
        economy._mark_portfolio = lambda *_: None
        economy.endowments.update((wallet.address, amount) for wallet, amount in ((citizen, 1000), (small, 3000), (medium, 6000)))
        return economy

    economy = setup(True, 2)
    opening = {wallet.address: amount for wallet, amount in zip(wallets, (1000, 0, 0, 5000, 8000, 100), strict=True)}
    cash = opening.copy()
    buys = []

    def pay(sender, recipient, amount):
        assert amount <= cash[sender]
        cash[sender] -= amount
        cash[recipient] += amount

    def buy(owner, _pool, amount, _minimum, recipient):
        assert owner == recipient
        buys.append((owner, amount))
        raise TransactionReverted("buy", "test refusal", {})

    quote = NetMarketQuote(7, 4_000_000, 4_000_000, 4_000_000, 4_000_000, 0, 1, 1)
    monkeypatch.setattr(operating_economy, "observe_net_market", lambda *_: quote)
    world = SimpleNamespace(chain=None, buck=None, pool_ub=None, fee_ub=None,
                            usdc=SimpleNamespace(functions=SimpleNamespace(
                                balanceOf=lambda address: SimpleNamespace(call=lambda: cash[address]))),
                            net_market_ops=SimpleNamespace(buy_exact_input=buy),
                            net_settlement_ops=SimpleNamespace(pay_exact=pay),
                            household_living_vendors=HouseholdLivingVendors(w.address for w in (small, medium, large)))

    economy.act(world, None, 0, 0, None)
    day0 = economy.frame(world, 0)
    assert day0["payroll_usdc"] == "2235"
    assert [firm["payroll_due_usdc"] for firm in day0["business_cohorts"]] == ["1314", "821", "330"]
    assert (day0["payroll_buffer_usdc"], day0["payroll_buffer_gap_usdc"], day0["protected_usdc"]) == ("5160", "621", "6621")
    assert [economy._protected_cash(w, cash[w.address]) for w in (small, medium, large)] == [2628, 3000, 269]

    economy.portfolio_active = True
    for firm in (small, medium, large):
        economy.portfolio_targets[firm.address] = 9000
        OperatingEconomy._reserve(economy, world, firm, 0, portfolio=True)
    assert buys == [(small.address, 2130), (medium.address, 4849)]
    economy.act(world, None, 1, 0, None)
    day1 = economy.frame(world, 1)
    assert (day1["payroll_buffer_usdc"], day1["payroll_buffer_gap_usdc"]) == ("2882", "334")
    for flows, days, expected in ((True, 0, "2235"), (False, 2, None)):
        baseline = setup(flows, days)
        cash.update(opening)
        baseline.act(world, None, 0, 0, None)
        frame = baseline.frame(world, 0)
        assert frame.get("payroll_usdc") == expected
        assert "payroll_buffer_usdc" not in frame
        assert baseline._protected_cash(small, cash[small.address]) == 1500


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
