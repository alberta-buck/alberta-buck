"""Finite external sales reconcile to confirmed USDC balance changes."""

from types import SimpleNamespace

import pytest
from buck_core import TransactionReverted

from alberta_buck.sim.operating_customers import OperatingCustomers


SHARES = [4000, 2500, 1000]


def fixture(payment=None):
    firms = tuple(SimpleNamespace(address=name) for name in ("small", "medium", "large"))
    balances = dict(customer=0, small=10, medium=20, large=30)
    funding, transfers = [], []

    def transfer(token, terms):
        assert token == "USDC"
        address, amount = terms

        def call():
            debit, credit = payment(address, amount) if payment else (amount, amount)
            transfers.append((address, amount))
            balances["customer"] -= debit
            balances[address] += credit
        return call

    customer = SimpleNamespace(address="customer", functions=SimpleNamespace(exec=transfer))

    def mint(address, amount):
        assert address == customer.address

        def call():
            funding.append(amount)
            balances[address] += amount
        return call

    def encode(method, *, args):
        assert method == "transfer"
        return args

    d = SimpleNamespace(
        usdc=SimpleNamespace(address="USDC", encode_abi=encode, functions=SimpleNamespace(
            mint=mint, balanceOf=lambda address: SimpleNamespace(call=lambda: balances[address]))),
        chain=SimpleNamespace(send=lambda call, tag: call()),
    )
    return d, customer, firms, balances, funding, transfers


def test_external_customers_spend_once_funded_usdc_on_exact_schedule():
    d, customer, firms, balances, funding, transfers = fixture()
    buyers = OperatingCustomers(10_003, 3)
    buyers.setup(d, customer)
    with pytest.raises(RuntimeError, match="already attempted"):
        buyers.setup(d, customer)
    assert funding == [10_003]

    for day, paid in enumerate((3334, 6668, 10_003, 10_003)):
        buyers.act(d, firms, SHARES, day)
        assert buyers.paid == paid
        assert buyers.remaining == balances["customer"]
    assert buyers.receipts == [5334, 3333, 1336]
    assert balances == dict(customer=0, small=5344, medium=3353, large=1366)
    assert len(transfers) == 9
    assert funding == [10_003]


def test_external_customers_retry_only_unfilled_legs_after_confirmed_revert():
    reject = True

    def payment(address, amount):
        nonlocal reject
        if address == "medium" and reject:
            reject = False
            raise TransactionReverted("transfer", "test revert", {"status": 0})
        return amount, amount

    d, customer, firms, _, _, transfers = fixture(payment)
    buyers = OperatingCustomers(3334, 1)
    buyers.setup(d, customer)
    with pytest.raises(TransactionReverted):
        buyers.act(d, firms, SHARES, 0)
    assert buyers.paid == 1778
    buyers.act(d, firms, SHARES, 0)
    assert buyers.receipts == [1778, 1111, 445]
    assert [address for address, _ in transfers] == ["small", "medium", "large"]


@pytest.mark.parametrize("side", (0, 1), ids=("customer", "firm"))
def test_external_customers_halt_on_a_balance_mismatch(side):
    def payment(_address, amount):
        values = [amount, amount]
        values[side] -= 1
        return values

    d, customer, firms, _, _, transfers = fixture(payment)
    buyers = OperatingCustomers(3334, 1)
    buyers.setup(d, customer)
    with pytest.raises(RuntimeError, match="transfer balance mismatch"):
        buyers.act(d, firms, SHARES, 0)
    assert buyers.paid == 0
    with pytest.raises(RuntimeError, match="not ready"):
        buyers.act(d, firms, SHARES, 0)
    assert len(transfers) == 1
