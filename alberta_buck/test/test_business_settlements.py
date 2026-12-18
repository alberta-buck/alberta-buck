"""Business frames reconcile with verified receipts and funded wallets."""

import json
from pathlib import Path
import shutil
import subprocess
from types import SimpleNamespace

import pytest

from alberta_buck.sim.operating_economy import OperatingEconomy, operating_settings


def operating_frame(farm, trace=None):
    settings = operating_settings(dict(citizens_per_household=10, citizen_arrival_rate=0,
                                       operating_capital_usd=7300, operating_farm=farm),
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

    world = SimpleNamespace(
        chain=SimpleNamespace(send=lambda transaction, tag: transaction()),
        usdc=SimpleNamespace(functions=SimpleNamespace(
            mint=mint, balanceOf=lambda address: SimpleNamespace(call=lambda: usdc[address]))))
    economy._balance = lambda _, wallet: buck[wallet.address]
    economy._transfer = transfer
    economy._reserve = lambda *_: None
    economy._invest = lambda *_: None
    economy._fund(world, settings.opening_usdc, "test-opening")
    assert usdc["large"] == settings.opening_usdc // 10
    for day in range(28):
        economy.act(world, None, day, 0, None)
    frame = economy.frame(world, 27)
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
        requested, delivered = payroll[-1]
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


@pytest.mark.skipif(not shutil.which("node") or not (ROOT / "core/js/node_modules/viem").exists(),
                    reason="requires the JS simulation dependencies")
def test_business_transfers_match_javascript():
    # Equal balances isolate the decisions from EVM pool and deployment differences.
    probe = """
    import { operatingFrame } from "./core/js/test/business-settlements.js";
    const trace = [];
    const frame = await operatingFrame(true, trace);
    console.log(JSON.stringify({ trace, frame }));
    """
    result = subprocess.run(["node", "--input-type=module", "-e", probe], cwd=ROOT, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    js = json.loads(result.stdout)
    trace = []
    frame = operating_frame(True, trace)
    assert trace == js["trace"]
    assert frame == js["frame"]
