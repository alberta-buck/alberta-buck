"""Complementary payroll, consumer purchases and home improvements funded by existing USDC."""

from dataclasses import dataclass

from buck_core import TransactionReverted
from buck_core.session import _txhex


def _spending_share(amount):
    return amount * 9 // 10


def _allocate(amount, shares):
    weight = sum(shares)
    remaining = amount
    for i, share in enumerate(shares):
        portion = remaining if i == len(shares) - 1 else amount * share // weight
        remaining -= portion
        yield portion


@dataclass
class FirmUsdcFlows:
    due: int = 0
    payroll: int = 0
    spending_due: int = 0
    spending: int = 0
    payroll_misses: int = 0
    spending_misses: int = 0
    improvements: int = 0


@dataclass
class SettlementDay:
    elapsed: int
    payroll_due: int
    phase: str = "payroll"
    next_firm: int = 0
    improvement_budget: int = 0
    improvement_reserve: int = 0
    improvements_due: tuple[int, ...] = ()


class OperatingUsdcFlows:
    def __init__(self, improvement_pct=0):
        if type(improvement_pct) is not int or not 0 <= improvement_pct <= 100:
            raise ValueError("USDC home improvement percentage must be a whole number from 0 to 100")
        self._improvement_pct = improvement_pct
        self._improvements = 0
        self._firms = []
        self._terms = None
        self._day = None
        self._pending = None

    @property
    def reserved_cash(self):
        return sum(firm.payroll - firm.spending for firm in self._firms) - self._improvements

    def act(self, d, firms, citizen, shares, payroll_due, elapsed):
        if (type(elapsed) is not int or elapsed < 0 or type(payroll_due) is not int or payroll_due < 0
                or not firms or len(firms) != len(shares) or any(type(share) is not int or share <= 0 for share in shares)):
            raise ValueError("Invalid USDC settlement terms")
        addresses = tuple(wallet.address.lower() for wallet in (*firms, citizen))
        if len(set(addresses)) != len(addresses):
            raise ValueError("USDC settlement requires distinct wallets")
        terms = (addresses, tuple(shares))
        if self._terms is not None and self._terms != terms:
            raise ValueError("USDC settlement wallets or shares changed")
        if self._terms is None:
            self._terms = terms
            self._firms = [FirmUsdcFlows() for _ in firms]
        day = self._day
        if day is not None and (elapsed < day.elapsed or (elapsed == day.elapsed and payroll_due != day.payroll_due)
                                or (elapsed > day.elapsed and day.phase != "complete")):
            raise ValueError("USDC settlement day changed before completion or moved backwards")
        if day is None or day.elapsed != elapsed:
            self._day = day = SettlementDay(elapsed, payroll_due)
            if self._improvement_pct and elapsed > 0 and elapsed % 30 == 0:
                # Earmark only earnings retained before today's payroll.
                prior_payroll = sum(firm.payroll for firm in self._firms)
                retained = prior_payroll - _spending_share(prior_payroll)
                day.improvement_budget = retained * self._improvement_pct // 100 - self._improvements
            for firm, amount in zip(self._firms, _allocate(payroll_due, shares), strict=True):
                firm.due += amount

        if day.phase == "payroll":
            while day.next_firm < len(firms):
                i = day.next_firm
                firm = self._firms[i]
                due = firm.due - firm.payroll
                paid = self._pay(d, firms[i], citizen, due)
                firm.payroll += paid
                firm.payroll_misses += paid < due
                day.next_firm += 1
            earned = _spending_share(sum(firm.payroll for firm in self._firms)) - sum(firm.spending_due for firm in self._firms)
            for firm, amount in zip(self._firms, _allocate(earned, shares), strict=True):
                firm.spending_due += amount
            day.phase, day.next_firm = "spending", 0
        if day.phase == "spending":
            payroll = sum(firm.payroll for firm in self._firms)
            saved = payroll - _spending_share(payroll) - self._improvements
            while day.next_firm < len(firms):
                i = day.next_firm
                firm = self._firms[i]
                due = firm.spending_due - firm.spending
                paid = self._pay(d, citizen, firms[i], due, saved)
                firm.spending += paid
                firm.spending_misses += paid < due
                day.next_firm += 1
            if day.improvement_budget > 0:
                # Set aside unpaid regular bills and all savings outside this month's budget.
                day.improvement_reserve = self.reserved_cash - day.improvement_budget
                day.improvements_due = tuple(_allocate(day.improvement_budget, shares))
                day.phase, day.next_firm = "improvements", 0
            else:
                day.phase = "complete"
        if day.phase == "improvements":
            while day.next_firm < len(firms):
                i = day.next_firm
                paid = self._pay(d, citizen, firms[i], day.improvements_due[i], day.improvement_reserve)
                self._firms[i].improvements += paid
                self._improvements += paid
                day.next_firm += 1
            day.phase = "complete"

    def _pay(self, d, sender, recipient, due, reserved=0):
        ops = d.net_settlement_ops
        if self._pending is not None:
            amount, tx_hash = self._pending
            if not tx_hash:
                raise RuntimeError("USDC settlement outcome is unknown and its hash is unavailable")
            receipt = d.w3.eth.get_transaction_receipt(tx_hash)
            if _txhex(receipt.get("transactionHash")).lower() != tx_hash.lower():
                raise ValueError("USDC settlement receipt hash mismatch")
            reverted = receipt.get("status") == 0
            if not reverted:
                ops.payment_from_receipt(sender.address, recipient.address, amount, receipt, expected_hash=tx_hash)
            self._pending = None
            return 0 if reverted else amount
        if not due:
            return 0
        balance = d.usdc.functions.balanceOf(sender.address).call()
        amount = min(due, balance - reserved)
        if amount <= 0:
            return 0
        self._pending = (amount, None)
        try:
            ops.pay_exact(sender.address, recipient.address, amount)
        except Exception as exc:
            tx_hash = getattr(exc, "transaction_hash", None)
            if isinstance(exc, TransactionReverted) and exc.receipt.get("status") == 0 and tx_hash:
                self._pending = None
                return 0
            self._pending = (amount, tx_hash)
            raise
        self._pending = None
        return amount

    def frame(self):
        payroll_due = sum(firm.due for firm in self._firms)
        payroll = sum(firm.payroll for firm in self._firms)
        planned = _spending_share(payroll_due)
        spending = sum(firm.spending for firm in self._firms)
        improvement = dict(improvements_usdc=str(self._improvements)) if self._improvement_pct else {}
        return dict(payroll_due_usdc=str(payroll_due), payroll_usdc=str(payroll),
                    payroll_arrears_usdc=str(payroll_due - payroll), payroll_misses=sum(firm.payroll_misses for firm in self._firms),
                    planned_spending_usdc=str(planned), spending_usdc=str(spending),
                    spending_arrears_usdc=str(sum(firm.spending_due for firm in self._firms) - spending),
                    spending_gap_usdc=str(planned - spending), spending_misses=sum(firm.spending_misses for firm in self._firms),
                    saved_usdc=str(payroll - _spending_share(payroll) - self._improvements),
                    firms=[dict(payroll_due_usdc=str(firm.due), payroll_usdc=str(firm.payroll),
                                payroll_arrears_usdc=str(firm.due - firm.payroll), payroll_misses=firm.payroll_misses,
                                spending_usdc=str(firm.spending), spending_arrears_usdc=str(firm.spending_due - firm.spending),
                                spending_misses=firm.spending_misses,
                                **(dict(improvements_usdc=str(firm.improvements)) if self._improvement_pct else {}))
                           for firm in self._firms], **improvement)
