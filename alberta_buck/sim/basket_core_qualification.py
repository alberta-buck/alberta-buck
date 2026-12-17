"""Reconcile an idle fixed-quantity core and separately financed TOKEN inventory."""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
from copy import deepcopy
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path

from alberta_buck.sim.basket_accumulate import onchain_signals
from alberta_buck.sim.basket_overlay import TOKENS, WEIGHTS, marks_and_core

N = len(TOKENS)
WARMUP = 365
EPS = 1e-8


def zero_units():
    return [0.] * N


def value(units, marks):
    return math.fsum(q * p for q, p in zip(units, marks, strict=True))


@dataclass(frozen=True)
class Market:
    marks: tuple[float, ...]  # TOKEN in tradeable BUCK
    usd_per_buck: float
    bvib: float = 1.
    k: float = .5
    low: float = .95
    fee: float = .001
    exit_delay: int = 0
    exit_depth: float = math.inf
    trade_depth: float = math.inf  # daily BUCK notional per TOKEN


@dataclass
class Holder:
    subscribed: float
    shares: float
    deposit_day: int
    deposit_market: Market


@dataclass
class Book:
    recipe: tuple[float, ...]
    core: list[float] = field(default_factory=zero_units)
    extra: list[float] = field(default_factory=zero_units)
    principal: list[float] = field(default_factory=zero_units)
    holders: dict[str, Holder] = field(default_factory=dict)
    cash: float = 0.
    core_debt: float = 0.
    extra_cash: float = 0.
    floor: tuple[float, ...] = ()

    @property
    def subscribed(self):
        return math.fsum(h.subscribed for h in self.holders.values())

    @property
    def shares(self):
        return math.fsum(h.shares for h in self.holders.values())

    def nav(self, market):
        return (self.cash + value(self.core, market.marks) - self.core_debt
                + self.extra_cash + value(self.extra, market.marks) - math.fsum(self.principal))

    def core_room(self, market):
        return max(0., self.cash + market.k * market.low * value(self.core, market.marks) - self.core_debt)

    def credit_room(self, market):
        return (self.cash + self.extra_cash + market.k * market.low
                * (value(self.core, market.marks) + value(self.extra, market.marks))
                - self.core_debt - math.fsum(self.principal))

    def deposit(self, holder, amount, day, market, *, strict_units=False):
        """Price shares at pre-flow NAV, with actual entry charges assigned to the entrant."""
        if amount <= 0 or holder in self.holders:
            raise ValueError("deposit must be a positive amount from a new holder")
        nav = self.nav(market) / self.shares if self.shares else 1.
        units = [amount * q for q in self.recipe]
        notional = value(units, market.marks)
        cost = notional * market.fee
        principal = notional + cost
        net = amount - cost
        issued_shares = net / nav if nav > 0. else 0.
        proposed = [q + delta for q, delta in zip(self.core, units, strict=True)]
        new_shares = self.shares + issued_shares
        coverage = ([q / (new_shares * f) for q, f in zip(proposed, self.floor, strict=True)]
                    if self.floor else [1.] * N)
        if issued_shares <= 0.:
            reason = "nonpositive equity"
        elif self.credit_room(market) + amount + market.k * market.low * notional < principal:
            reason = "post-trade credit"
        elif any(q * p > market.trade_depth for q, p in zip(units, market.marks, strict=True)):
            reason = "depth"
        elif strict_units and min(coverage) < 1. - EPS:
            reason = "opening units per share"
        else:
            reason = None
        row = dict(event="deposit" if reason is None else "deposit_rejected", day=day, holder=holder,
                   reason=reason, subscribed=amount, pre_nav_per_share=nav, shares=issued_shares,
                   core_units=units, principal=principal, entry_cost=cost, net_equity=net,
                   proposed_opening_floor_coverage=coverage)
        if reason is None:
            self.core = proposed
            self.cash += amount
            self.core_debt += principal
            self.holders[holder] = Holder(amount, issued_shares, day, market)
            if not self.floor:
                self.floor = tuple(q / issued_shares for q in self.core)
        return row

    def exit(self, holder, shares, request_day, day, market, depth, holdback):
        """Sell at most the share slice and keep the surviving receipts' native recipe."""
        account = self.holders[holder]
        if not 0. < shares <= account.shares:
            raise ValueError("exit shares must be positive and within the receipt balance")
        f = shares / self.shares
        basis = account.subscribed * shares / account.shares
        retained = max(0., self.subscribed - basis)
        core = [min(q * f, max(0., q - retained * recipe))
                for q, recipe in zip(self.core, self.recipe, strict=True)]
        extra = [q * f for q in self.extra]
        core_proceeds = value(core, market.marks)
        extra_proceeds = value(extra, market.marks)
        notional = core_proceeds + extra_proceeds
        cost = notional * market.fee
        core_debt = self.core_debt * core_proceeds / value(self.core, market.marks)
        extra_debt = math.fsum(self.principal) * f
        cash = min(self.cash * f, max(0., self.cash - retained))
        extra_cash = self.extra_cash * f
        worth = self.nav(market) * f
        entitlement = worth - cost
        slice_net = cash + extra_cash + notional - core_debt - extra_debt - cost
        buffer = max(0., self.extra_cash - extra_cash)
        settled = min(entitlement, slice_net + buffer)
        if notional > depth or settled < 0.:
            return None
        self.core = [q - sold for q, sold in zip(self.core, core, strict=True)]
        self.extra = [q - sold for q, sold in zip(self.extra, extra, strict=True)]
        self.principal = [p * (1. - f) for p in self.principal]
        self.core_debt -= core_debt
        self.extra_cash += slice_net - settled - extra_cash
        self.cash -= cash
        account.subscribed -= basis
        account.shares -= shares
        buck_benchmark = basis * .98 ** ((day - account.deposit_day) / 365.25)
        gain = max(0., worth - buck_benchmark)
        # Run this as a cash-equivalent treasury payment on the settled fraction.
        treasury = min(settled, holdback * gain * settled / entitlement) if entitlement > 0. else 0.
        buy_mark = value(self.recipe, account.deposit_market.marks)
        direct_recipe = basis / (buy_mark * (1. + account.deposit_market.fee))
        return dict(event="exit", day=day, request_day=request_day, holder=holder, shares=shares,
                    core_units=core, extra_units=extra, cash=cash, extra_cash=extra_cash,
                    core_proceeds=core_proceeds, extra_proceeds=extra_proceeds, core_debt=core_debt,
                    extra_debt=extra_debt, exit_cost=cost, treasury=treasury, payout=settled - treasury,
                    basis=basis, surviving_basis=retained, gross_entitlement=entitlement,
                    settled_before_treasury=settled, payout_shortfall=max(0., entitlement - settled),
                    notional=notional, usd_per_buck=market.usd_per_buck,
                    buck_benchmark=buck_benchmark, recipe_benchmark=basis * value(self.recipe, market.marks),
                    direct_benchmark=direct_recipe * value(self.recipe, market.marks) * (1. - market.fee))


@dataclass(frozen=True)
class Run:
    limit: float = 0.
    passive: float | None = None  # fraction of the shared budget to buy and hold
    carry: float = .02
    gas: float = 1.  # BUCK per filled overlay order, before sensitivity analysis
    grain: float = 25.
    holdback: float = .25
    strict_units: bool = False
    warmup: int = WARMUP
    principal_caps: bool = True


def overlay(book, run, day, market, observed, states, passive_room):
    # Same relative log-price signal as the analytical counterpart of the EVM planner.
    # Signal observed at the prior close, daily fills capped at current executable depth.
    if run.passive is None:
        wants = list(book.extra)
        for i, (gap, accel) in enumerate(observed):
            economic = book.extra[i] * market.marks[i] > run.grain
            if states[i] == "release" and economic:
                wants[i] = 0.
            elif gap < -.05 and accel > 0.:
                states[i] = "long"
                wants[i] = max(book.extra[i], 16. * book.core[i] * math.expm1(-gap))
            elif states[i] == "long" and gap >= 0. and accel < 0.:
                states[i] = "release"
                wants[i] = 0.
    elif passive_room > 0.:
        budget = run.limit * run.passive * passive_room / (value(book.recipe, market.marks) * (1. + market.fee))
        wants = [held + budget * q for held, q in zip(book.extra, book.recipe, strict=True)]
    else:
        return

    for i, held in enumerate(book.extra):
        sold = min(max(0., held - wants[i]), market.trade_depth / market.marks[i])
        notional = sold * market.marks[i]
        if notional > run.grain:
            debt = book.principal[i] * sold / held
            cost = notional * market.fee
            book.extra[i] -= sold
            book.principal[i] -= debt
            book.extra_cash += notional - cost - debt - run.gas
            yield dict(event="overlay_sell", day=day, token=TOKENS[i], units=sold, notional=notional,
                       principal_retired=debt, cost=cost, gas=run.gas, realized=notional - cost - debt - run.gas)

    debt = math.fsum(book.principal)
    room = run.limit * book.core_room(market) - debt
    additions = [min(max(0., (want - held) * p), market.trade_depth) * (1. + market.fee)
                 for want, held, p in zip(wants, book.extra, market.marks, strict=True)]
    if run.principal_caps:
        # A changed mark or rail can freeze additions to an already-open position.
        core_nav = book.cash + value(book.core, market.marks) - book.core_debt
        room = min(room, .05 * core_nav - debt)
        additions = [min(add, max(0., .02 * core_nav - p))
                     for add, p in zip(additions, book.principal, strict=True)]
    room = max(0., room)
    for i, add in enumerate(additions):
        principal = add * min(1., room / math.fsum(additions)) if add > 0. else 0.
        # After the proposed fill, LOW value contributes independently to available room.
        support = market.k * market.low / (1. + market.fee)
        principal = min(principal, max(0., book.credit_room(market) - run.gas) / (1. - support))
        notional = principal / (1. + market.fee)
        if notional > run.grain:
            units = notional / market.marks[i]
            book.extra[i] += units
            book.principal[i] += principal
            book.extra_cash -= run.gas
            yield dict(event="overlay_buy", day=day, token=TOKENS[i], units=units, notional=notional,
                       principal_issued=principal, cost=principal - notional, gas=run.gas)


def simulate(prices, markets, run, deposits, exits, *, keep_records=False):
    recipe, _ = marks_and_core(prices, 1.)
    book = Book(recipe)
    signals = onchain_signals(prices, WEIGHTS, 3 * 365, 30) if run.limit and run.passive is None else None
    states = ["flat"] * N
    pending, events, daily = [], [], []
    accrued = 0.
    for day, market in enumerate(markets):
        room_before_deposits = book.core_room(market)
        for holder, amount in deposits.get(day, ()):
            events.append(book.deposit(holder, amount, day, market, strict_units=run.strict_units))
        passive_room = book.core_room(market)
        if day != run.warmup:
            passive_room -= room_before_deposits
        for holder, fraction in exits.get(day, ()):
            if holder not in book.holders:
                continue
            shares = book.holders[holder].shares * fraction
            pending.append((holder, shares, day, day + market.exit_delay))
        exit_room = market.exit_depth
        blocked = []
        for holder, shares, request_day, due in pending:
            event = (book.exit(holder, shares, request_day, day, market, exit_room, run.holdback)
                     if day >= due else None)
            if event is None:
                blocked.append((holder, shares, request_day, due))
            else:
                exit_room -= event["notional"]
                events.append(event)
        pending = blocked
        carry = math.fsum(book.principal) * run.carry / 365.25
        accrued += carry
        book.extra_cash -= carry
        if run.limit and run.warmup <= day < len(markets) - 1:
            events.extend(overlay(book, run, day, market, signals[day - 1] if signals else None, states, passive_room))
        if book.shares <= EPS:
            raise ValueError("the replay needs outstanding shares until terminal settlement")
        coverage = [q / (book.subscribed * r) for q, r in zip(book.core, recipe, strict=True)]
        if min(coverage) < 1. - EPS:
            raise AssertionError("actual custody below surviving subscribed recipe")
        daily.append(dict(day=day, nav_per_share=book.nav(market) / book.shares, bvib=market.bvib,
                          shares=book.shares, subscribed_basis=book.subscribed, retained_cash=book.cash, overlay_cash=book.extra_cash,
                          core_debt=book.core_debt, overlay_debt=math.fsum(book.principal),
                          overlay_value=value(book.extra, market.marks), credit_room=book.credit_room(market),
                          core_room=book.core_room(market), pending=len(pending), carry=carry,
                          core_units=list(book.core), extra_units=list(book.extra), extra_debt_by_token=list(book.principal),
                          core_coverage=coverage,
                          opening_floor_coverage=[q / (book.shares * f)
                                                  for q, f in zip(book.core, book.floor, strict=True)]))
    # Close out remaining holders at the final executable quote using that day's depth.
    terminal_room = exit_room
    for holder, h in book.holders.items():
        if h.shares > EPS:
            event = book.exit(holder, h.shares, len(markets) - 1, len(markets) - 1,
                              markets[-1], terminal_room, run.holdback)
            if event is None:
                raise ValueError("terminal quote cannot liquidate remaining shares")
            terminal_room -= event["notional"]
            events.append(event)
    if pending:
        raise ValueError(f"unsettled exits at terminal: {pending}")
    summary = summarize(daily, events, accrued)
    if keep_records:
        return dict(summary=summary, daily=daily, events=events, recipe=dict(zip(TOKENS, recipe, strict=True)))
    return summary


def summarize(daily, events, carry):
    redemptions = [r for r in events if r["event"] == "exit"]
    trades = [r for r in events if r["event"].startswith("overlay_")]
    days = len(daily)
    marks = [r["nav_per_share"] for r in daily]
    peak, drawdown = marks[0], 0.
    for m in marks:
        peak = max(peak, m)
        drawdown = min(drawdown, m / peak - 1.)

    def usd_sum(key):
        return math.fsum(r[key] * r["usd_per_buck"] for r in redemptions)

    def by_holder(holder):
        rows = [r for r in redemptions if r["holder"] == holder]
        return {key: math.fsum(r[key] * r["usd_per_buck"] for r in rows)
                for key in ("payout", "buck_benchmark", "recipe_benchmark", "direct_benchmark")}

    payout = usd_sum("payout")
    return dict(nav_cagr=(marks[-1] / marks[0]) ** (365.25 / (days - 1)) - 1., drawdown=drawdown,
                usd_payout=payout, vs_buck=payout / usd_sum("buck_benchmark") - 1.,
                vs_recipe=payout / usd_sum("recipe_benchmark") - 1.,
                vs_direct=payout / usd_sum("direct_benchmark") - 1.,
                by_holder={holder: by_holder(holder) for holder in {r["holder"] for r in redemptions}},
                mean_debt=math.fsum(r["overlay_debt"] for r in daily) / days,
                mean_exposure=math.fsum(r["overlay_value"] for r in daily) / days,
                max_debt=max(r["overlay_debt"] for r in daily), max_exposure=max(r["overlay_value"] for r in daily),
                core_issued=math.fsum(r["principal"] for r in events if r["event"] == "deposit"),
                core_retired=math.fsum(r["core_debt"] for r in redemptions),
                issued=math.fsum(r.get("principal_issued", 0.) for r in trades),
                retired=(math.fsum(r.get("principal_retired", 0.) for r in trades)
                         + math.fsum(r["extra_debt"] for r in redemptions)),
                buy_cost=math.fsum(r["cost"] for r in trades if r["event"] == "overlay_buy"),
                sell_cost=math.fsum(r["cost"] for r in trades if r["event"] == "overlay_sell"),
                cash_from_sales=math.fsum(r["notional"] - r["cost"] for r in trades if r["event"] == "overlay_sell"),
                overlay_exit_proceeds=math.fsum(r["extra_proceeds"] for r in redemptions),
                exit_cost=math.fsum(r["exit_cost"] for r in redemptions),
                treasury=math.fsum(r["treasury"] for r in redemptions),
                payout_shortfall=math.fsum(r["payout_shortfall"] for r in redemptions),
                clipped_exits=sum(r["payout_shortfall"] > EPS for r in redemptions),
                overlay_fills=len(trades), carry=carry, gas=math.fsum(r["gas"] for r in trades),
                minimum_core_coverage=[min(r["core_coverage"][i] for r in daily) for i in range(N)],
                minimum_share_coverage=[min(r["opening_floor_coverage"][i] for r in daily) for i in range(N)],
                maximum_wait=max(r["day"] - r["request_day"] for r in redemptions),
                days_over_credit=sum(r["credit_room"] < -EPS for r in daily),
                rejected_deposits=sum(r["event"] == "deposit_rejected" for r in events))


def frozen_tape(manifest_path):
    manifest = json.loads(manifest_path.read_text())
    if (manifest["feed"], manifest["timing"], manifest["n_days"]) != ("futures", "published", 1827):
        raise ValueError("expected 1,827 frozen futures/published closes")
    paths = {name.split("-")[3].upper(): manifest_path.parent / name for name in manifest["files"]}
    columns, hashes = [], {}
    for token in TOKENS:
        path = paths[token]
        with path.open(newline="") as file:
            rows = list(csv.DictReader(file))
        if [int(r["day"]) for r in rows] != list(range(manifest["n_days"])):
            raise ValueError(f"{token} has missing or repeated days")
        prices = [int(r["close_usd_micro"]) / 1e6 for r in rows]
        if min(prices) <= 0.:
            raise ValueError(f"{token} has a nonpositive quote")
        columns.append(prices)
        hashes[path.name] = hashlib.sha256(path.read_bytes()).hexdigest()
    return list(zip(*columns, strict=True)), dict(start=manifest["start"], end=manifest["end"], prices=hashes)


def scenario(prices, stress=False):
    """Inject a permanent joint repricing and a temporary liquidity and BUCK-premium shock."""
    recipe, _ = marks_and_core(prices, 1.)
    repricing = (.60, .65, .90, .55, 1.)
    stress_day = 1200
    effective_prices, markets = [], []
    for day, row in enumerate(prices):
        if stress and day >= stress_day:
            row = tuple(p * m for p, m in zip(row, repricing, strict=True))
        illiquid = stress and stress_day <= day < stress_day + 18
        strained = stress and stress_day <= day < stress_day + 42
        bvib = .88 if strained else 1.
        usd_per_buck = value(recipe, row) / bvib
        effective_prices.append(row)
        markets.append(Market(tuple(p / usd_per_buck for p in row), usd_per_buck, bvib,
                              k=.10 if strained else .50, fee=.02 if illiquid else .001,
                              exit_delay=12 if illiquid else 0,
                              exit_depth=80_000. if illiquid else 300_000. if strained else math.inf,
                              trade_depth=2_500. if illiquid else math.inf))
    return effective_prices, markets


def match_passive(prices, markets, run, deposits, exits, mean_debt):
    """Calibrate buy-and-hold allocations to the realized time-weighted principal.

    This is an ex-post comparison. Every trial buys the same definition mix
    at the end of warmup and from new subscription headroom. These purchases
    use no commodity timing signals.
    """
    low, high = 0., 1.
    for _ in range(20):
        mid = (low + high) / 2.
        result = simulate(prices, markets, replace(run, passive=mid), deposits, exits)
        if result["mean_debt"] < mean_debt:
            low = mid
        else:
            high = mid
    return min((low, high), key=lambda p: abs(simulate(prices, markets, replace(run, passive=p),
                                                      deposits, exits)["mean_debt"] - mean_debt))


def worked_example():
    # Same native recipe and two executable marks with the second BUCK at a premium.
    recipe = (.01, .02, .03, .04, .05)
    at_par = Market((20., 10., 20. / 3., 5., 4.), 1.)
    premium = Market((14., 9., 6., 4., 3.6), 1. / .84, bvib=.84)
    book = Book(recipe)
    first = book.deposit("first", 100., 0, at_par)
    strict = book.deposit("second", 50., 10, premium, strict_units=True)
    second = book.deposit("second", 50., 10, premium)
    before = dict(nav_per_share=book.nav(premium) / book.shares, cash=book.cash, shares=book.shares,
                  debt=book.core_debt, core=list(book.core))
    first_out = deepcopy(book)
    partial = first_out.exit("first", book.holders["first"].shares / 2., 12, 12, premium, math.inf, .25)
    after = dict(nav_per_share=first_out.nav(premium) / first_out.shares, cash=first_out.cash,
                 shares=first_out.shares, debt=first_out.core_debt, core=list(first_out.core))
    # The later receipt has more shares per contributed BUCK. Its first exit
    # exposes the shortage that the core floor prevents the keeper from selling.
    later = book.exit("second", book.holders["second"].shares / 2., 13, 13, premium, math.inf, .25)
    return dict(recipe=recipe, first=first, rejected_strict=strict, second=second,
                before_exit=before, exit=partial, after_exit=after, alternate_second_exits_first=later)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--warmup", type=int, default=WARMUP, help="closes before the first eligible overlay trade")
    parser.add_argument("--no-principal-caps", action="store_true",
                        help="disable the 2%% per-TOKEN and 5%% aggregate equity-relative principal caps")
    args = parser.parse_args()
    prices, inputs = frozen_tape(args.manifest)
    if not 1 <= args.warmup < len(prices) - 1:
        parser.error("--warmup must leave at least one day for trading after the first close")
    args.output.mkdir(parents=True, exist_ok=True)
    study = dict(inputs=inputs, worked=worked_example(), runs={})
    deposits = {0: [("first", 1_000_000.)], 1050: [("second", 250_000.)]}
    for label in ("historical", "stress"):
        stressed = label == "stress"
        tape, markets = scenario(prices, stressed)
        exits = {1200: [("first", .25)], 1201: [("second", .60)]}
        core = Run(warmup=args.warmup, principal_caps=not args.no_principal_caps)
        configs = {"core": core}
        for limit in (.05, .10):
            timely = replace(core, limit=limit)
            mean_debt = simulate(tape, markets, timely, deposits, exits)["mean_debt"]
            passive = match_passive(tape, markets, timely, deposits, exits, mean_debt)
            configs.update({f"timed-{limit:.0%}": timely, f"passive-{limit:.0%}": replace(timely, passive=passive)})
        for name, run in configs.items():
            result = simulate(tape, markets, run, deposits, exits, keep_records=True)
            (args.output / f"{label}-{name}.json").write_text(json.dumps(dict(config=asdict(run), **result),
                                                                          separators=(",", ":")) + "\n")
            study["runs"][f"{label}-{name}"] = dict(config=asdict(run), **result["summary"])
        for gas in (0., 5., 25.):
            for name, run in configs.items():
                if run.limit:
                    sensitivity = replace(run, gas=gas)
                    result = simulate(tape, markets, sensitivity, deposits, exits)
                    study["runs"][f"{label}-{name}-gas-{gas:g}"] = dict(config=asdict(sensitivity), **result)
    (args.output / "summary.json").write_text(json.dumps(study, indent=2, sort_keys=True) + "\n")


if __name__ == "__main__":
    main()
