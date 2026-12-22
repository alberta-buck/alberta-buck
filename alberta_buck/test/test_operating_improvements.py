"""Receipt-backed home improvement spending across the paired simulator fixture."""

import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from buck_core.session import TransactionReceiptPending
from alberta_buck.sim.operating_usdc import OperatingUsdcFlows


def test_prior_retained_payroll_funds_home_improvements_with_exact_receipt_reconciliation():
    path = Path(__file__).resolve().parents[2] / "test/vectors/operating-improvements.json"
    vector = json.loads(path.read_text(encoding="utf-8"))
    firms = [SimpleNamespace(address=name) for name in ("first", "second")]
    citizen = SimpleNamespace(address="citizen")
    wallets = [*firms, citizen]
    balances = dict(zip((wallet.address for wallet in wallets), vector["opening_balances"], strict=True))
    tx_hash = "0x01"
    pending_after, receipt = 0, None

    def transfer(sender, recipient, amount):
        assert 0 < amount <= balances[sender]
        balances[sender] -= amount
        balances[recipient] += amount

    def pay_exact(sender, recipient, amount):
        nonlocal pending_after, receipt
        transfer(sender, recipient, amount)
        if sender == citizen.address:
            pending_after -= 1
            if pending_after == 0:
                receipt = dict(transactionHash=tx_hash, status=1, evidence=(sender, recipient, amount))
                raise TransactionReceiptPending(tx_hash)

    def get_receipt(requested):
        assert requested == tx_hash
        return receipt

    def payment_from_receipt(sender, recipient, amount, result, *, expected_hash):
        assert result is receipt
        assert expected_hash == tx_hash
        assert result["evidence"] == (sender, recipient, amount)

    world = SimpleNamespace(
        usdc=SimpleNamespace(functions=SimpleNamespace(balanceOf=lambda address: SimpleNamespace(call=lambda: balances[address]))),
        w3=SimpleNamespace(eth=SimpleNamespace(get_transaction_receipt=get_receipt)),
        net_settlement_ops=SimpleNamespace(pay_exact=pay_exact, payment_from_receipt=payment_from_receipt),
    )
    flows = OperatingUsdcFlows(vector["improvement_pct"])
    for row in vector["days"]:
        pending_after = row.get("pending_after_citizen_payment", 0)
        if row.get("prior_cash_draw"):
            transfer(citizen.address, firms[0].address, row["prior_cash_draw"])
        args = (world, firms, citizen, vector["business_shares"], row["payroll"], row["day"])
        if pending_after:
            with pytest.raises(TransactionReceiptPending):
                flows.act(*args)
            assert flows.frame()["improvements_usdc"] == "0"
        flows.act(*args)
        flows.act(*args)
        frame = flows.frame()
        assert [balances[wallet.address] for wallet in wallets] == row["balances"]
        assert [int(firm["improvements_usdc"]) for firm in frame["firms"]] == row["improvements"]
        assert int(frame["improvements_usdc"]) == sum(row["improvements"])
        assert int(frame["spending_usdc"]) == row["ordinary_spending"]
        assert int(frame["saved_usdc"]) == row["saved"]
        arrears = row.get("ordinary_arrears", 0)
        assert int(frame["spending_arrears_usdc"]) == arrears
        assert flows.reserved_cash == row["saved"] + arrears
