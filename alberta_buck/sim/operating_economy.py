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
CAPITAL_PER_CITIZEN = 50 * USD
BUSINESSES = (
    # Label, capital share in bp, pay days, reserve days, people per firm
    ("Small businesses", 4000, 7, 21, 8),
    ("Medium businesses", 2500, 14, 35, 50),
    ("Large businesses", 1000, 28, 56, 250),
)
BUSINESS_BP = sum(share for _, share, *_ in BUSINESSES)
# Pilot assumptions: 90% of wages for spending, 7% for mid-term reserves,
# and 3% for long-term savings. Funded working cash bridges gaps between paydays.
SPENDING_BP = 9000
MID_REFILL_BP = 700
LONG_SAVING_BP = 300
MAX_PAY_DAYS = max(pay_days for _, _, pay_days, _, _ in BUSINESSES)


@dataclass(frozen=True)
class OperatingSettings:
    initial_citizens: int
    annual_micros: int
    opening_usdc: int
    start_day: int
    reserve_currency: str = "BUCK"


def operating_settings(settings, populations):
    """Resolve the opt-in schedule from configured opening households and base arrival rates."""
    per_household = settings.get("citizens_per_household", 0)
    if type(per_household) is not int or not 0 <= per_household <= 100_000:
        raise ValueError("scenario.citizens_per_household must be a whole number from 0 to 100,000")
    annual = settings.get("citizen_arrival_rate")
    if annual in (None, ""):
        annual = per_household * sum(pop["debtor_rate"] + pop["investor_rate"] for pop in populations)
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
    reserve = settings.get("operating_reserve_currency", "BUCK")
    if reserve not in ("BUCK", "USDC"):
        raise ValueError("scenario.operating_reserve_currency must be BUCK or USDC")
    return OperatingSettings(opening, annual_micros, capital, start_day, reserve)


class OperatingEconomy(Agent):
    """Six Ordinary accounts settle actual BUCK for a scalable operating population."""

    is_eoa = False

    def __init__(self, settings):
        super().__init__(0)
        self.settings = settings
        self.arrived = 0
        self.earned_spending_budget = 0
        self.wages_due = [0] * len(BUSINESSES)
        self.wage_arrears = [0] * len(BUSINESSES)
        self.receipts = []
        self.flows = dict(entrant_usdc=0, bought_usdc=0, sold_usdc=0, payroll_buck=0, spending_buck=0,
                          payroll_accrual_buck=0,
                          planned_spending_buck=0, spending_gap_buck=0, funded_cash_spent_buck=0,
                          reserve_funded_spending_buck=0, supplier_buck=0,
                          reserve_release_buck=0, reserve_refill_buck=0, savings_transfer_buck=0,
                          basket_buck=0, basket_usdc=0)
        self.prior_flows = self.flows.copy()

    @property
    def capital(self):
        return self.settings.opening_usdc + self.flows["entrant_usdc"]

    @property
    def daily_spending(self):
        return self._planned_spending(self.capital)

    @staticmethod
    def _planned_spending(capital):
        wages = sum(capital * share // (365 * BP) for _, share, *_ in BUSINESSES)
        return wages * SPENDING_BP // BP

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
        if not requested:
            return 0
        if self.settings.reserve_currency == "USDC" and self._balance(d, sender) < requested * BP // 9999 + 1:
            # Pay through the same BUCK market from funded cash; allow for fill costs.
            self._reserve(d, sender, requested * 101 // 100 + 2)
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
            self.wages_due[i] += wage
            self.flows["payroll_accrual_buck"] += wage
            if self.settings.reserve_currency == "BUCK":
                self._reserve(d, firm, (wage + invoice) * reserve_days + self.wage_arrears[i])
            if (elapsed + 1) % pay_days == 0:
                paid = self._transfer(d, firm, self.citizen, self.wages_due[i], "payroll")
                wages += paid
                self.wages_due[i] -= paid
                self.wage_arrears[i] = self.wages_due[i]
            vendor = self.firms[(i + 1) % len(self.firms)]
            self.flows["supplier_buck"] += self._transfer(d, firm, vendor, invoice, "supplier")
        self.flows["payroll_buck"] += wages
        spending = self.daily_spending
        if elapsed == 0 and self.settings.reserve_currency == "BUCK":
            self._reserve(d, self.citizen, spending * 14)
            self._reserve(d, self.mid_term, spending * 45)
        self._citizen_budget(d, spending, wages)
        if self.settings.reserve_currency == "BUCK":
            self._reserve(d, self.citizen, spending * 14)
            self._reserve(d, self.mid_term, spending * 45)
        else:
            for wallet in (*self.firms, self.citizen, self.mid_term):
                self._reserve(d, wallet, 0)
        if elapsed % 14 == 0:
            self._invest(d)

    def _operating_balance(self, d, wallet):
        buck = self._balance(d, wallet)
        if self.settings.reserve_currency == "BUCK":
            return buck
        price = buck_usd6(d.chain, d.pool_ub, d.buck)
        cash = d.usdc.functions.balanceOf(wallet.address).call()
        return buck + (cash * USD // price if price else 0)

    def _citizen_budget(self, d, spending, wages):
        earned = wages * SPENDING_BP // BP
        self.earned_spending_budget = min(self.earned_spending_budget + earned, MAX_PAY_DAYS * spending)
        short_target = spending * 14
        # One funded purse per opening/entrant cohort, consumed once across pay cycles.
        working_cash = max(0, short_target - self.flows["funded_cash_spent_buck"])
        held = self._operating_balance(d, self.citizen)
        # Limit a reserve draw to today's liquidity or budget shortfall. A draw
        # can authorize only today's purchases, and never creates future income.
        need = max(0, spending - min(held, self.earned_spending_budget + working_cash))
        draw = (self._transfer(d, self.mid_term, self.citizen, need, "reserve-release")
                if need else 0)
        budget = min(spending, self.earned_spending_budget + working_cash + draw)
        paid = 0
        remaining = budget
        for i, (firm, (_, share, *_)) in enumerate(zip(self.firms, BUSINESSES, strict=True)):
            amount = remaining if i == len(self.firms) - 1 else budget * share // BUSINESS_BP
            paid += self._transfer(d, self.citizen, firm, amount, "spending")
            remaining -= amount
        earned_used = min(self.earned_spending_budget, paid)
        self.earned_spending_budget -= earned_used
        working_used = min(working_cash, paid - earned_used)
        self.flows["planned_spending_buck"] += spending
        self.flows["spending_buck"] += paid
        self.flows["spending_gap_buck"] += spending - paid
        self.flows["funded_cash_spent_buck"] += working_used
        self.flows["reserve_release_buck"] += draw
        self.flows["reserve_funded_spending_buck"] += paid - earned_used - working_used

        # Refill from this payday's real surplus after purchases. Keep the
        # short balance intact and leave unspent allocations in the purse.
        surplus = max(0, self._operating_balance(d, self.citizen) - short_target)
        if surplus and wages:
            mid_gap = max(0, spending * 45 - self._operating_balance(d, self.mid_term))
            refill = self._transfer(d, self.citizen, self.mid_term, min(surplus, mid_gap, wages * MID_REFILL_BP // BP),
                                    "reserve-refill")
            self.flows["reserve_refill_buck"] += refill
            self.flows["savings_transfer_buck"] += self._transfer(
                d, self.citizen, self.savings, min(surplus - refill, wages * LONG_SAVING_BP // BP), "long-term-saving")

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
        spending = self.daily_spending
        mid_reserve = self._operating_balance(d, self.mid_term) if self.settings.reserve_currency == "USDC" else mid
        return dict(reserve_currency=self.settings.reserve_currency, citizen_mid_reserve_buck_equivalent=str(mid_reserve),
                    citizens=population, initial_citizens=self.settings.initial_citizens, arrived_citizens=self.arrived,
                    businesses=sum(firm["businesses"] for firm in cohorts), opening_usdc=str(self.settings.opening_usdc),
                    citizen_buck=str(short + mid), citizen_short_buck=str(short), citizen_mid_buck=str(mid),
                    citizen_daily_spending_target_buck=str(spending), citizen_short_target_buck=str(spending * 14),
                    citizen_mid_target_buck=str(spending * 45), citizen_mid_shortfall_buck=str(max(0, spending * 45 - mid_reserve)),
                    citizen_mid_days_of_spending=(mid_reserve * 100 // spending / 100 if spending else None),
                    citizen_net_saving_buck=str(self.flows["payroll_buck"] - self.flows["spending_buck"]),
                    payroll_accrued_unpaid_buck=str(sum(self.wages_due)), payroll_arrears_buck=str(sum(self.wage_arrears)),
                    business_buck=str(sum(firms)),
                    liquid_operating_buck=str(short + mid + sum(firms)), pending_savings_buck=str(savings),
                    banked_usdc=str(cash), business_cohorts=cohorts, basket_receipts=len(self.receipts),
                    daily_flows=daily, **{key: str(value) for key, value in self.flows.items()})
