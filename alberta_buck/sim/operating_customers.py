"""Scheduled USDC sales from a separate, finitely funded customer wallet."""

from buck_core import TransactionReverted


class OperatingCustomers:
    def __init__(self, budget_usdc, days):
        if type(budget_usdc) is not int or budget_usdc < 0 or type(days) is not int or days < 1:
            raise ValueError("Invalid external customer budget or duration")
        self.budget_usdc = budget_usdc
        self.days = days
        self.receipts = []
        self._wallet = None
        self._ready = False
        self._unverified = False
        self._firms = None
        self._targets = []
        self._scheduled = 0

    @property
    def paid(self):
        return sum(self.receipts)

    @property
    def remaining(self):
        return self.budget_usdc - self.paid

    def setup(self, d, wallet):
        if self._wallet is not None:
            raise RuntimeError("External customer setup already attempted")
        self._wallet = wallet
        if self._balance(d, wallet) != 0:
            raise RuntimeError("External customer wallet is already funded")
        if self.budget_usdc:
            d.chain.send(d.usdc.functions.mint(wallet.address, self.budget_usdc), tag="operating:customer-funding")
        if self._balance(d, wallet) != self.budget_usdc:
            raise RuntimeError("External customer funding mismatch")
        self._ready = True

    def act(self, d, firms, shares, elapsed):
        if not self._ready or self._unverified:
            raise RuntimeError("External customer is not ready to spend")
        if (type(elapsed) is not int or elapsed < 0 or not firms or len(firms) != len(shares)
                or any(type(share) is not int or share <= 0 for share in shares)):
            raise ValueError("Invalid external customer settlement terms")
        addresses = tuple(firm.address.lower() for firm in firms)
        if len(set(addresses)) != len(addresses) or self._wallet.address.lower() in addresses:
            raise ValueError("External customer requires distinct recipient wallets")
        if self._firms is None:
            self._firms = addresses
            self._targets = [0] * len(firms)
            self.receipts = [0] * len(firms)
        elif self._firms != addresses:
            raise ValueError("External customer recipients changed")

        due = self.budget_usdc * min(elapsed + 1, self.days) // self.days
        delta = due - self._scheduled
        if delta < 0:
            raise ValueError("External customer settlement moved backwards")
        if delta:
            total_share = sum(shares)
            remainder = delta
            for i, share in enumerate(shares):
                amount = remainder if i == len(shares) - 1 else delta * share // total_share
                self._targets[i] += amount
                remainder -= amount
            self._scheduled = due

        for i, firm in enumerate(firms):
            unpaid = self._targets[i] - self.receipts[i]
            if unpaid:
                self._pay(d, firm, unpaid, i)

    @staticmethod
    def _balance(d, wallet):
        return d.usdc.functions.balanceOf(wallet.address).call()

    def _pay(self, d, firm, amount, i):
        before, firm_before = self._balance(d, self._wallet), self._balance(d, firm)
        if before != self.remaining:
            raise RuntimeError("External customer budget balance mismatch")
        call = self._wallet.functions.exec(d.usdc.address, d.usdc.encode_abi("transfer", args=[firm.address, amount]))

        # Only a confirmed revert can be retried before the outcome is reconciled.
        self._unverified = True
        try:
            d.chain.send(call, tag="operating:customer-purchase")
        except TransactionReverted:
            self._unverified = False
            raise
        after, firm_after = self._balance(d, self._wallet), self._balance(d, firm)
        if before - after != amount or firm_after - firm_before != amount:
            raise RuntimeError("External customer transfer balance mismatch")
        self.receipts[i] += amount
        self._unverified = False
