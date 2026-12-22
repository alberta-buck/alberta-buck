"""Funded citizen and business cohorts around the canonical household economy."""

from dataclasses import dataclass
import math
import re

from buck_core import NetBasketOps, TransactionReverted, observe_net_market
from buck_core.net_world import Q, net_transfer_value
from buck_core.session import Expect, _txhex

from alberta_buck.sim import identity
from alberta_buck.sim.agents import Agent
from alberta_buck.sim.conversion_routes import best_conversion_route, setup_conversion_routes
from alberta_buck.sim.gauge import buck_usd6
from alberta_buck.sim.household_calendar import HouseholdLivingVendors
from alberta_buck.sim.net_household import fair_usdc
from alberta_buck.sim.operating_customers import OperatingCustomers
from alberta_buck.sim.operating_usdc import OperatingUsdcFlows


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
ORDER_FIELDS = {
    "buy": ("usdc", ("intended", "cash_limited", "depth_limited", "unquoted", "refused", "filled", "unfilled")),
    "sell": ("buck", ("intended", "depth_limited", "unquoted", "refused", "filled", "unfilled")),
}
ROUTE_STAGES = ("filled", "partial", "refused", "unquoted")
USDC_CUMULATIVE = ("payroll_due_usdc", "payroll_usdc", "planned_spending_usdc", "spending_usdc")
USDC_MISSES = ("payroll_misses", "spending_misses")


@dataclass(frozen=True)
class IncomePolicy:
    income_usd: int
    start_bp: int
    end_bp: int
    adoption_days: int
    short_days: int
    mid_days: int
    business_days: int
    external_budget_usd: int = 0
    external_days: int = 365

    def adoption_bp(self, elapsed):
        days = max(0, elapsed)
        if days >= self.adoption_days:
            return self.end_bp
        return (self.start_bp * (self.adoption_days - days) + self.end_bp * days) // self.adoption_days


@dataclass(frozen=True)
class OperatingSettings:
    initial_citizens: int
    annual_micros: int
    opening_usdc: int
    start_day: int
    reserve_currency: str = "BUCK"
    farm: bool = False
    income_policy: IncomePolicy | None = None
    wealth_usd: int | None = None
    convert_bp: int = BP
    portfolio_bp: int = 0
    portfolio_days: int = 0
    conversion_days: int | None = None
    arrival_days: int | None = None
    trade_diagnostics: bool = False
    usdc_flows: bool = False
    conversion_route: str = "direct"
    payroll_buffer_days: int = 0
    improvement_pct: int = 0


@dataclass
class BusinessSettlement:
    """Track wages owed and cumulative flows at their delivered BUCK value."""

    wage_due: int = 0
    wage_arrears: int = 0
    payroll_buck: int = 0
    spending_buck: int = 0
    supplier_paid_buck: int = 0
    supplier_received_buck: int = 0
    supplier_accrual_buck: int = 0
    supplier_arrears_buck: int = 0


def _policy_setting(settings, name, fallback, low, high, scale=1):
    value = settings.get(name)
    if value is None:
        value = fallback
    decimal = type(value) in (int, float) or (isinstance(value, str) and re.fullmatch(
        r"[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:e[+-]?[0-9]+)?", value.strip(), re.IGNORECASE))
    if decimal:
        try:
            number = float(value)
        except OverflowError:
            number = math.inf
        if low <= number <= high:
            # Check the round trip so decimal percentages such as 0.29 yield exact basis points.
            units = round(number * scale)
            if units / scale == number:
                return units
    precision = "a whole number" if scale == 1 else "a percentage with at most two decimal places"
    raise ValueError(f"scenario.{name} must be {precision} from {low} to {high}")


def _income_policy(settings):
    income = settings.get("operating_income_usd")
    if income is None or (isinstance(income, str) and not income.strip()):
        return None
    return IncomePolicy(
        income_usd=_policy_setting(settings, "operating_income_usd", None, 1, 1_000_000),
        start_bp=_policy_setting(settings, "operating_adoption_start_pct", 10, 0, 100, 100),
        end_bp=_policy_setting(settings, "operating_adoption_end_pct", 10, 0, 100, 100),
        adoption_days=_policy_setting(settings, "operating_adoption_days", 0, 0, 36_500),
        short_days=_policy_setting(settings, "operating_short_days", 14, 1, 365),
        mid_days=_policy_setting(settings, "operating_mid_days", 7, 0, 365),
        business_days=_policy_setting(settings, "operating_business_days", 27, 1, 365),
        external_budget_usd=_policy_setting(settings, "operating_external_budget_usd", 0, 0, 100_000_000),
        external_days=_policy_setting(settings, "operating_external_days", 365, 1, 36_500),
    )


def _optional_whole(settings, name, low, high):
    value = settings.get(name)
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    return _policy_setting(settings, name, None, low, high)


def validate_operating_opening(settings):
    enabled = settings.get("operating_mature_opening")
    if enabled is True or enabled == "true":
        raise ValueError("scenario.operating_mature_opening is only supported by the JavaScript simulator")
    if enabled is not None and enabled is not False and enabled != "false":
        raise ValueError("scenario.operating_mature_opening must be true or false")
    owner_reserve_pct = _policy_setting(settings, "operating_owner_reserve_pct", 0, 0, 100, 100)
    if owner_reserve_pct:
        raise ValueError("scenario.operating_owner_reserve_pct requires scenario.operating_mature_opening")


def operating_settings(settings, populations):
    """Resolve the opt-in schedule from configured opening households and base arrival rates."""
    validate_operating_opening(settings)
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
    income_policy = _income_policy(settings)
    wealth = _optional_whole(settings, "operating_wealth_usd", 1, 2**53 - 1)
    convert_bp = _policy_setting(settings, "operating_convert_pct", 100, 0, 100, 100)
    portfolio_bp = _policy_setting(settings, "operating_portfolio_pct", 0, 0, 100, 100)
    portfolio_days = _policy_setting(settings, "operating_portfolio_days", 0, 0, 36_500)
    conversion_days = _optional_whole(settings, "operating_conversion_days", 0, 36_500)
    arrival_days = _optional_whole(settings, "operating_arrival_days", 0, 36_500)
    initial_citizens = _optional_whole(settings, "operating_citizens", 1, 10_000_000)
    diagnostics = settings.get("operating_trade_diagnostics", False)
    if not isinstance(diagnostics, bool) and diagnostics not in ("true", "false"):
        raise ValueError("scenario.operating_trade_diagnostics must be true or false")
    conversion_route = settings.get("operating_conversion_route", "direct")
    if conversion_route not in ("direct", "routed", "best"):
        raise ValueError("scenario.operating_conversion_route must be direct, routed or best")
    usdc_flows = settings.get("operating_usdc_flows", False)
    if not isinstance(usdc_flows, bool) and usdc_flows not in ("true", "false"):
        raise ValueError("scenario.operating_usdc_flows must be true or false")
    usdc_flows = usdc_flows is True or usdc_flows == "true"
    if usdc_flows and income_policy is None:
        raise ValueError("scenario.operating_usdc_flows requires scenario.operating_income_usd")
    improvement_pct = _policy_setting(settings, "operating_improvement_pct", 0, 0, 100)
    if improvement_pct and not usdc_flows:
        raise ValueError("scenario.operating_improvement_pct requires scenario.operating_usdc_flows")
    payroll_buffer_days = _optional_whole(settings, "operating_payroll_buffer_days", 0, 365) or 0
    if not per_household and not annual_micros and initial_citizens is None:
        return None
    if int(settings.get("day_step", 1)) != 1:
        raise ValueError("the operating economy requires scenario.day_step=1 for daily settlements")
    start_day = settings.get("operating_start_day", 0)
    if type(start_day) is not int or start_day < 0:
        raise ValueError("scenario.operating_start_day must be a nonnegative integer")
    opening = initial_citizens if initial_citizens is not None else per_household * sum(
        pop["initial_debtors"] + pop["initial_investors"] + pop["initial_retirees"]
        + sum(member["represented"] for member in pop.get("opening_members", ())
              if member["role"] in ("debtor", "investor"))
        for pop in populations
    )
    capital = settings.get("operating_capital_usd")
    if wealth is not None:
        capital = opening * wealth * USD
    elif capital in (None, ""):
        capital = opening * CAPITAL_PER_CITIZEN
    else:
        capital = float(capital)
        if not math.isfinite(capital) or not 1 <= capital <= 100_000_000:
            raise ValueError("scenario.operating_capital_usd must be between 1 and 100,000,000 USD")
        capital = math.floor(capital * USD + 0.5)
    reserve = settings.get("operating_reserve_currency", "BUCK")
    if reserve not in ("BUCK", "USDC"):
        raise ValueError("scenario.operating_reserve_currency must be BUCK or USDC")
    farm = settings.get("operating_farm", False)
    if not isinstance(farm, bool) and farm not in ("true", "false"):
        raise ValueError("scenario.operating_farm must be true or false")
    return OperatingSettings(opening, annual_micros, capital, start_day, reserve,
                             farm is True or farm == "true", income_policy, wealth, convert_bp,
                             portfolio_bp, portfolio_days, conversion_days, arrival_days,
                             diagnostics is True or diagnostics == "true", usdc_flows, conversion_route, payroll_buffer_days,
                             improvement_pct)


class OperatingEconomy(Agent):
    """Funded wallets for firms, citizens and optional outside customers."""

    is_eoa = False

    def __init__(self, settings):
        super().__init__(0)
        self.settings = settings
        policy = settings.income_policy
        self.customers = (OperatingCustomers(policy.external_budget_usd * USD, policy.external_days)
                          if policy and policy.external_budget_usd else None)
        self.adoption_bp = policy.adoption_bp(0) if policy else 0
        self.short_days = policy.short_days if policy else 14
        self.mid_days = policy.mid_days if policy else 45
        self.arrived = 0
        self.earned_spending_budget = 0
        self.business_settlements = [BusinessSettlement() for _ in BUSINESSES]
        self.receipts = []
        self.endowments = {}
        self.portfolio_targets = {}
        self.portfolio_active = False
        self.portfolio_frozen = False
        self.ordinary_targets = {}
        self.usdc_flows = OperatingUsdcFlows(settings.improvement_pct) if settings.usdc_flows else None
        self.prior_usdc = self.usdc_flows.frame() if self.usdc_flows else None
        self.prior_usdc_day = None
        self.payroll_buffer_days = settings.payroll_buffer_days if self.usdc_flows else 0
        self.payroll_buffers = {}
        self.household_sales_day = None
        self.household_sales_closing = self.household_sales_prior = (0,) * len(BUSINESSES)
        self.flows = dict(entrant_usdc=0, bought_usdc=0, sold_usdc=0, payroll_buck=0, spending_buck=0,
                          payroll_accrual_buck=0,
                          planned_spending_buck=0, spending_gap_buck=0, funded_cash_spent_buck=0,
                          reserve_funded_spending_buck=0, supplier_buck=0,
                          reserve_release_buck=0, reserve_refill_buck=0, savings_transfer_buck=0,
                          basket_buck=0, basket_usdc=0)
        if policy:
            self.flows["supplier_accrual_buck"] = 0
            self.flows["external_sales_usdc"] = 0
        self.conversion_routes = None
        if settings.trade_diagnostics or settings.portfolio_bp or settings.conversion_route != "direct":
            for side, (unit, stages) in ORDER_FIELDS.items():
                self.flows.update({f"{side}_{stage}_{unit}": 0 for stage in stages})
        if settings.trade_diagnostics or settings.conversion_route != "direct":
            self.flows.update(buy_quoted_usdc=0, buy_quoted_buck=0, buy_received_buck=0,
                              sell_quoted_buck=0, sell_quoted_usdc=0, sell_received_usdc=0)
        if settings.conversion_route != "direct":
            self.flows.update(buy_partial_usdc=0, sell_partial_buck=0, buy_approval_stalled_usdc=0,
                              sell_approval_stalled_buck=0)
            self.conversion_trades = []
            self.conversion_commodity = {}
            for side in ("buy", "sell"):
                self.flows.update({f"route_{side}_{stage}_orders": 0 for stage in ROUTE_STAGES})
                self.flows[f"route_{side}_approval_stalled_orders"] = 0
        self.prior_flows = self.flows.copy()

    @property
    def capital(self):
        return self.settings.opening_usdc + self.flows["entrant_usdc"]

    @property
    def citizens(self):
        return self.settings.initial_citizens + self.arrived

    @property
    def annual_payroll(self):
        return self.citizens * self.settings.income_policy.income_usd * USD * self.adoption_bp // BP

    @property
    def daily_spending(self):
        wages = sum(self._daily_wage(share) for _, share, *_ in BUSINESSES)
        return wages * SPENDING_BP // BP

    def _daily_wage(self, share):
        if self.settings.income_policy:
            return self.annual_payroll * share // (BUSINESS_BP * 365)
        return self.capital * share // (BP * 365)

    def _reserve_days(self, legacy_days):
        policy = self.settings.income_policy
        return policy.business_days if policy else legacy_days

    def _daily_settlements(self):
        wages = [self._daily_wage(share) for _, share, *_ in BUSINESSES]
        invoice = sum(wages) // (2 * len(wages))
        return [(wage, invoice if self.settings.income_policy else wage // 2) for wage in wages]

    def _business_target(self, wage, invoice, legacy_days):
        return (wage + invoice) * self._reserve_days(legacy_days)

    def setup(self, d, scenario, rng):
        self.firms = tuple(self._wallet(d, f"business:{i}") for i in range(len(BUSINESSES)))
        self.citizen = self._wallet(d, "citizens")
        self.mid_term = self._wallet(d, "citizen-reserve")
        self.savings = self._wallet(d, "savings", trading=False)
        self._fund(d, self.settings.opening_usdc, "opening-capital")
        if self.customers:
            self.customers.setup(d, self._wallet(d, "external-customers", trading=False))
        if self.usdc_flows:
            d.household_living_vendors = HouseholdLivingVendors(firm.address for firm in self.firms)
        self._setup_routes(d)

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
        if self.settings.wealth_usd is None:
            firms = [capital * share // BP for _, share, *_ in BUSINESSES]
            citizens = capital - sum(firms)
            mid = citizens * 4000 // BP
        else:
            mid = capital // 5
            citizens = 2 * mid
            business = capital - citizens
            firms = [business * share // BUSINESS_BP for _, share, *_ in BUSINESSES]
            firms[-1] += business - sum(firms)
        for wallet, amount in zip((*self.firms, self.mid_term, self.citizen),
                                  (*firms, mid, citizens - mid), strict=True):
            if amount:
                d.chain.send(d.usdc.functions.mint(wallet.address, amount), tag=f"operating:{reason}")
                self.endowments[wallet.address] = self.endowments.get(wallet.address, 0) + amount

    def _protected_cash(self, wallet, cash):
        endowment = self.endowments.get(wallet.address, 0)
        earned = self.usdc_flows.reserved_cash if self.usdc_flows and wallet == self.citizen else 0
        protected_opening = endowment - endowment * self.settings.convert_bp // BP + earned
        return min(cash, max(protected_opening, self.payroll_buffers.get(wallet.address, 0)))

    def _admit(self, d, day):
        # Cumulative schedule in integer microcitizens per 365.25-day year.
        elapsed = day - self.settings.start_day
        if self.settings.arrival_days is not None:
            elapsed = min(elapsed, self.settings.arrival_days)
        due = elapsed * self.settings.annual_micros * 4 // (USD * 1461)
        if due <= self.arrived:
            return
        if self.settings.wealth_usd is not None:
            capital = self.settings.wealth_usd * USD * due
        else:
            capital = (self.settings.opening_usdc * due // self.settings.initial_citizens
                       if self.settings.initial_citizens else CAPITAL_PER_CITIZEN * due)
        self._fund(d, capital - self.flows["entrant_usdc"], "entrant-capital")
        self.arrived = due
        self.flows["entrant_usdc"] = capital

    @staticmethod
    def _balance(d, wallet):
        return d.buck.functions.netBalanceOf(wallet.address).call()

    def _mark_portfolio(self, d, elapsed):
        settings = self.settings
        if not settings.portfolio_bp or self.portfolio_frozen:
            return
        wallets = (*self.firms, self.citizen, self.mid_term)
        self.portfolio_active = settings.conversion_days is None or elapsed < settings.conversion_days
        if not self.portfolio_active:
            # Carry only BUCK already held above the ordinary reserve through the cutoff.
            for wallet in wallets:
                address = wallet.address
                desired = self.portfolio_targets.get(address, 0)
                if desired:
                    excess = max(0, self._balance(d, wallet) - self.ordinary_targets.get(address, 0))
                    self.portfolio_targets[address] = min(desired, excess)
            self.portfolio_frozen = True
            return
        duration = settings.portfolio_days or 1
        progress = min(max(0, elapsed), duration) if settings.portfolio_days else 1
        if not progress or not self.endowments:
            return
        quote = observe_net_market(d.chain, d.buck, d.usdc, d.pool_ub, d.fee_ub)
        fair_num, fair_den, _ = fair_usdc(d, lambda fn: fn.call(block_identifier=quote.block_number), quote)
        if fair_num <= 0:
            raise ValueError("operating portfolio requires a positive reference parity price")
        self.portfolio_targets = {
            address: endowment * settings.portfolio_bp * progress * fair_den // (BP * duration * fair_num)
            for address, endowment in self.endowments.items()
        }

    def _order_flow(self, field, amount):
        if field in self.flows:
            self.flows[field] += amount

    def _rebalance(self, d, wallet, target):
        if self.settings.portfolio_bp:
            self._reserve(d, wallet, target, portfolio=True)
        else:
            self._reserve(d, wallet, target)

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

    def _setup_routes(self, d):
        if self.settings.conversion_route != "direct":
            wallets = (*self.firms, self.citizen, self.mid_term)
            names = (*(f"business:{i}" for i in range(len(self.firms))), "citizens", "citizen-reserve")
            self.conversion_wallets = {wallet.address: f"operating:{name}"
                                       for wallet, name in zip(wallets, names, strict=True)}
            self.conversion_routes = setup_conversion_routes(d, wallets)

    def _routed_conversion(self, wallet, route, trade, unit, output_unit):
        side, amount, symbol = route.side, route.amount, route.symbol
        result = self.conversion_routes.execute(wallet, route)
        self._order_flow(f"route_{side}_{result.status}_orders", 1)
        if result.approval_stalled == "second":
            self._order_flow(f"route_{side}_approval_stalled_orders", 1)
        if result.status == "approval_stalled":
            self._order_flow(f"{side}_approval_stalled_{unit}", amount)
        elif result.status == "refused":
            self._order_flow(f"{side}_refused_{unit}", amount)
        else:
            # Allocate the input cost by commodity actually used for final output.
            filled = result.nominal_paid * (result.intermediate - result.residual) // result.intermediate
            self._order_flow(f"{side}_filled_{unit}", filled)
            self._order_flow(f"{side}_partial_{unit}", result.nominal_paid - filled)
            self._order_flow(f"{side}_unfilled_{unit}", amount - result.nominal_paid)
            self._order_flow(f"{side}_received_{output_unit}", result.received)
            if side == "buy":
                self.flows["bought_usdc"] += filled
            else:
                self.flows["sold_usdc"] += result.received
            if result.residual:
                self.conversion_commodity[symbol] = self.conversion_commodity.get(symbol, 0) + result.residual
        trade.update(status=result.status, paid=str(result.paid), received=str(result.received),
                     intermediate=str(result.intermediate), residual=str(result.residual), hashes=result.hashes)
        if result.refusal:
            trade["refusal"] = result.refusal
        if result.approval_stalled:
            trade["approval_stalled"] = result.approval_stalled

    def _reserve(self, d, wallet, target, *, portfolio=False):
        buy_target = sell_target = target
        if portfolio and self.settings.portfolio_bp:
            self.ordinary_targets[wallet.address] = target
            desired = self.portfolio_targets.get(wallet.address, 0)
            sell_target += desired
            if self.portfolio_active:
                buy_target += desired
        buck = self._balance(d, wallet)
        if buy_target <= buck <= sell_target * 5 // 4 + 1:
            return
        market = d.net_market_ops
        quote = observe_net_market(d.chain, d.buck, d.usdc, d.pool_ub, d.fee_ub)
        if buck < buy_target:
            side, unit, output_unit = "buy", "usdc", "buck"
            intended = (buy_target - buck) * quote.price_num // quote.price_den
            cash = d.usdc.functions.balanceOf(wallet.address).call()
            funded = min(intended, cash - self._protected_cash(wallet, cash))
            self._order_flow("buy_cash_limited_usdc", intended - funded)
            cap = quote.reserve_usdc // 400
        else:
            side, unit, output_unit = "sell", "buck", "usdc"
            intended = (buck - sell_target) * 9999 // BP
            funded = intended
            cap = quote.reserve_buck // 400
        amount = min(funded, cap)
        direct_expected = (quote.buy_expected if side == "buy" else quote.sell_expected)(amount)
        expected, route, trade = direct_expected, None, None
        if self.conversion_routes and amount:
            mode = self.settings.conversion_route
            candidates = self.conversion_routes.quote(side, amount, quote)
            route = best_conversion_route(candidates, direct_expected if mode == "best" else 0)
            trade = dict(side=side, wallet=self.conversion_wallets[wallet.address], block=str(quote.block_number),
                         intended=str(intended), direct_input=str(amount), direct_expected=str(direct_expected),
                         candidates=[dict(symbol=q.symbol, input=str(q.amount), expected=str(q.expected),
                                          direct_expected=str(q.direct_expected)) for q in candidates],
                         route=route.symbol if route else ("direct" if mode == "best" else None))
            self.conversion_trades.append(trade)
            if route:
                amount, expected = route.amount, route.expected
                trade["minimum_intermediate"] = str(route.minimum_intermediate)
            elif mode == "routed":
                self._order_flow(f"route_{side}_unquoted_orders", 1)
                expected = 0
        minimum = route.minimum if route else expected * 99 // 100
        self._order_flow(f"{side}_depth_limited_{unit}", funded - amount)
        self._order_flow(f"{side}_intended_{unit}", intended)
        if not minimum:
            self._order_flow(f"{side}_unquoted_{unit}", amount)
            if trade is not None:
                trade["status"] = "unquoted"
            return
        self._order_flow(f"{side}_quoted_{unit}", amount)
        self._order_flow(f"{side}_quoted_{output_unit}", expected)
        if trade is not None:
            trade["minimum"] = str(minimum)
        if route:
            self._routed_conversion(wallet, route, trade, unit, output_unit)
            return
        try:
            if side == "buy":
                result = market.buy_exact_input(wallet.address, d.pool_ub, amount, minimum, wallet.address)
                filled = result.paid
                self.flows["bought_usdc"] += filled
            else:
                result = market.sell_exact_input(wallet.address, d.pool_ub, amount, minimum, wallet.address, d.fee_ub)
                filled = result.nominal_paid
                self.flows["sold_usdc"] += result.received
        except TransactionReverted as exc:
            # A confirmed refusal moves no funds. Unknown outcomes propagate to the runner.
            self._order_flow(f"{side}_refused_{unit}", amount)
            if trade is not None:
                trade.update(status="refused", hashes=[exc.transaction_hash])
            return
        if trade is not None:
            trade.update(status="filled" if filled == amount else "partial", paid=str(filled),
                         received=str(result.received), hashes=[_txhex(result.receipt["transactionHash"])])
        self._order_flow(f"{side}_filled_{unit}", filled)
        self._order_flow(f"{side}_unfilled_{unit}", amount - filled)
        self._order_flow(f"{side}_received_{output_unit}", result.received)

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
        if self.conversion_routes:
            self.conversion_trades = []
        elapsed = day - self.settings.start_day
        policy = self.settings.income_policy
        if policy:
            self.adoption_bp = policy.adoption_bp(elapsed)
        self._admit(d, day)
        if self.customers:
            self.customers.act(d, self.firms, [share for _, share, *_ in BUSINESSES], elapsed)
            self.flows["external_sales_usdc"] = self.customers.paid
        if not self.capital and (not policy or not self.citizens):
            return
        if self.usdc_flows:
            if day != self.prior_usdc_day:
                self.prior_usdc = self.usdc_flows.frame()
                self.prior_usdc_day = day
            dollar_payroll = self.citizens * policy.income_usd * USD * (BP - self.adoption_bp) // (BP * 365)
            self.usdc_flows.act(d, self.firms, self.citizen, [share for _, share, *_ in BUSINESSES],
                                dollar_payroll, elapsed)
            if self.payroll_buffer_days:
                settlements = self.usdc_flows.frame()["firms"]
                remaining = dollar_payroll
                for i, (firm, (_, share, *_), settlement) in enumerate(zip(self.firms, BUSINESSES, settlements, strict=True)):
                    # The last firm receives the payroll allocator's rounding remainder.
                    daily_wage = remaining if i == len(settlements) - 1 else dollar_payroll * share // BUSINESS_BP
                    remaining -= daily_wage
                    self.payroll_buffers[firm.address] = int(settlement["payroll_arrears_usdc"]) + daily_wage * self.payroll_buffer_days
        self._mark_portfolio(d, elapsed)
        settlements = self._daily_settlements()
        wages = 0
        for i, (_, _, pay_days, reserve_days, _) in enumerate(BUSINESSES):
            firm = self.firms[i]
            settlement = self.business_settlements[i]
            wage, invoice = settlements[i]
            prior_supplier_arrears = settlement.supplier_arrears_buck
            settlement.wage_due += wage
            self.flows["payroll_accrual_buck"] += wage
            if policy:
                settlement.supplier_accrual_buck += invoice
                settlement.supplier_arrears_buck += invoice
                self.flows["supplier_accrual_buck"] += invoice
            if self.settings.reserve_currency == "BUCK":
                target = self._business_target(wage, invoice, reserve_days) + settlement.wage_arrears + prior_supplier_arrears
                # Falling adoption shrinks buffers while accrued obligations still come due.
                required = max(target, settlement.wage_due + settlement.supplier_arrears_buck) if policy else target
                self._rebalance(d, firm, required)
            if (elapsed + 1) % pay_days == 0:
                paid = self._transfer(d, firm, self.citizen, settlement.wage_due, "payroll")
                wages += paid
                settlement.payroll_buck += paid
                self.flows["payroll_buck"] += paid
                settlement.wage_due -= paid
                settlement.wage_arrears = settlement.wage_due
            vendor_index = (i + 1) % len(self.firms)
            due = settlement.supplier_arrears_buck if policy else invoice
            delivered = self._transfer(d, firm, self.firms[vendor_index], due, "supplier")
            if policy:
                settlement.supplier_arrears_buck -= delivered
            # Count the same delivered value for both parties.
            settlement.supplier_paid_buck += delivered
            self.business_settlements[vendor_index].supplier_received_buck += delivered
            self.flows["supplier_buck"] += delivered
        spending = self.daily_spending
        if (self.settings.reserve_currency == "BUCK"
                and (elapsed == 0 or (not self.flows["planned_spending_buck"] and spending > 0))):
            self._rebalance(d, self.citizen, spending * self.short_days)
            self._rebalance(d, self.mid_term, spending * self.mid_days)
        self._citizen_budget(d, spending, wages)
        if self.settings.reserve_currency == "BUCK":
            self._rebalance(d, self.citizen, spending * self.short_days)
            self._rebalance(d, self.mid_term, spending * self.mid_days)
        else:
            for wallet in (*self.firms, self.citizen, self.mid_term):
                self._rebalance(d, wallet, 0)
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
        short_target = spending * self.short_days
        # The funded working-cash allowance is consumed once across pay cycles.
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
            delivered = self._transfer(d, self.citizen, firm, amount, "spending")
            paid += delivered
            self.business_settlements[i].spending_buck += delivered
            self.flows["spending_buck"] += delivered
            remaining -= amount
        earned_used = min(self.earned_spending_budget, paid)
        self.earned_spending_budget -= earned_used
        working_used = min(working_cash, paid - earned_used)
        self.flows["planned_spending_buck"] += spending
        self.flows["spending_gap_buck"] += spending - paid
        self.flows["funded_cash_spent_buck"] += working_used
        self.flows["reserve_release_buck"] += draw
        self.flows["reserve_funded_spending_buck"] += paid - earned_used - working_used

        # Refill from this payday's real surplus after purchases. Keep the
        # short balance intact and leave unspent allocations in the purse.
        surplus = max(0, self._operating_balance(d, self.citizen) - short_target)
        if surplus and wages:
            mid_gap = max(0, spending * self.mid_days - self._operating_balance(d, self.mid_term))
            refill = self._transfer(d, self.citizen, self.mid_term, min(surplus, mid_gap, wages * MID_REFILL_BP // BP),
                                    "reserve-refill")
            self.flows["reserve_refill_buck"] += refill
            self.flows["savings_transfer_buck"] += self._transfer(
                d, self.citizen, self.savings, min(surplus - refill, wages * LONG_SAVING_BP // BP), "long-term-saving")

    def frame(self, d, day):
        wallets = (self.citizen, self.mid_term, self.savings, *self.firms)
        short, mid, savings, *firms = (self._balance(d, wallet) for wallet in wallets)
        short_cash, mid_cash, savings_cash, *firm_cash = (
            d.usdc.functions.balanceOf(wallet.address).call() for wallet in wallets)
        population = self.citizens
        policy = self.settings.income_policy
        daily = {key: str(value - self.prior_flows[key]) for key, value in self.flows.items()}
        daily["opening_usdc"] = str(self.settings.opening_usdc if day == self.settings.start_day else 0)
        daily_supplier_accrual = int(daily["supplier_accrual_buck"]) // len(firms) if policy else 0
        cohorts = []
        for i, ((label, share, _, reserve_days, people), settlement, buck, usdc) in enumerate(
                zip(BUSINESSES, self.business_settlements, firms, firm_cash, strict=True)):
            divisor = BP * people
            count = (population * share + divisor - 1) // divisor
            if self.settings.farm and i == len(BUSINESSES) - 1:
                label, count = "Example farm", 1
            cohort = dict(label=label, businesses=count, reserve_days=self._reserve_days(reserve_days),
                          buck=str(buck), usdc=str(usdc), payroll_buck=str(settlement.payroll_buck),
                          payroll_arrears_buck=str(settlement.wage_arrears), spending_buck=str(settlement.spending_buck),
                          supplier_paid_buck=str(settlement.supplier_paid_buck),
                          supplier_received_buck=str(settlement.supplier_received_buck))
            if policy:
                sales = self.customers.receipts[i] if self.customers and self.customers.receipts else 0
                cohort.update(external_sales_usdc=str(sales),
                              supplier_accrual_buck=str(settlement.supplier_accrual_buck),
                              supplier_arrears_buck=str(settlement.supplier_arrears_buck),
                              daily_flows=dict(supplier_accrual_buck=str(daily_supplier_accrual)))
            cohorts.append(cohort)
        spending = self.daily_spending
        short_target = spending * self.short_days
        mid_target = spending * self.mid_days
        mid_reserve = self._operating_balance(d, self.mid_term) if self.settings.reserve_currency == "USDC" else mid
        targets = {}
        if policy:
            business_target = sum(self._business_target(wage, invoice, days)
                                  for (wage, invoice), (_, _, _, days, _) in zip(
                                      self._daily_settlements(), BUSINESSES, strict=True))
            targets = dict(external_budget_usdc=str(policy.external_budget_usd * USD),
                           external_remaining_usdc=str(self.customers.remaining if self.customers else 0),
                           operating_income_usd=policy.income_usd, adoption_bp=self.adoption_bp,
                           annual_payroll_buck=str(self.annual_payroll), business_target_buck=str(business_target),
                           liquid_target_buck=str(short_target + mid_target + business_target),
                           supplier_arrears_buck=str(sum(s.supplier_arrears_buck for s in self.business_settlements)))
        banked = short_cash + mid_cash + savings_cash + sum(firm_cash)
        if self.usdc_flows:
            usdc = self.usdc_flows.frame()
            for cohort, settled in zip(cohorts, usdc.pop("firms")):
                cohort.update(settled)
            targets.update(usdc)
            daily.update({key: str(int(usdc[key]) - int(self.prior_usdc[key])) for key in USDC_CUMULATIVE})
            if "improvements_usdc" in usdc:
                daily["improvements_usdc"] = str(int(usdc["improvements_usdc"]) - int(self.prior_usdc["improvements_usdc"]))
            daily.update({key: usdc[key] - self.prior_usdc[key] for key in USDC_MISSES})
            vendors = d.household_living_vendors
            if day != self.household_sales_day:
                self.household_sales_day = day
                self.household_sales_prior = self.household_sales_closing
            self.household_sales_closing = tuple(vendors.received(firm.address) for firm in self.firms)
            for cohort, amount, prior in zip(cohorts, self.household_sales_closing,
                                             self.household_sales_prior, strict=True):
                cohort["household_sales_usdc"] = str(amount)
                cohort.setdefault("daily_flows", {})["household_sales_usdc"] = str(amount - prior)
            targets["household_sales_usdc"] = str(sum(self.household_sales_closing))
            daily["household_sales_usdc"] = str(sum(self.household_sales_closing) - sum(self.household_sales_prior))
        if self.settings.portfolio_bp:
            targets["portfolio_target_buck"] = str(sum(self.portfolio_targets.values()))
        if self.payroll_buffer_days:
            desired = [self.payroll_buffers.get(firm.address, 0) for firm in self.firms]
            targets.update(payroll_buffer_usdc=str(sum(desired)), payroll_buffer_gap_usdc=str(sum(
                max(0, amount - cash) for amount, cash in zip(desired, firm_cash, strict=True))))
        if self.settings.wealth_usd is not None or self.settings.convert_bp < BP or self.usdc_flows:
            protected = sum(self._protected_cash(wallet, cash) for wallet, cash in zip(
                wallets, (short_cash, mid_cash, savings_cash, *firm_cash), strict=True))
            targets.update(protected_usdc=str(protected), convertible_usdc=str(banked - protected),
                           citizen_checking_usdc=str(short_cash), citizen_emergency_usdc=str(mid_cash),
                           business_usdc=str(sum(firm_cash)))
        if self.conversion_routes:
            targets.update(conversion_route=self.settings.conversion_route, conversion_trades=self.conversion_trades,
                           conversion_commodity_balances={symbol: str(amount)
                                                          for symbol, amount in self.conversion_commodity.items()})
        return dict(**targets, reserve_currency=self.settings.reserve_currency, citizen_mid_reserve_buck_equivalent=str(mid_reserve),
                    citizens=population, initial_citizens=self.settings.initial_citizens, arrived_citizens=self.arrived,
                    businesses=sum(firm["businesses"] for firm in cohorts), opening_usdc=str(self.settings.opening_usdc),
                    citizen_buck=str(short + mid), citizen_short_buck=str(short), citizen_mid_buck=str(mid),
                    citizen_daily_spending_target_buck=str(spending), citizen_short_target_buck=str(short_target),
                    citizen_mid_target_buck=str(mid_target), citizen_mid_shortfall_buck=str(max(0, mid_target - mid_reserve)),
                    citizen_mid_days_of_spending=(mid_reserve * 100 // spending / 100 if spending else None),
                    citizen_net_saving_buck=str(self.flows["payroll_buck"] - self.flows["spending_buck"]),
                    payroll_accrued_unpaid_buck=str(sum(firm.wage_due for firm in self.business_settlements)),
                    payroll_arrears_buck=str(sum(firm.wage_arrears for firm in self.business_settlements)),
                    business_buck=str(sum(firms)),
                    liquid_operating_buck=str(short + mid + sum(firms)), pending_savings_buck=str(savings),
                    banked_usdc=str(banked),
                    business_cohorts=cohorts, basket_receipts=len(self.receipts),
                    daily_flows=daily, **{key: str(value) for key, value in self.flows.items()})
