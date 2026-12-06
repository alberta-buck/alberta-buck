"""Funded citizen and business cohorts around the canonical household economy."""

from dataclasses import dataclass
import math

from buck_core import NetBasketOps, TransactionReverted, observe_net_market
from buck_core.net_world import Q, net_transfer_value
from buck_core.session import Expect

from alberta_buck.sim import identity
from alberta_buck.sim.agents import Agent
from alberta_buck.sim.gauge import buck_usd6


USD = 10**6
BP = 10_000
CITIZENS_PER_HOUSEHOLD = 10
CAPITAL_PER_CITIZEN = 50 * USD
BUSINESSES = (
    # Label, capital share in bp, pay days, reserve days, people per firm
    ("Small businesses", 4000, 7, 21, 8),
    ("Medium businesses", 2500, 14, 35, 50),
    ("Large businesses", 1000, 28, 56, 250),
)
BUSINESS_BP = sum(share for _, share, *_ in BUSINESSES)
CITIZEN_BP = BP - BUSINESS_BP


@dataclass(frozen=True)
class OperatingSettings:
    initial_citizens: int
    annual_micros: int
    opening_usdc: int
    start_day: int


def operating_settings(settings, populations):
    """Resolve the opt-in schedule from configured opening households and base arrival rates."""
    per_household = settings.get("citizens_per_household", 0)
    if type(per_household) is not int or not 0 <= per_household <= 100_000:
        raise ValueError("scenario.citizens_per_household must be a whole number from 0 to 100,000")
    annual = settings.get("citizen_arrival_rate")
    if annual in (None, ""):
        annual = CITIZENS_PER_HOUSEHOLD * sum(
            pop["debtor_rate"] + pop["investor_rate"] for pop in populations) if per_household else 0
    annual = float(annual)
    if not math.isfinite(annual) or not 0 <= annual <= 10_000_000:
        raise ValueError("scenario.citizen_arrival_rate must be between 0 and 10,000,000 per year")
    annual_micros = math.floor(annual * USD + 0.5)
    if not per_household and not annual_micros:
        return None
    if int(settings.get("day_step", 1)) != 1:
        raise ValueError("the operating economy requires scenario.day_step=1 for daily settlements")
    start_day = settings.get("operating_start_day", 0)
    if type(start_day) is not int or start_day < 0:
        raise ValueError("scenario.operating_start_day must be a nonnegative integer")
    opening = per_household * sum(pop[key] for pop in populations
                                  for key in ("initial_debtors", "initial_investors", "initial_retirees"))
    capital = settings.get("operating_capital_usd")
    if capital in (None, ""):
        capital = opening * CAPITAL_PER_CITIZEN
    else:
        capital = float(capital)
        if not math.isfinite(capital) or not 1 <= capital <= 100_000_000:
            raise ValueError("scenario.operating_capital_usd must be between 1 and 100,000,000 USD")
        capital = math.floor(capital * USD + 0.5)
    return OperatingSettings(opening, annual_micros, capital, start_day)


class OperatingEconomy(Agent):
    """Six Ordinary accounts settle actual BUCK for a scalable operating population."""

    is_eoa = False

    def __init__(self, settings):
        super().__init__(0)
        self.settings = settings
        self.arrived = 0
        self.pending_savings = 0
        self.receipts = []
        self.flows = dict(entrant_usdc=0, bought_usdc=0, sold_usdc=0, payroll_buck=0, spending_buck=0,
                          supplier_buck=0, reserve_release_buck=0, savings_transfer_buck=0,
                          basket_buck=0, basket_usdc=0)
        self.prior_flows = self.flows.copy()

    @property
    def capital(self):
        return self.settings.opening_usdc + self.flows["entrant_usdc"]

    @property
    def daily_spending(self):
        return self.capital * CITIZEN_BP // (100 * BP)

    def setup(self, d, scenario, rng):
        self.firms = tuple(self._wallet(d, f"business:{i}") for i in range(len(BUSINESSES)))
        self.citizen = self._wallet(d, "citizens")
        self.mid_term = self._wallet(d, "citizen-reserve")
        self.savings = self._wallet(d, "savings", trading=False)
        self._fund(d, self.settings.opening_usdc, "opening-capital")

    @staticmethod
    def _exec(d, owner, target, method, args, tag, *, expect=Expect.OK):
        return d.chain.send(owner.functions.exec(target.address, target.encode_abi(method, args=args)),
                            expect=expect, tag=f"operating:{tag}")

    def _wallet(self, d, name, *, trading=True):
        owner = d.chain.deploy("SimLP", sol_file="SimLP", tag=f"operating:{name}")
        identity.bind_as_operator(d.chain, d.reg, owner.address, True, False)
        if trading:
            for target, args in ((d.usdc, [d.swap_guard.address, 2**256 - 1]),
                                 (d.buck, [d.permit2.address, 2**256 - 1]),
                                 (d.permit2, [d.buck.address, d.router.address, 2**160 - 1, 2**48 - 1])):
                self._exec(d, owner, target, "approve", args, "approve")
        return owner

    def _fund(self, d, capital, reason):
        firms = [capital * share // BP for _, share, *_ in BUSINESSES]
        citizens = capital - sum(firms)
        mid = citizens * 4000 // BP
        for wallet, amount in zip((*self.firms, self.mid_term, self.citizen),
                                  (*firms, mid, citizens - mid), strict=True):
            if amount:
                d.chain.send(d.usdc.functions.mint(wallet.address, amount), tag=f"operating:{reason}")

    def _admit(self, d, day):
        # Cumulative schedule in integer microcitizens per 365.25-day year.
        elapsed = day - self.settings.start_day
        due = elapsed * self.settings.annual_micros * 4 // (USD * 1461)
        if due <= self.arrived:
            return
        capital = (self.settings.opening_usdc * due // self.settings.initial_citizens
                   if self.settings.initial_citizens else CAPITAL_PER_CITIZEN * due)
        self._fund(d, capital - self.flows["entrant_usdc"], "entrant-capital")
        self.arrived = due
        self.flows["entrant_usdc"] = capital

    @staticmethod
    def _balance(d, wallet):
        return d.buck.functions.netBalanceOf(wallet.address).call()

    def _transfer(self, d, sender, recipient, requested, tag):
        # Leave one basis point in the sending account for execution-time demurrage.
        amount = min(requested, self._balance(d, sender) * 9999 // BP)
        if not amount:
            return 0
        receipt = self._exec(d, sender, d.buck, "transfer", [recipient.address, amount], tag)
        delivered = net_transfer_value(d.buck, receipt, sender.address, recipient.address)
        if delivered.count != 1 or delivered.nominal != amount:
            raise ValueError(f"operating {tag} transfer evidence mismatch")
        return delivered.net_scaled // Q

    def _reserve(self, d, wallet, target):
        buck = self._balance(d, wallet)
        if target <= buck <= target * 5 // 4 + 1:
            return
        market = d.net_market_ops
        quote = observe_net_market(d.chain, d.buck, d.usdc, d.pool_ub, d.fee_ub)
        try:
            if buck < target:
                cash = d.usdc.functions.balanceOf(wallet.address).call()
                amount = min(cash, quote.reserve_usdc // 400, (target - buck) * quote.price_num // quote.price_den)
                minimum = quote.buy_expected(amount) * 99 // 100
                if minimum:
                    result = market.buy_exact_input(wallet.address, d.pool_ub, amount, minimum, wallet.address)
                    self.flows["bought_usdc"] += result.paid
            else:
                amount = min(quote.reserve_buck // 400, (buck - target) * 9999 // BP)
                minimum = quote.sell_expected(amount) * 99 // 100
                if minimum:
                    result = market.sell_exact_input(wallet.address, d.pool_ub, amount, minimum, wallet.address, d.fee_ub)
                    self.flows["sold_usdc"] += result.received
        except TransactionReverted:
            # A confirmed refusal moves no funds. Unknown outcomes propagate to the runner.
            pass

    def _invest(self, d):
        amount = self._balance(d, self.savings)
        if amount < 10 * USD:
            return
        ops = NetBasketOps(d.chain, d.basket, d.buck, d.net_market_ops.execute, d.net_simulate)
        for _ in range(4):
            if amount <= USD:
                return
            self._exec(d, self.savings, d.buck, "approve", [d.basket.address, amount], "savings-approve")
            plan = ops.prepare_deposit(self.savings.address, amount, 1)
            try:
                result = ops.deposit(plan)
            except TransactionReverted:
                amount //= 2
                continue
            self.receipts.append(result.token_id)
            self.flows["basket_buck"] += result.received
            self.flows["basket_usdc"] += result.received * buck_usd6(d.chain, d.pool_ub, d.buck) // USD
            return

    def act(self, d, scenario, day, tick, ctr):
        if tick:
            return
        self.prior_flows = self.flows.copy()
        self._admit(d, day)
        if not self.capital:
            return
        wages = 0
        elapsed = day - self.settings.start_day
        for i, (_, share, pay_days, reserve_days, _) in enumerate(BUSINESSES):
            firm = self.firms[i]
            wage = self.capital * share // (BP * 365)
            invoice = self.capital * share // (BP * 730)
            self._reserve(d, firm, (wage + invoice) * reserve_days)
            if elapsed % pay_days == 0:
                wages += self._transfer(d, firm, self.citizen, wage * pay_days, "payroll")
            vendor = self.firms[(i + 1) % len(self.firms)]
            self.flows["supplier_buck"] += self._transfer(d, firm, vendor, invoice, "supplier")
        self.flows["payroll_buck"] += wages
        self.pending_savings += wages * 3 // 100
        spending = self.daily_spending
        short_target = spending * 14
        before = self._balance(d, self.citizen)
        draw = 0
        if before < short_target // 2:
            draw = self._transfer(d, self.mid_term, self.citizen, short_target - before, "reserve-release")
            self.flows["reserve_release_buck"] += draw
        for firm, (_, share, *_) in zip(self.firms, BUSINESSES, strict=True):
            self.flows["spending_buck"] += self._transfer(d, self.citizen, firm, spending * share // BUSINESS_BP,
                                                         "spending")
        held = self._balance(d, self.citizen)
        if held > short_target and self.pending_savings:
            saved = self._transfer(d, self.citizen, self.savings,
                                   min(held - short_target, self.pending_savings), "long-term-saving")
            self.pending_savings -= saved
            self.flows["savings_transfer_buck"] += saved
        self._reserve(d, self.citizen, short_target)
        if not draw:
            self._reserve(d, self.mid_term, spending * 45)
        if elapsed % 14 == 0:
            self._invest(d)

    def frame(self, d, day):
        wallets = (self.citizen, self.mid_term, self.savings, *self.firms)
        short, mid, savings, *firms = (self._balance(d, wallet) for wallet in wallets)
        cash = sum(d.usdc.functions.balanceOf(wallet.address).call() for wallet in wallets)
        population = self.settings.initial_citizens + self.arrived
        cohorts = []
        for buck, (label, share, _, reserve_days, people) in zip(firms, BUSINESSES, strict=True):
            divisor = BP * people
            cohorts.append(dict(label=label, businesses=(population * share + divisor - 1) // divisor,
                                buck=str(buck), reserve_days=reserve_days))
        daily = {key: str(value - self.prior_flows[key]) for key, value in self.flows.items()}
        daily["opening_usdc"] = str(self.settings.opening_usdc if day == self.settings.start_day else 0)
        return dict(citizens=population, initial_citizens=self.settings.initial_citizens, arrived_citizens=self.arrived,
                    businesses=sum(firm["businesses"] for firm in cohorts), opening_usdc=str(self.settings.opening_usdc),
                    citizen_buck=str(short + mid), citizen_short_buck=str(short), citizen_mid_buck=str(mid),
                    citizen_short_target_buck=str(self.daily_spending * 14),
                    citizen_mid_target_buck=str(self.daily_spending * 45), business_buck=str(sum(firms)),
                    liquid_operating_buck=str(short + mid + sum(firms)), pending_savings_buck=str(savings),
                    banked_usdc=str(cash), business_cohorts=cohorts, basket_receipts=len(self.receipts),
                    daily_flows=daily, **{key: str(value) for key, value in self.flows.items()})
