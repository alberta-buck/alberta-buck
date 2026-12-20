"""Business frames reconcile with verified receipts and funded wallets."""

import json
from pathlib import Path
import shutil
import subprocess
from types import SimpleNamespace

import pytest

from alberta_buck.sim.operating_economy import OperatingEconomy, operating_settings


def operating_frame(farm, trace=None, *, scenario=None, frames=None, reserve_orders=None):
    overrides = dict(citizens_per_household=10, citizen_arrival_rate=0,
                     operating_capital_usd=7300, operating_farm=farm)
    settings = operating_settings(overrides | (scenario or {}),
                                  [dict(initial_debtors=0, initial_investors=1000,
                                        initial_retirees=0, initial_savers=0)])
    economy = OperatingEconomy(settings)
    economy.firms = tuple(SimpleNamespace(address=name) for name in ("small", "medium", "large"))
    economy.citizen, economy.mid_term, economy.savings = (
        SimpleNamespace(address=name) for name in ("citizens", "reserve", "savings"))
    buck = dict(small=6_000_000, medium=15_000_000, large=20_000_000,
                citizens=1_000_000_000, reserve=1_000_000_000, savings=0)
    usdc = dict.fromkeys(buck, 0)
    receipts = []

    def mint(address, amount):
        def settle():
            usdc[address] += amount
        return settle

    def transfer(_, sender, recipient, requested, tag):
        sender, recipient = sender.address, recipient.address
        delivered = min(buck[sender], requested)
        buck[sender] -= delivered
        buck[recipient] += delivered
        receipts.append((sender, recipient, tag, requested, delivered))
        return delivered

    def reserve(_, wallet, target):
        if reserve_orders is not None:
            reserve_orders.append((day, wallet.address, target))

    world = SimpleNamespace(
        chain=SimpleNamespace(send=lambda transaction, tag: transaction()),
        usdc=SimpleNamespace(functions=SimpleNamespace(
            mint=mint, balanceOf=lambda address: SimpleNamespace(call=lambda: usdc[address]))))
    economy._balance = lambda _, wallet: buck[wallet.address]
    economy._transfer = transfer
    economy._reserve = reserve
    economy._invest = lambda *_: None
    economy._fund(world, settings.opening_usdc, "test-opening")
    assert usdc["large"] == settings.opening_usdc // 10
    last_day = settings.start_day + 27
    for day in range(settings.start_day, last_day + 1):
        economy.act(world, None, day, 0, None)
        if frames is not None:
            frames.append(economy.frame(world, day))
    frame = frames[-1] if frames is not None else economy.frame(world, last_day)
    for name, firm in zip(("small", "medium", "large"), frame["business_cohorts"], strict=True):
        assert firm["buck"] == str(buck[name])
        assert firm["usdc"] == str(usdc[name])
        for label, tag, match_sender in (
            ("payroll_buck", "payroll", True), ("spending_buck", "spending", False),
            ("supplier_paid_buck", "supplier", True), ("supplier_received_buck", "supplier", False),
        ):
            assert firm[label] == str(sum(
                delivered for sender, recipient, kind, _, delivered in receipts
                if kind == tag and (sender if match_sender else recipient) == name))
        payroll = [(requested, delivered) for sender, _, tag, requested, delivered in receipts
                   if tag == "payroll" and sender == name]
        requested, delivered = payroll[-1] if payroll else (0, 0)
        assert firm["payroll_arrears_buck"] == str(requested - delivered)
    if trace is not None:
        trace.extend(list(row) for row in receipts)
    return frame


def test_example_farm_uses_the_large_wallet_and_reconciled_settlements():
    baseline = operating_frame("false")
    farm = operating_frame(True)
    cohorts = farm["business_cohorts"]
    assert cohorts[-1]["label"] == "Example farm"
    assert cohorts[-1]["businesses"] == 1
    assert cohorts[-1]["reserve_days"] == 56
    assert int(farm["payroll_arrears_buck"]) > 0
    assert int(farm["spending_buck"]) > 0
    for key in ("supplier_accrual_buck", "supplier_arrears_buck"):
        assert key not in farm
        assert key not in farm["daily_flows"]
        assert all(key not in firm for firm in cohorts)
    for key, aggregate in (
        ("buck", "business_buck"), ("payroll_buck", "payroll_buck"),
        ("payroll_arrears_buck", "payroll_arrears_buck"), ("spending_buck", "spending_buck"),
        ("supplier_paid_buck", "supplier_buck"), ("supplier_received_buck", "supplier_buck"),
    ):
        assert sum(int(firm[key]) for firm in cohorts) == int(farm[aggregate])
    assert baseline["business_cohorts"][-1]["label"] == "Large businesses"
    assert baseline["business_cohorts"][-1]["businesses"] == 4
    farm["businesses"] = baseline["businesses"]
    cohorts[-1].update(label="Large businesses", businesses=4)
    assert farm == baseline


ROOT = Path(__file__).resolve().parents[2]
REQUIRES_JS = pytest.mark.skipif(not shutil.which("node") or not (ROOT / "core/js/node_modules/viem").exists(),
                                 reason="requires the JS simulation dependencies")


def javascript_operating_frame(scenario=None, *, daily=False):
    # Equal balances isolate the decisions from EVM pool and deployment differences.
    probe = """
    import { readFileSync } from "node:fs";
    import { operatingFrame } from "./core/js/test/business-settlements.js";
    const { scenario, daily } = JSON.parse(readFileSync(0, "utf8"));
    const trace = [];
    const frames = daily ? [] : undefined;
    const frame = await operatingFrame(true, trace, { scenario, frames });
    console.log(JSON.stringify({ trace, frame, frames }));
    """
    result = subprocess.run(["node", "--input-type=module", "-e", probe], cwd=ROOT, capture_output=True,
                            text=True, input=json.dumps(dict(scenario=scenario or {}, daily=daily)))
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


@REQUIRES_JS
def test_business_transfers_match_javascript():
    js = javascript_operating_frame()
    trace = []
    frame = operating_frame(True, trace)
    assert trace == js["trace"]
    assert frame == js["frame"]


@REQUIRES_JS
@pytest.mark.parametrize(("start", "end", "days", "sampled_basis_points", "arrival_rate", "start_day", "mid_days"), [
    pytest.param(2.03, 10.08, 18, {0: 203, 1: 247, 17: 963, 18: 1008, 27: 1008}, 182.625, 5, 8, id="increasing"),
    pytest.param(10.01, 0, 3, {0: 1001, 1: 667, 2: 333, 3: 0, 27: 0}, 0, 0, 3, id="declining"),
    pytest.param(8.07, 8.07, 14, {0: 807, 1: 807, 14: 807, 27: 807}, 0, 0, 7, id="fixed"),
    pytest.param(9.24, 8.07, 0, {0: 807, 1: 807, 27: 807}, 0, 0, 0, id="immediate"),
    pytest.param(0, 0, 0, {0: 0, 1: 0, 27: 0}, 0, 0, 0, id="zero"),
])
def test_income_operating_policy_matches_javascript(start, end, days, sampled_basis_points, arrival_rate, start_day,
                                                    mid_days):
    scenario = dict(operating_income_usd=37500, operating_adoption_start_pct=start,
                    operating_adoption_end_pct=end, operating_adoption_days=days,
                    operating_short_days=12, operating_mid_days=mid_days, operating_business_days=19,
                    citizen_arrival_rate=arrival_rate, operating_start_day=start_day)
    trace, frames = [], []
    closing = operating_frame(True, trace, scenario=scenario, frames=frames)
    assert dict(trace=trace, frame=closing, frames=frames) == javascript_operating_frame(scenario, daily=True)
    assert {day: frames[day]["adoption_bp"] for day in sampled_basis_points} == sampled_basis_points

    assert frames[0]["daily_flows"]["opening_usdc"] == "7300000000"
    for elapsed, frame in enumerate(frames):
        assert frame["arrived_citizens"] == (elapsed // 2 if arrival_rate else 0)
        assert int(frame["entrant_usdc"]) == frame["arrived_citizens"] * 730_000
        assert frame["opening_usdc"] == "7300000000"
        assert int(frame["annual_payroll_buck"]) == frame["citizens"] * 37500 * frame["adoption_bp"] * 100
        spending = int(frame["citizen_daily_spending_target_buck"])
        assert int(frame["citizen_short_target_buck"]) == 12 * spending
        assert int(frame["citizen_mid_target_buck"]) == mid_days * spending
        assert all(firm["reserve_days"] == 19 for firm in frame["business_cohorts"])
        assert int(frame["liquid_target_buck"]) == (12 + mid_days) * spending + int(frame["business_target_buck"])
        assert int(frame["payroll_accrual_buck"]) == int(frame["payroll_buck"]) + int(frame["payroll_accrued_unpaid_buck"])

    if start and not end:
        # The ramp reaches zero before the first payday. The wages still come due on day 6.
        assert frames[3]["liquid_target_buck"] == "0"
        assert int(frames[3]["payroll_accrued_unpaid_buck"]) > 0
        assert frames[6]["daily_flows"]["payroll_accrual_buck"] == "0"
        small = frames[6]["business_cohorts"][0]
        assert int(small["payroll_buck"]) + int(small["payroll_arrears_buck"]) > 0
    if not start and not end:
        assert closing["liquid_target_buck"] == "0"
        assert all(requested == delivered == 0 for _, _, _, requested, delivered in trace)


@REQUIRES_JS
@pytest.mark.parametrize("short_delivery", [False, True], ids=["balanced", "arrears-and-retry"])
def test_income_supplier_invoices_reconcile_and_retry_delivered_shortfalls(short_delivery):
    scenario = dict(operating_income_usd=37500 if short_delivery else 10,
                    operating_adoption_start_pct=0.01,
                    operating_adoption_end_pct=0 if short_delivery else 0.01,
                    operating_adoption_days=1)
    trace, frames, reserves = [], [], []
    closing = operating_frame(True, trace, frames=frames, scenario=scenario, reserve_orders=reserves)
    assert dict(trace=trace, frame=closing, frames=frames) == javascript_operating_frame(scenario, daily=True)

    # Each firm has one daily supplier order. The invoice excludes past shortfalls.
    names = ("small", "medium", "large")
    orders = [row for row in trace if row[2] == "supplier"]
    assert len(orders) == len(names) * len(frames)
    arrears = dict.fromkeys(names, 0)
    accrued = 0
    for day, frame in enumerate(frames):
        wages = int(frame["daily_flows"]["payroll_accrual_buck"])
        invoice = wages // 6
        accrued += 3 * invoice
        assert int(frame["daily_flows"]["supplier_accrual_buck"]) == 3 * invoice
        assert int(frame["supplier_accrual_buck"]) == accrued
        assert int(frame["business_target_buck"]) == 27 * (wages + 3 * invoice)
        for i, (name, firm) in enumerate(zip(names, frame["business_cohorts"], strict=True)):
            payer, vendor, _, requested, delivered = orders[3 * day + i]
            assert (payer, vendor) == (name, names[(i + 1) % len(names)])
            assert requested == arrears[name] + invoice
            assert 0 <= delivered <= requested
            arrears[name] = requested - delivered
            assert int(firm["daily_flows"]["supplier_accrual_buck"]) == invoice
            assert int(firm["supplier_accrual_buck"]) == accrued // 3
            assert int(firm["supplier_arrears_buck"]) == arrears[name]
            assert int(firm["supplier_paid_buck"]) + arrears[name] == accrued // 3
            if not short_delivery:
                assert firm["supplier_paid_buck"] == firm["supplier_received_buck"]
                assert arrears[name] == 0
        assert int(frame["supplier_arrears_buck"]) == sum(arrears.values())
        assert int(frame["supplier_buck"]) + sum(arrears.values()) == accrued

    payroll_periods = dict(small=7, medium=14, large=28)
    day_by_payer = dict.fromkeys(names, 0)
    for i, (payer, _, kind, _, _) in enumerate(trace):
        if kind != "supplier":
            continue
        day_by_payer[payer] += 1
        if day_by_payer[payer] % payroll_periods[payer] == 0:
            assert trace[i - 1][:3] == [payer, "citizens", "payroll"]

    if short_delivery:
        outstanding = int(frames[0]["business_cohorts"][0]["supplier_arrears_buck"])
        assert outstanding > 0
        assert frames[1]["adoption_bp"] == 0
        assert frames[1]["daily_flows"]["supplier_accrual_buck"] == "0"
        assert (1, "small", int(frames[0]["annual_payroll_buck"]) * 4000 // (7500 * 365) + outstanding) in reserves
        assert orders[3][3:] == [outstanding, outstanding]
        assert orders[6][3:] == [0, 0]
        assert frames[1]["supplier_arrears_buck"] == "0"
    else:
        assert accrued > 0
