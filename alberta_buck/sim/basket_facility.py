"""Combined BUCK basket facility: protected lending core, BuckCredit buffer, and capped AMM sleeve.

``--strategies`` runs the credit-funded strategies instead. Depositor equity
buys a fixed-quantity core. The basket pledges its TOKENs and issues BUCK to
fund full-range TOKEN/BUCK pool positions, which every strategy keeps, and
optionally a basket-proportional issuer book, covered calls on that book,
value rebalancing across the pools and fixed-term lending of core units.
Issued principal accrues Jubilee relief whether its BUCK is held or spent;
only BUCK the basket holds pays demurrage.
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import random
from dataclasses import asdict, dataclass, replace
from datetime import date, timedelta
from pathlib import Path

from alberta_buck.sim.basket_lending import (
    IDLE_FLOOR,
    LLTV,
    SCENARIOS,
    TERM_DAYS,
    Loan,
    Terms,
    borrow_rate,
    inventory as lending_inventory,
    settle as settle_loans,
)
from alberta_buck.sim.basket_overlay import (
    FEE,
    OUTSIDE_COST,
    TOKENS,
    WEIGHTS,
    TAPE_FEEDS,
    BasePools,
    RangePosition,
    historical_tape,
    marks_and_core,
)
from alberta_buck.sim.equity_basket import ME


@dataclass(frozen=True)
class FacilityConfig:
    name: str
    lend_cap: float
    amm_fraction: float
    credit_fraction: float
    buffer_fraction: float
    exit_mode: str  # "buffer-first" or "proportional"


CONFIGS = (
    FacilityConfig("hold", 0., 0., 0., 0., "proportional"),
    FacilityConfig("lend-15-prop", .15, 0., .15, .05, "proportional"),
    FacilityConfig("lend-15-wheel", .15, 0., .15, .05, "buffer-first"),
    FacilityConfig("lend-15-amm-5-wheel", .15, .05, .15, .05, "buffer-first"),
    FacilityConfig("lend-25-amm-5-wheel", .25, .05, .15, .05, "buffer-first"),
)


def simulate_facility(
    prices,
    equity: float,
    config: FacilityConfig,
    terms: Terms,
    seed: int = 41404,
    annual_cost: float = .02,
    relief_rate: float = .02,
    band: float = .02,
):
    """Simulate the combined basket facility on a daily price tape."""
    shock_day = len(prices) * 2 // 3
    if terms.paxg_jump:
        prices = [
            (*row[:-1], row[-1] * (1. + terms.paxg_jump))
            if shock_day <= day < shock_day + 14 else row
            for day, row in enumerate(prices)
        ]
    core_init, marks = marks_and_core(prices, equity)
    tok_marks = [m[:len(TOKENS)] for m in marks]
    n = len(TOKENS)

    # Protected core: optional capped AMM sleeve + idle TOKENs + isolated lending books.
    amm = BasePools(core_init, marks[0], config.amm_fraction) if config.amm_fraction > 0 else None
    idle = list(amm.idle) if amm is not None else list(core_init)
    if amm is not None:
        amm.idle = [0.] * n
    books: list[list[Loan]] = [[] for _ in range(n)]
    rates = [0.] * n

    # BuckCredit + Jubilee relief buffer.
    shares = 1.
    net_rate = max(0., annual_cost - relief_rate)
    credit_debt = equity * config.buffer_fraction
    buck_cash = credit_debt

    rng = random.Random(seed)
    peak_nav_ps = equity
    cum_interest = 0.
    cum_bad_debt = 0.
    cum_amm_fees = 0.
    cum_fin_cost = 0.
    cum_exec_cost = 0.
    cum_exit_cost = 0.
    liquidations = 0
    buffer_exits = 0
    prop_fallbacks = 0

    def _amm_tokens():
        if amm is None:
            return [0.] * n
        return amm.inventory()

    def _snapshot(mark):
        amm_tok = _amm_tokens()
        lent_owned = lending_inventory(idle, books, mark, terms)
        total_tok = [lent_owned[i] + amm_tok[i] for i in range(n)]
        tok_val = math.fsum(total_tok[i] * mark[i] for i in range(n))
        nav = tok_val + buck_cash - credit_debt
        return total_tok, amm_tok, nav

    for day, mark in enumerate(tok_marks):
        # 1. Accrue net financing cost on outstanding BuckCredit.
        if day > 0 and net_rate > 0 and credit_debt > 0:
            accrual = credit_debt * net_rate / 365.25
            credit_debt += accrual
            cum_fin_cost += accrual

        # 2. Settle AMM sleeve (if active) and sweep fees to idle.
        if amm is not None:
            _, amm_fees = amm.settle(mark)
            cum_amm_fees += amm_fees
            for i in range(n):
                idle[i] += amm.idle[i]
                amm.idle[i] = 0.

        # 3. Settle matured and liquidatable loans.
        demand = [q * terms.borrow_demand * rng.uniform(.16, .46) / TERM_DAYS for q in core_init]
        for i, price in enumerate(mark):
            books[i], returned, income, loss, count = settle_loans(books[i], day, price, rates[i], terms)
            idle[i] += returned
            cum_interest += income
            cum_bad_debt += loss
            liquidations += count

        # 4. Redemptions (routine biweekly + stress shock at 2/3 of tape).
        r_frac = .0002 if day and day % 14 == 0 else 0.
        if day == shock_day:
            r_frac += terms.redemption_shock
        r_frac = min(r_frac, .95)

        nav_ps_before = debt_ps_before = None
        core_ps_before = None
        exit_cost_today = 0.
        if r_frac > 0:
            tok_b, _, nav_b = _snapshot(mark)
            nav_ps_before = nav_b / shares
            debt_ps_before = credit_debt / shares
            core_ps_before = [q / shares for q in tok_b]

            claim = nav_b * r_frac
            credit_cap = equity * shares * config.credit_fraction
            avail_buck = buck_cash + max(0., credit_cap - credit_debt)

            if config.exit_mode == "buffer-first" and claim <= avail_buck:
                # Pay small redemption immediately from BUCK buffer (+ BuckCredit room).
                buffer_exits += 1
                if claim > buck_cash:
                    draw = claim - buck_cash
                    credit_debt += draw
                    buck_cash += draw
                buck_cash -= claim
                shares *= (1. - r_frac)
            else:
                # Proportional release of idle, AMM, lending claims, BUCK cash, and BuckCredit debt.
                if config.exit_mode == "buffer-first":
                    prop_fallbacks += 1
                keep = 1. - r_frac
                rel_tok = [0.] * n
                for i in range(n):
                    rel_tok[i] += idle[i] * r_frac
                    idle[i] *= keep
                    for loan in books[i]:
                        rel_tok[i] += (loan.owed if loan.liquidatable_since is None
                                       else loan.recoverable(mark[i], terms)) * r_frac
                        loan.principal *= keep
                        loan.owed *= keep
                        loan.collateral *= keep
                if amm is not None:
                    for (i, j), pool in amm.pools.items():
                        l_rem = pool.liq.get(ME, 0.) * r_frac
                        x, y = pool.remove(ME, l_rem)
                        rel_tok[i] += x
                        rel_tok[j] += y
                buck_cash *= keep
                credit_debt *= keep
                gross_tok = math.fsum(rel_tok[i] * mark[i] for i in range(n))
                exit_cost_today = gross_tok * OUTSIDE_COST
                cum_exit_cost += exit_cost_today
                shares *= keep

        # 5. Work Wheel maintenance: repay excess credit from surplus idle TOKENs, top up buffer, lend.
        target_buffer = equity * shares * config.buffer_fraction
        credit_cap = equity * shares * config.credit_fraction

        if credit_debt > target_buffer + 1e-6:
            # First use any excess buck_cash above target_buffer.
            excess_cash = max(0., buck_cash - target_buffer)
            repay = min(excess_cash, credit_debt - target_buffer)
            buck_cash -= repay
            credit_debt -= repay

        if credit_debt > target_buffer + 1e-6:
            # Sell surplus idle TOKENs (keeping at least IDLE_FLOOR of target) to retire excess debt.
            need = credit_debt - target_buffer
            surplus_vals = [
                max(0., idle[i] - core_init[i] * shares * IDLE_FLOOR) * mark[i]
                for i in range(n)
            ]
            total_surplus = math.fsum(surplus_vals)
            if total_surplus > 0:
                gross_sell = min(total_surplus, need / (1. - OUTSIDE_COST))
                frac = gross_sell / total_surplus
                for i in range(n):
                    tok_sell = (surplus_vals[i] * frac) / mark[i]
                    idle[i] -= tok_sell
                cost = gross_sell * OUTSIDE_COST
                cum_exec_cost += cost
                repay = min(credit_debt, gross_sell - cost)
                credit_debt -= repay

        if buck_cash < target_buffer and credit_debt < credit_cap:
            draw = min(target_buffer - buck_cash, credit_cap - credit_debt)
            credit_debt += draw
            buck_cash += draw

        # Originate new isolated TOKEN loans within lend_cap and IDLE_FLOOR.
        principal = [math.fsum(loan.principal for loan in loans) for loans in books]
        for i, (price, target) in enumerate(zip(mark, core_init, strict=True)):
            cap_units = target * shares * config.lend_cap
            avail_units = min(cap_units - principal[i], idle[i] - target * shares * IDLE_FLOOR)
            amount = min(avail_units, demand[i] * shares * max(.2, 1. - rates[i] / .30))
            if amount > 0:
                idle[i] -= amount
                principal[i] += amount
                books[i].append(Loan(amount, amount, amount * price / terms.initial_ltv, day + TERM_DAYS))
            rates[i] = borrow_rate(min(1., principal[i] / cap_units)) if cap_units > 0 else 0.

        total_tok, _, nav = _snapshot(mark)
        nav_ps = nav / shares
        peak_nav_ps = max(peak_nav_ps, nav_ps)
        debt_ps = credit_debt / shares
        core_ps = [q / shares for q in total_tok]
        deficits = {f"deficit_{sym}": q / tgt - 1. for sym, q, tgt in zip(TOKENS, core_ps, core_init, strict=True)}
        worst_def = min(deficits.values())
        outside_band = int(any(abs(v) > band for v in deficits.values()))

        yield dict(
            day=day,
            shares=shares,
            nav_buck=nav,
            nav_per_share=nav_ps,
            share_return=nav_ps / equity - 1.,
            drawdown=nav_ps / peak_nav_ps - 1.,
            credit_debt_buck=credit_debt,
            debt_per_share=debt_ps,
            buck_cash=buck_cash,
            lent_buck=math.fsum(principal[i] * mark[i] for i in range(n)),
            cum_interest_buck=cum_interest,
            cum_bad_debt_buck=cum_bad_debt,
            cum_amm_fees_buck=cum_amm_fees,
            cum_fin_cost_buck=cum_fin_cost,
            cum_exec_cost_buck=cum_exec_cost,
            cum_exit_cost_buck=cum_exit_cost,
            liquidations=liquidations,
            buffer_exits=buffer_exits,
            prop_fallbacks=prop_fallbacks,
            worst_deficit=worst_def,
            outside_band=outside_band,
            nav_ps_shift=(nav_ps - nav_ps_before) / equity if nav_ps_before is not None else 0.,
            debt_ps_shift=(debt_ps - debt_ps_before) / equity if debt_ps_before is not None else 0.,
            max_core_ps_shift=max(abs(a / b - 1.) for a, b in zip(core_ps, core_ps_before, strict=True))
            if core_ps_before is not None else 0.,
            **deficits,
        )


@dataclass(frozen=True)
class Strategy:
    """Credit-funded positions per unit of depositor equity, on a fixed-quantity core."""
    name: str
    pool: float = .20          # BUCK issued into full-range TOKEN/BUCK pools (half buys TOKEN)
    book: float = 0.           # BUCK issued and spent on extra units in the core's proportions
    rebalance_band: float = 0.  # relative drift of a pool's value share that restores the weights
    calls: float = 0.          # call notional written per period, covered by book units
    lend: float = 0.           # share of each core TOKEN kept on fixed-term loan
    tilt_band: float = .10     # relative drift from the tilted book weights that trades the book


@dataclass(frozen=True)
class Market:
    """Rates, frictions and venue assumptions shared by every strategy."""
    relief_rate: float = .02
    relief_coverage: float = 1.  # relief actually paid over the 2% target
    demurrage: float = .02
    k: float = .75
    noise_turnover: float = 0.   # uninformed volume per day over pool value
    lend_apr: float = .01
    lend_term: int = 7
    exit_cap: float = .20        # share of outstanding shares paid per day
    call_otm: float = .10
    call_days: int = 30
    call_vrp: float = .10        # implied over trailing realized volatility
    retire_basis: float = 0.     # premium paid per BUCK of principal retired on exit
    accumulation_grain: float = 0.  # optional minimum accumulation trade in whole BUCK


STRATEGIES = (
    Strategy("core-only", pool=0.),
    Strategy("pool-20"),
    Strategy("pool-20-rebal", rebalance_band=.10),
    Strategy("pool-20-book-50", book=.50),
    Strategy("pool-20-book-50-calls-10", book=.50, calls=.10),
    Strategy("pool-20-lend-45", lend=.45),
    Strategy("all", book=.50, rebalance_band=.10, calls=.10, lend=.45),
)
COUNTERS = ("relief", "demurrage", "arb_fees", "noise_fees", "interest", "bad_debt", "premium",
            "payout", "exec_cost", "rebalance_cost", "exit_cost", "exit_credit", "tilt_cost",
            "acc_cost", "acc_pnl", "acc_interest", "acc_bad_debt")


def full_range(tokens: float, price: float) -> RangePosition:
    """A full-range TOKEN/BUCK position holding ``tokens`` and their value in BUCK."""
    sqrt_p = math.sqrt(price)
    return RangePosition(price * 1e-12, price * 1e12, sqrt_p, tokens * sqrt_p)


def call_price(spot: float, strike: float, years: float, vol: float) -> float:
    """Black-Scholes call value with zero carry."""
    if vol <= 0 or years <= 0:
        return max(0., spot - strike)
    d1 = (math.log(spot / strike) + vol * vol * years / 2) / (vol * math.sqrt(years))
    d2 = d1 - vol * math.sqrt(years)
    cdf = lambda x: .5 * (1. + math.erf(x / math.sqrt(2.)))  # noqa: E731
    return spot * cdf(d1) - strike * cdf(d2)


def simulate_strategy(prices, equity: float, strategy: Strategy, market: Market = Market(),
                      terms: Terms = SCENARIOS["base"], tilt=None, gate=None, pool_tilt=False,
                      accumulate=None):
    """Simulate one credit-funded strategy on a daily tape; yield one row per day.

    ``tilt(day)`` may return a multiplier per TOKEN on the core's current
    value shares; the issuer book trades to those weights once any holding
    drifts more than ``strategy.tilt_band`` from them, never below the units
    its open calls cover. With ``pool_tilt`` the pool rebalancing targets the
    same weights. ``gate(day, i)`` decides whether TOKEN ``i`` may be written.

    ``accumulate`` holds a separate sleeve of TOKENs bought with issued BUCK.
    Each day ``accumulate.targets(day, mark, held, budget)`` returns the units
    to own, given the units owned and the BUCK value the sleeve may hold:
    ``budget`` is the basket's credit headroom with the sleeve itself removed.
    With a positive ``market.accumulation_grain``, the planner also receives
    ``grain`` in whole BUCK and the simulator skips trades at or below it.
    Purchases issue BUCK at the close. Sales come from idle units at once and
    from loans as they mature; ``accumulate.lend`` of the owned units is kept
    on ``accumulate.term``-day loans, originated as a ladder and never while
    the TOKEN is being sold down.

    The core holds the published units per share. Pool and book TOKENs are
    bought with issued BUCK, so they carry no quantity obligation. Exits are
    batched, capped at ``market.exit_cap`` of outstanding shares a day and
    limited by idle core units; each paid share takes its core units in kind
    and its proportional pools, book, cash and principal.
    """
    shock_day = len(prices) * 2 // 3
    if terms.paxg_jump:
        prices = [(*row[:-1], row[-1] * (1. + terms.paxg_jump))
                  if shock_day <= day < shock_day + 14 else row for day, row in enumerate(prices)]
    core, marks = marks_and_core(prices, equity)
    n = len(TOKENS)
    marks = [m[:n] for m in marks]
    idle = list(core)
    books: list[list[Loan]] = [[] for _ in range(n)]
    extra = [0.] * n
    pools: list[RangePosition | None] = [None] * n
    hold = [(0., 0.)] * n
    calls: list[tuple[float, float, int, float] | None] = [None] * n  # units, strike, expiry, vol
    logs: list[list[float]] = [[] for _ in range(n)]
    acc = [0.] * n
    acc_books: list[list[Loan]] = [[] for _ in range(n)]
    cash = debt = 0.
    shares = 1.
    queue: list[list[float]] = []
    cum = dict.fromkeys(COUNTERS, 0.)
    rebalances = liquidations = exercised = max_wait = tilts = 0
    peak = equity
    min_headroom = math.inf
    grain = market.accumulation_grain
    grain_arg = {"grain": grain} if grain else {}

    def charge(amount):
        nonlocal cash, debt
        paid = min(cash, amount)
        cash -= paid
        debt += amount - paid

    opening = marks[0]
    if strategy.pool > 0:
        issued = strategy.pool * equity
        spend = issued / 2.
        debt += issued
        for i in range(n):
            units = spend * WEIGHTS[i] * (1. - OUTSIDE_COST) / opening[i]
            pools[i] = full_range(units, opening[i])
            hold[i] = (units, units * opening[i])
        cash += issued - spend - math.fsum(b for _, b in hold)
        cum["exec_cost"] += spend * OUTSIDE_COST
    if strategy.book > 0:
        issued = strategy.book * equity
        debt += issued
        for i in range(n):
            extra[i] += issued * WEIGHTS[i] * (1. - OUTSIDE_COST) / opening[i]
        cum["exec_cost"] += issued * OUTSIDE_COST

    for day, mark in enumerate(marks):
        for i in range(n):
            logs[i].append(math.log(mark[i]))
        pool_amounts = [pos.amounts() if pos else (0., 0.) for pos in pools]
        if day:
            relief = debt * market.relief_rate * market.relief_coverage / 365.25
            debt -= relief
            cum["relief"] += relief
            held = cash + math.fsum(b for _, b in pool_amounts)
            demurrage = held * market.demurrage / 365.25
            cum["demurrage"] += demurrage
            charge(demurrage)

        # Outside arbitrage moves each pool to today's close; uninformed flow pays the fee only.
        for i, pos in enumerate(pools):
            if pos is None:
                continue
            _, fee_tok, fee_buck = pos.arb_to(mark[i])
            extra[i] += fee_tok
            cash += fee_buck
            cum["arb_fees"] += fee_tok * mark[i] + fee_buck
            if market.noise_turnover:
                tok, buck = pos.amounts()
                fee = FEE * market.noise_turnover * (tok * mark[i] + buck)
                cash += fee
                cum["noise_fees"] += fee

        for i in range(n):
            books[i], returned, income, loss, count = settle_loans(books[i], day, mark[i], market.lend_apr, terms)
            idle[i] += returned
            cum["interest"] += income
            cum["bad_debt"] += loss
            liquidations += count
            if accumulate is not None:
                if day:
                    owned = acc[i] + math.fsum(loan.owed for loan in acc_books[i])
                    cum["acc_pnl"] += owned * (mark[i] - marks[day - 1][i])
                acc_books[i], returned, income, loss, count = settle_loans(
                    acc_books[i], day, mark[i], market.lend_apr, terms)
                acc[i] += returned
                cum["acc_interest"] += income
                cum["acc_bad_debt"] += loss
                liquidations += count

        for i, call in enumerate(calls):
            if call is not None and day >= call[2]:
                units, strike, _, _ = call
                if mark[i] > strike:
                    # Deliver the written units at the strike and buy them back at the close.
                    payout = units * (mark[i] - strike + mark[i] * OUTSIDE_COST)
                    charge(payout)
                    cum["payout"] += payout
                    exercised += 1
                calls[i] = None

        multipliers = tilt(day) if tilt is not None else None
        if multipliers is not None:
            neutral = [q * p for q, p in zip(core, mark, strict=True)]
            neutral = [v / math.fsum(neutral) for v in neutral]
            weights = [v * m for v, m in zip(neutral, multipliers, strict=True)]
            weights = [w / math.fsum(weights) for w in weights]
        else:
            weights = None

        if weights is not None and strategy.book > 0:
            values = [q * p for q, p in zip(extra, mark, strict=True)]
            total = math.fsum(values)
            # Drift is measured against each TOKEN's untilted share, so a tilt toward zero stays well posed.
            if total > 0 and max(abs(v / total - w) / u for v, w, u in zip(values, weights, neutral)) > strategy.tilt_band:
                traded = 0.
                for i in range(n):
                    target = max(weights[i] * total / mark[i], calls[i][0] if calls[i] is not None else 0.)
                    traded += abs(target - extra[i]) * mark[i]
                    cash += (extra[i] - target) * mark[i]
                    extra[i] = target
                if cash < 0:
                    # Units kept for open calls were bought with fresh issuance.
                    debt -= cash
                    cash = 0.
                cost = traded * OUTSIDE_COST
                charge(cost)
                cum["tilt_cost"] += cost
                tilts += 1

        if strategy.rebalance_band > 0 and pools[0] is not None:
            values = [pos.amounts()[0] * mark[i] + pos.amounts()[1] for i, pos in enumerate(pools)]
            total = math.fsum(values)
            targets = [w * total for w in (weights if pool_tilt and weights is not None else WEIGHTS)]
            if max(abs(v / t - 1.) for v, t in zip(values, targets, strict=True)) > strategy.rebalance_band:
                traded = 0.
                for i, pos in enumerate(pools):
                    per_l = mark[i] / pos.sqrt_p + pos.sqrt_p
                    new_l = targets[i] / per_l
                    traded += abs(new_l - pos.L) / pos.sqrt_p * mark[i]
                    pos.L = new_l
                cost = traded * OUTSIDE_COST
                charge(cost)
                cum["rebalance_cost"] += cost
                rebalances += 1

        if accumulate is not None:
            held = lending_inventory(acc, acc_books, mark, terms)
            sleeve = math.fsum(q * p for q, p in zip(held, mark, strict=True))
            tokens = [q + e + (pools[i].amounts()[0] if pools[i] else 0.) + h for i, (q, e, h) in enumerate(
                zip(lending_inventory(idle, books, mark, terms), extra, held, strict=True))]
            pool_buck = math.fsum(pos.amounts()[1] for pos in pools if pos)
            headroom = market.k * math.fsum(q * p for q, p in zip(tokens, mark, strict=True)) + pool_buck + cash - debt
            targets = accumulate.targets(day, mark, held, max(0., headroom + (1. - market.k) * sleeve), **grain_arg)
            for i in range(n):
                units = targets[i] - held[i]
                if units > 1e-12 and units * mark[i] > grain:
                    cost = units * mark[i] * OUTSIDE_COST
                    charge(units * mark[i] + cost)
                    cum["acc_cost"] += cost
                    acc[i] += units
                elif units < -1e-12:
                    sold = min(-units, acc[i])
                    if sold * mark[i] > grain:
                        acc[i] -= sold
                        cash += sold * mark[i] * (1. - OUTSIDE_COST)
                        cum["acc_cost"] += sold * mark[i] * OUTSIDE_COST
                outstanding = math.fsum(loan.principal for loan in acc_books[i])
                target = accumulate.lend * targets[i]
                if units >= -1e-12 and target > outstanding:
                    amount = min(target - outstanding, target / accumulate.term, acc[i])
                    if amount > 1e-12:
                        acc[i] -= amount
                        acc_books[i].append(Loan(amount, amount, amount * mark[i] / terms.initial_ltv,
                                                 day + accumulate.term))

        # Exits: queue requests, pay a prorated batch within the cap and idle core units.
        requested = .0002 if day and day % 14 == 0 else 0.
        if day == shock_day:
            requested += terms.redemption_shock
        if requested:
            queue.append([day, requested * shares])
        pending = math.fsum(q[1] for q in queue)
        nav_ps_before = None
        if pending > 0:
            owned = lending_inventory(idle, books, mark, terms)
            per_share = [q / shares for q in owned]
            liquid = min((idle[i] / per_share[i] for i in range(n) if per_share[i] > 0), default=0.)
            paid = min(pending, market.exit_cap * shares, liquid)
            if paid > 1e-12:
                nav_ps_before = _strategy_nav(idle, books, extra, pools, calls, cash, debt, mark, terms,
                                              day, acc, acc_books) / shares
                r = paid / shares
                for q in queue:
                    q[1] -= q[1] * paid / pending
                for i in range(n):
                    idle[i] -= per_share[i] * paid
                released = cash * r
                cash -= released
                for i, pos in enumerate(pools):
                    if pos is not None:
                        tok, buck = pos.scale(1. - r)
                        released += tok * mark[i] * (1. - OUTSIDE_COST) + buck
                        cum["exit_cost"] += tok * mark[i] * OUTSIDE_COST
                        hold[i] = (hold[i][0] * (1. - r), hold[i][1] * (1. - r))
                    units = extra[i] * r + acc[i] * r
                    extra[i] -= extra[i] * r
                    acc[i] -= acc[i] * r
                    for loan in acc_books[i]:
                        # The exiting share takes its part of each sleeve loan as a sold claim.
                        units += loan.owed * r
                        loan.principal *= 1. - r
                        loan.owed *= 1. - r
                        loan.collateral *= 1. - r
                    released += units * mark[i] * (1. - OUTSIDE_COST)
                    cum["exit_cost"] += units * mark[i] * OUTSIDE_COST
                    if calls[i] is not None:
                        written, strike, expiry, vol = calls[i]
                        released -= written * r * call_price(mark[i], strike, (expiry - day) / 365.25, vol)
                        calls[i] = (written * (1. - r), strike, expiry, vol)
                retired = debt * r
                debt -= retired
                released -= retired * (1. + market.retire_basis)
                cum["exit_cost"] += retired * market.retire_basis
                cum["exit_credit"] += released
                shares -= paid
            for q in queue:
                if q[1] <= 1e-12:
                    max_wait = max(max_wait, day - int(q[0]))
            queue = [q for q in queue if q[1] > 1e-12]
            if queue:
                max_wait = max(max_wait, day - int(queue[0][0]))

        if not queue and strategy.lend > 0:
            # Originate at most 1/term of the target a day so that maturities form a ladder.
            for i in range(n):
                target = strategy.lend * core[i] * shares
                outstanding = math.fsum(loan.principal for loan in books[i])
                amount = min(target - outstanding, target / market.lend_term, idle[i])
                if amount > 1e-12:
                    idle[i] -= amount
                    books[i].append(Loan(amount, amount, amount * mark[i] / terms.initial_ltv,
                                         day + market.lend_term))

        if strategy.calls > 0 and day >= 365 and day % market.call_days == 0:
            for i in range(n):
                units = min(strategy.calls * core[i] * shares, extra[i])
                if calls[i] is not None or units <= 0 or (gate is not None and not gate(day, i)):
                    continue
                window = logs[i][-366:]
                steps = [b - a for a, b in zip(window, window[1:])]
                vol = math.sqrt(math.fsum(s * s for s in steps) * 365.25 / len(steps)) * (1. + market.call_vrp)
                strike = mark[i] * (1. + market.call_otm)
                premium = units * call_price(mark[i], strike, market.call_days / 365.25, vol)
                cash += premium
                cum["premium"] += premium
                calls[i] = (units, strike, day + market.call_days, vol)

        # Held BUCK pays demurrage and relief is at most as large, so surplus cash retires principal.
        retire = min(cash, debt)
        cash -= retire
        debt -= retire
        nav = _strategy_nav(idle, books, extra, pools, calls, cash, debt, mark, terms, day, acc, acc_books)
        nav_ps = nav / shares
        peak = max(peak, nav_ps)
        owned = lending_inventory(idle, books, mark, terms)
        held = lending_inventory(acc, acc_books, mark, terms)
        tokens = [owned[i] + extra[i] + held[i] + (pools[i].amounts()[0] if pools[i] else 0.) for i in range(n)]
        pool_buck = math.fsum(pos.amounts()[1] for pos in pools if pos)
        headroom = market.k * math.fsum(q * p for q, p in zip(tokens, mark, strict=True)) + pool_buck + cash - debt
        min_headroom = min(min_headroom, headroom / (equity * shares))
        pool_value = math.fsum(pos.amounts()[0] * mark[i] + pos.amounts()[1] for i, pos in enumerate(pools) if pos)
        lent = math.fsum(math.fsum(loan.principal for loan in books[i]) * mark[i] for i in range(n))
        deficits = {f"deficit_{sym}": owned[i] / (core[i] * shares) - 1. for i, sym in enumerate(TOKENS)}
        yield dict(
            day=day, shares=shares, nav_per_share=nav_ps, share_return=nav_ps / equity - 1.,
            drawdown=nav_ps / peak - 1., debt_per_share=debt / shares, cash_buck=cash,
            pool_buck=pool_value, pool_vs_hold_buck=pool_value - math.fsum(
                u * mark[i] + b for i, (u, b) in enumerate(hold)),
            book_buck=math.fsum(q * p for q, p in zip(extra, mark, strict=True)),
            acc_buck=math.fsum(q * p for q, p in zip(held, mark, strict=True)),
            acc_lent_buck=math.fsum(math.fsum(loan.owed for loan in acc_books[i]) * mark[i] for i in range(n)),
            **{f"acc_{sym}": held[i] for i, sym in enumerate(TOKENS)},
            lent_share=lent / math.fsum(q * p for q, p in zip(owned, mark, strict=True)),
            headroom_per_equity=headroom / (equity * shares), min_headroom=min_headroom,
            pending_shares=math.fsum(q[1] for q in queue), max_wait=max_wait,
            nav_ps_shift=(nav_ps - nav_ps_before) / equity if nav_ps_before is not None else 0.,
            rebalances=rebalances, liquidations=liquidations, calls_exercised=exercised, tilts=tilts,
            worst_deficit=min(deficits.values()),
            **{f"cum_{k}_buck": v for k, v in cum.items()}, **deficits,
        )


def _strategy_nav(idle, books, extra, pools, calls, cash, debt, mark, terms, day, acc=None, acc_books=None):
    owned = lending_inventory(idle, books, mark, terms)
    value = math.fsum((owned[i] + extra[i]) * mark[i] for i in range(len(mark)))
    if acc is not None:
        held = lending_inventory(acc, acc_books, mark, terms)
        value += math.fsum(q * p for q, p in zip(held, mark, strict=True))
    for i, pos in enumerate(pools):
        if pos is not None:
            tok, buck = pos.amounts()
            value += tok * mark[i] + buck
    for i, call in enumerate(calls):
        if call is not None:
            written, strike, expiry, vol = call
            value -= written * call_price(mark[i], strike, (expiry - day) / 365.25, vol)
    return value + cash - debt


def annualized(total: float, days: int) -> float:
    return (1. + total) ** (365.25 / max(1, days - 1)) - 1.


def _strategy_line(tape, label, rows, equity):
    last = rows[-1]
    years = (len(rows) - 1) / 365.25
    scale = 1e6 / equity / years

    def per_year(key):
        return last[f"cum_{key}_buck"] * scale

    costs = per_year("exec_cost") + per_year("rebalance_cost")
    return (f"| {tape} | {label} | {annualized(last['share_return'], len(rows)):+.2%} "
            f"| {last['share_return']:+.2%} | {min(r['drawdown'] for r in rows):+.2%} "
            f"| {min(r['worst_deficit'] for r in rows):+.2%} | {per_year('relief'):,.0f} "
            f"| {-per_year('demurrage'):,.0f} | {per_year('arb_fees') + per_year('noise_fees'):,.0f} "
            f"| {last['pool_vs_hold_buck'] * scale:+,.0f} | {per_year('interest') - per_year('bad_debt'):+,.0f} "
            f"| {per_year('premium') - per_year('payout'):+,.0f} | {-costs:,.0f} "
            f"| {last['min_headroom']:.2f} | {last['max_wait']} |")


STRATEGY_HEADER = (
    "| Tape | Strategy | Annualized | Total | Drawdown | Worst core deficit | Relief | Demurrage "
    "| Pool fees | Pools vs hold | Lending net | Calls net | Trade costs | Min headroom | Max wait (d) |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
)


def run_strategy_report(output: Path, equity: float, days: int = 3653, feeds=("point", "proxy", "bridged")):
    """Run the strategy matrix; the first feed carries the sensitivity and stress sections."""
    output.mkdir(parents=True)
    tapes = {feed: historical_tape(days, feed) for feed in feeds}
    primary = feeds[0]
    summary = [
        "# Credit-funded strategies on a fixed-quantity BUCK basket core", "",
        f"{days} daily closes. Flows are BUCK per 1M opening equity per year. Relief accrues on all issued",
        "principal; demurrage applies to BUCK held in the wallet and the pools' BUCK sides. Headroom is",
        "K times all TOKEN value plus held BUCK less principal, per unit equity.", "",
    ]
    inputs = dict(equity=equity, days=days, fee=FEE, outside_cost=OUTSIDE_COST, lltv=LLTV,
                  tapes={k: v[1] for k, v in tapes.items()},
                  strategies=[asdict(s) for s in STRATEGIES], market=asdict(Market()), sections={})

    def run(section, label, prices, strategy, market, terms, tape):
        rows = list(simulate_strategy(prices, equity, strategy, market, terms))
        start = date.fromisoformat(tapes[tape][1]["start"])
        slug = f"{section}-{tape}-{label}".replace(" ", "_").replace("/", "_").replace("%", "pct")
        with (output / f"{slug}.csv").open("w", newline="") as stream:
            writer = csv.DictWriter(stream, ["date", *rows[0]])
            writer.writeheader()
            for row in rows:
                writer.writerow(dict(date=start + timedelta(days=row["day"]), **row))
        inputs["sections"].setdefault(section, []).append(
            dict(tape=tape, label=label, strategy=asdict(strategy), market=asdict(market), terms=asdict(terms)))
        return rows

    base = SCENARIOS["base"]
    for coverage in (1., .63):
        market = Market(relief_coverage=coverage)
        summary.extend([f"## Strategies, relief paid at {coverage:.0%} of target", "", *STRATEGY_HEADER])
        for tape, (prices, _) in tapes.items():
            for s in STRATEGIES:
                rows = run(f"main-relief{int(coverage * 100)}", s.name, prices, s, market, base, tape)
                summary.append(_strategy_line(tape, s.name, rows, equity))
        summary.append("")

    summary.extend([f"## Pool size and uninformed flow ({primary} tape, full relief)", "", *STRATEGY_HEADER])
    prices = tapes[primary][0]
    for pool in (.10, .20, .50):
        for turnover in (0., .01, .05):
            s = Strategy(f"pool-{int(pool * 100)}", pool=pool)
            label = f"pool-{int(pool * 100)} turnover {turnover:.0%}/d"
            rows = run("pool-flow", label, prices, s, Market(noise_turnover=turnover), base, primary)
            summary.append(_strategy_line(primary, label, rows, equity))

    summary.extend(["", f"## Issuer book size and relief coverage ({primary} tape)", "", *STRATEGY_HEADER])
    for book in (.25, .50, 1.):
        for coverage in (1., .63, 0.):
            s = Strategy(f"pool-20-book-{int(book * 100)}", book=book)
            label = f"{s.name} relief {coverage:.0%}"
            rows = run("book", label, prices, s, Market(relief_coverage=coverage), base, primary)
            summary.append(_strategy_line(primary, label, rows, equity))

    summary.extend(["", "## Covered calls on the issuer book (pool-20, book-50, calls-10)", "",
                    *STRATEGY_HEADER])
    for tape in feeds:
        for otm in (.05, .10):
            for vrp in (0., .10, .25):
                s = Strategy("pool-20-book-50-calls-10", book=.50, calls=.10)
                label = f"calls {otm:.0%} OTM vrp {vrp:.0%}"
                rows = run("calls", label, tapes[tape][0], s, Market(call_otm=otm, call_vrp=vrp), base, tape)
                summary.append(_strategy_line(tape, label, rows, equity))

    summary.extend([
        "", f"## Stress: 60% PAXG jump and a 78% exit request at two-thirds of the tape ({primary} tape)", "",
        "Exits pay at most the daily cap of outstanding shares. Loans mature after the term and pause",
        "while exits are queued. The (1-c)^T column is the largest lent share that never delays an exit.",
        "Relief is paid at 63% of target and retired principal costs a 7.8% BUCK premium.", "",
        "| Strategy | Loan LTV | Cap/day | Term | (1-c)^T | Annualized | Drawdown | Worst core deficit "
        "| Bad debt | Liquidations | Max wait (d) | Exit costs | Max NAV/sh shift | Min headroom |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ])
    stress = SCENARIOS["stress-gap"]
    cases = [(s, stress) for s in (Strategy("pool-20"), Strategy("pool-20-book-50", book=.50),
                                   Strategy("pool-20-lend-25", lend=.25), Strategy("pool-20-lend-45", lend=.45),
                                   Strategy("all", book=.50, rebalance_band=.10, calls=.10, lend=.45))]
    cases.append((Strategy("pool-20-lend-45", lend=.45), replace(stress, initial_ltv=.55)))
    for s, terms in cases:
        for cap, term in ((.20, 3), (.20, 7), (.10, 7)):
            market = Market(relief_coverage=.63, exit_cap=cap, lend_term=term, retire_basis=.078)
            label = f"{s.name} ltv {terms.initial_ltv:.0%} cap {cap:.0%} term {term}d"
            rows = run("stress", label, prices, s, market, terms, primary)
            last = rows[-1]
            summary.append(
                f"| {s.name} | {terms.initial_ltv:.0%} | {cap:.0%} | {term} d | {(1. - cap) ** term:.1%} "
                f"| {annualized(last['share_return'], len(rows)):+.2%} | {min(r['drawdown'] for r in rows):+.2%} "
                f"| {min(r['worst_deficit'] for r in rows):+.2%} | {last['cum_bad_debt_buck']:,.0f} "
                f"| {last['liquidations']:,} | {last['max_wait']} | {last['cum_exit_cost_buck']:,.0f} "
                f"| {max(abs(r['nav_ps_shift']) for r in rows):.4%} | {last['min_headroom']:.2f} |")

    summary.extend(["", f"## Lending rate regimes (pool-20-lend-45, {primary} tape, base terms)", "",
                    *STRATEGY_HEADER])
    for apr in (.0025, .01, .04):
        label = f"lend-45 at {apr:.2%} APR"
        rows = run("lend-apr", label, prices, Strategy("pool-20-lend-45", lend=.45), Market(lend_apr=apr), base,
                   primary)
        summary.append(_strategy_line(primary, label, rows, equity))

    (output / "inputs.json").write_text(json.dumps(inputs, indent=2) + "\n")
    (output / "summary.md").write_text("\n".join(summary) + "\n")
    print("\n".join(summary))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--strategies", action="store_true",
                        help="run the credit-funded strategy matrix instead of the lending facility")
    parser.add_argument("--days", type=int, choices=(1827, 3653), default=3653)
    parser.add_argument("--seed", type=int, default=41404)
    parser.add_argument("--equity", type=float, default=1_000_000)
    parser.add_argument("--annual-cost", type=float, default=.02)
    parser.add_argument("--relief-rate", type=float, default=.02)
    parser.add_argument("--feed", choices=TAPE_FEEDS, default="point",
                        help="price tape: point or proxy (quotes.feed), or the bridged hist- tapes")
    args = parser.parse_args()
    if not math.isfinite(args.equity) or args.equity <= 0:
        parser.error("equity must be finite and positive")
    if args.strategies:
        others = tuple(f for f in ("point", "proxy", "bridged") if f != args.feed)
        run_strategy_report(args.output, args.equity, args.days, (args.feed, *others))
        return
    args.output.mkdir(parents=True)

    summary = [
        "# Combined BUCK basket facility: protected lending core, BuckCredit buffer, and capped AMM sleeve",
        "",
        f"Net BuckCredit financing rate: {max(0., args.annual_cost - args.relief_rate):.2%} "
        f"(annual cost {args.annual_cost:.2%}, Jubilee relief {args.relief_rate:.2%}).",
        "",
        "| Tape | Scenario | Config | Share return | Drawdown | Worst deficit | Interest | Bad debt | AMM fees | Buffer/Prop exits | Max debt/sh shift |",
        "|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    inputs = {}
    selected_scenarios = ("base", "thin-demand", "stress-gap")
    for days in (1827, 3653):
        prices, tape = historical_tape(days, args.feed)
        inputs[days] = tape
        start = date.fromisoformat(tape["start"])
        for scen_name in selected_scenarios:
            terms = SCENARIOS[scen_name]
            for cfg in CONFIGS:
                rows = list(simulate_facility(
                    prices, args.equity, cfg, terms, seed=args.seed,
                    annual_cost=args.annual_cost, relief_rate=args.relief_rate,
                ))
                csv_path = args.output / f"{days}d-{scen_name}-{cfg.name}.csv"
                with csv_path.open("w", newline="") as stream:
                    writer = csv.DictWriter(stream, ["date", *rows[0]])
                    writer.writeheader()
                    for row in rows:
                        writer.writerow(dict(date=start + timedelta(days=row["day"]), **row))
                last = rows[-1]
                dd = min(r["drawdown"] for r in rows)
                wdef = min(r["worst_deficit"] for r in rows)
                dshift = max(abs(r["debt_ps_shift"]) for r in rows)
                summary.append(
                    f"| {days}d | {scen_name} | {cfg.name} | {last['share_return']:+.2%} "
                    f"| {dd:+.2%} | {wdef:+.2%} | {last['cum_interest_buck']:,.0f} "
                    f"| {last['cum_bad_debt_buck']:,.0f} | {last['cum_amm_fees_buck']:,.0f} "
                    f"| {last['buffer_exits']}/{last['prop_fallbacks']} | {dshift:.4%} |"
                )

    (args.output / "inputs.json").write_text(json.dumps(dict(
        seed=args.seed, equity=args.equity, annual_cost=args.annual_cost, relief_rate=args.relief_rate,
        term_days=TERM_DAYS, lltv=LLTV, idle_floor=IDLE_FLOOR, fee=FEE, outside_cost=OUTSIDE_COST,
        configs=[asdict(c) for c in CONFIGS],
        scenarios={k: asdict(SCENARIOS[k]) for k in selected_scenarios},
        tapes=inputs,
    ), indent=2) + "\n")
    (args.output / "summary.md").write_text("\n".join(summary) + "\n")
    print("\n".join(summary))


if __name__ == "__main__":
    main()
