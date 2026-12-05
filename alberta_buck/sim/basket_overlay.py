"""Test a fixed-quantity BUCK basket with a separately financed range-order overlay."""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
from dataclasses import dataclass
from datetime import date, timedelta
from itertools import accumulate, combinations
from pathlib import Path

from alberta_buck.sim.equity_basket import ME, Pool
from alberta_buck.sim.prices import CSV_DIR, PRICE_SCALE, Prices


# Current five-token economy weights after removing cbBTC.
TOKENS = ("LABR", "CNST", "FOOD", "NRGC", "PAXG")
WEIGHTS = tuple(bp / 10_000 for bp in (2553, 2340, 2128, 2128, 851))
ASSETS = (*TOKENS, "BUCK", "USDC")
POLICIES = ("core", "pool-core", "pool-restore", "hold", "symmetric", "skew", "skew-wide", "pool-skew")
OVERLAY_STRATEGIES = ("fixed-core", "overlay-hold-100", "overlay-sell-range", "overlay-hold-50", "overlay-lp")
SPREAD = .003
FEE = .003
OUTSIDE_COST = .001
DAILY_INVENTORY = .12
SKEW_THRESHOLD = .05
RESTORE_BAND = .02
TREND_HALFLIFE = 90
TREND_BAND = .08
TURN_WINDOW = 7


def marks_and_core(prices, equity):
    core = tuple(equity * w / p for w, p in zip(WEIGHTS, prices[0], strict=True))
    marks = []
    for row in prices:
        usd_per_buck = math.fsum(q * p for q, p in zip(core, row, strict=True)) / equity
        marks.append(tuple(p / usd_per_buck for p in row) + (1., 1. / usd_per_buck))
    return core, marks


HISTORICAL_END = date(2025, 9, 1)
TAPE_FEEDS = ("bridged", "point", "proxy", "futures")


def historical_tape(days, feed="bridged"):
    """Daily USD closes for TOKENS over the window ending ``HISTORICAL_END``.

    ``bridged`` reads the frozen ``hist-*`` tapes, which interpolate monthly
    averages. ``point`` and ``proxy`` hold published point prices from
    ``quotes.feed`` and never interpolate.
    """
    if feed != "bridged":
        from alberta_buck.sim.quotes.feed import daily_prices

        if feed not in TAPE_FEEDS:
            raise ValueError(f"feed must be one of {TAPE_FEEDS}")
        return daily_prices(HISTORICAL_END - timedelta(days=days - 1), days, feed, "published")
    tag = f"2025-09-01-{days}d"
    manifest = json.loads((CSV_DIR / f"hist-manifest-{tag}.json").read_text())
    files = [f"hist-{sym.lower()}-{tag}.csv" for sym in TOKENS]
    prices = [tuple(v * PRICE_SCALE / 1e6 for v in day) for day in zip(*Prices(files).series, strict=True)]
    if len(prices) != days or any(value <= 0 for row in prices for value in row):
        raise ValueError("historical tape must contain a complete set of positive quotes")
    inputs = dict(start=manifest["start"], end=manifest["end"],
                  prices={fn: hashlib.sha256((CSV_DIR / fn).read_bytes()).hexdigest() for fn in files})
    return prices, inputs


def pair_sides(values):
    """Allocate equal quote value to both sides of each direct pair."""
    n = len(values)
    values = values.copy()
    largest = max(range(n), key=values.__getitem__)
    others = math.fsum(v for i, v in enumerate(values) if i != largest)
    # Each unit placed on the dominant side must have an equal counter-side.
    # Any unmatched core quantity stays in inventory outside the pools.
    values[largest] = min(values[largest], others)
    total = math.fsum(values)
    capacity = max(0., total - 2 * max(values))
    floor = min(min(values) / (n - 1), capacity / ((n - 1) * (n - 2))) / 2
    remaining = [max(0., v - floor * (n - 1)) for v in values]
    boundaries = [0., *accumulate(remaining)]
    half = boundaries[-1] / 2
    # Match first and second halves of the remaining value using the overlaps
    # of their asset intervals. Each interval is at most half the total.
    for i, j in combinations(range(n), 2):
        overlap = min(boundaries[i + 1], boundaries[j + 1] - half)
        overlap -= max(boundaries[i], boundaries[j] - half, 0.)
        yield i, j, floor + max(0., overlap)


class BasePools:
    def __init__(self, core, opening, active_fraction=1.):
        self.pools = {}
        self.idle = list(core)
        n = len(core)
        if active_fraction <= 0:
            return
        values = [q * p * active_fraction for q, p in zip(core, opening[:n], strict=True)]
        for i, j, side in pair_sides(values):
            if side <= 0:
                continue
            pool = Pool(opening[i] / opening[j], fee=FEE)
            x, y = pool.add(ME, side / opening[i], side / opening[j])
            self.idle[i] -= x
            self.idle[j] -= y
            self.pools[i, j] = pool

    def inventory(self):
        tokens = self.idle.copy()
        for (i, j), pool in self.pools.items():
            tokens[i] += pool.L / pool.sqrtP
            tokens[j] += pool.L * pool.sqrtP
        return tokens

    def settle(self, mark):
        executions = 0
        fee_value = 0.
        friction = (1 - FEE) * (1 - OUTSIDE_COST)
        for (i, j), pool in self.pools.items():
            outside = mark[i] / mark[j]
            low, high = outside * friction, outside / friction
            target = min(high, max(low, pool.price))
            if target == pool.price:
                continue
            pool.arb_to(target)
            x, y = pool.collect(ME)
            self.idle[i] += x
            self.idle[j] += y
            fee_value += x * mark[i] + y * mark[j]
            executions += 1
        return executions, fee_value


@dataclass
class RangePosition:
    """Concentrated Uniswap V3 position on TOKEN/BUCK over [pa, pb]."""
    pa: float
    pb: float
    sqrt_p: float
    L: float
    fee: float = FEE

    @property
    def price(self) -> float:
        return self.sqrt_p * self.sqrt_p

    def amounts(self) -> tuple[float, float]:
        sa, sb, sp = math.sqrt(self.pa), math.sqrt(self.pb), self.sqrt_p
        if sp <= sa:
            return self.L * (1. / sa - 1. / sb), 0.
        if sp >= sb:
            return 0., self.L * (sb - sa)
        return self.L * (1. / sp - 1. / sb), self.L * (sp - sa)

    def scale(self, factor: float) -> tuple[float, float]:
        """Remove (1 - factor) of liquidity and return the withdrawn (tok, buck)."""
        tok, buck = self.amounts()
        removed = 1. - factor
        self.L *= factor
        return tok * removed, buck * removed

    def arb_to(self, outside: float) -> tuple[int, float, float]:
        """Arbitrage pool to fee-and-cost-adjusted outside price. Returns (filled, fee_tok, fee_buck)."""
        friction = (1. - self.fee) * (1. - OUTSIDE_COST)
        low, high = outside * friction, outside / friction
        target = min(high, max(low, self.price))
        if target == self.price:
            return 0, 0., 0.
        sa, sb = math.sqrt(self.pa), math.sqrt(self.pb)
        s0 = min(max(self.sqrt_p, sa), sb)
        st = math.sqrt(target)
        s1 = min(max(st, sa), sb)
        self.sqrt_p = st
        if s0 == s1:
            return 0, 0., 0.
        if s1 > s0:
            dy_net = self.L * (s1 - s0)
            fee_buck = dy_net * self.fee / (1. - self.fee)
            return 1, 0., fee_buck
        dx_net = self.L * (1. / s1 - 1. / s0)
        fee_tok = dx_net * self.fee / (1. - self.fee)
        return 1, fee_tok, 0.


def make_sell_range(tok: float, p_entry: float, p_target: float, fee: float = FEE) -> RangePosition:
    sa, sb = math.sqrt(p_entry), math.sqrt(p_target)
    L = tok / (1. / sa - 1. / sb)
    return RangePosition(p_entry, p_target, sa, L, fee)


def make_lp_range(tok: float, buck: float, p_entry: float, p_target: float, fee: float = FEE) -> RangePosition:
    p_low = (p_entry * p_entry) / p_target
    sa, sp, sb = math.sqrt(p_low), math.sqrt(p_entry), math.sqrt(p_target)
    L = min(tok / (1. / sp - 1. / sb), buck / (sp - sa))
    return RangePosition(p_low, p_target, sp, L, fee)


def causal_trend_and_turn(prices, halflife=TREND_HALFLIFE, band=TREND_BAND, turn_window=TURN_WINDOW):
    """Causal EWMA trend in log USD price and slowdown/turn trigger using observed closes only."""
    n = len(prices[0])
    center = [math.log(p) for p in prices[0]]
    alpha = 1. - 2. ** (-1. / halflife)
    history = []
    for row in prices:
        logged = [math.log(p) for p in row]
        gaps = [lp - c for lp, c in zip(logged, center, strict=True)]
        history.append(gaps)
        triggers = [False] * n
        if len(history) >= max(halflife, 2 * turn_window + 1):
            for i, gap in enumerate(gaps):
                if gap <= -band:
                    prev_drop = history[-turn_window - 1][i] - history[-2 * turn_window - 1][i]
                    curr_drop = gap - history[-turn_window - 1][i]
                    # Decline was widening (prev_drop < 0) and is now slowing or turning up.
                    if prev_drop < 0 and curr_drop > prev_drop:
                        triggers[i] = True
        yield tuple(math.exp(c) for c in center), tuple(gaps), tuple(triggers)
        center = [c + (lp - c) * alpha for lp, c in zip(logged, center, strict=True)]


def simulate_patient_overlay(
    prices,
    equity,
    credit_fraction,
    strategy,
    annual_cost=0.,
    relief_rate=0.,
    active_core_fraction=0.,
    redemptions=(),
    trend_halflife=TREND_HALFLIFE,
    trend_band=TREND_BAND,
    turn_window=TURN_WINDOW,
):
    """Simulate a protected-core basket with a patient, credit-funded TOKEN/BUCK overlay."""
    if strategy not in OVERLAY_STRATEGIES:
        raise ValueError(f"unknown overlay strategy: {strategy}")
    core_init, marks = marks_and_core(prices, equity)
    n = len(TOKENS)
    pools = BasePools(core_init, marks[0], active_core_fraction) if active_core_fraction > 0 else None
    core_idle = list(core_init) if pools is None else None
    shares = 1.
    # Overlay state per TOKEN: held extra TOKEN, optional RangePosition, target USD price, debt.
    ov_tok = [0.] * n
    ov_pos: list[RangePosition | None] = [None] * n
    ov_target = [0.] * n
    ov_debt = [0.] * n
    ov_buck = 0.
    net_rate = max(0., annual_cost - relief_rate)
    redemption_map = {}
    for r_day, r_frac, r_mode in redemptions:
        redemption_map.setdefault(r_day, []).append((r_frac, r_mode))

    peak_nav_per_share = equity
    cum_fees = 0.
    cum_exec_cost = 0.
    cum_fin_cost = 0.
    cum_exit_cost = 0.
    total_fills = 0
    entries = 0
    exits = 0

    for day, (mark, usd, (trend_usd, gaps, triggers)) in enumerate(
        zip(marks, prices, causal_trend_and_turn(prices, trend_halflife, trend_band, turn_window), strict=True)
    ):
        # 1. Accrue net financing cost on outstanding overlay debt.
        if day > 0 and net_rate > 0:
            for i in range(n):
                if ov_debt[i] > 0:
                    accrual = ov_debt[i] * net_rate / 365.25
                    ov_debt[i] += accrual
                    cum_fin_cost += accrual

        # 2. Settle active core pools if any.
        core_fills = 0
        if pools is not None:
            core_fills, fees = pools.settle(mark)
            cum_fees += fees
            total_fills += core_fills

        # 3. Settle overlay range positions against today's mark.
        ov_fills = 0
        for i in range(n):
            pos = ov_pos[i]
            if pos is not None:
                filled, f_tok, f_buck = pos.arb_to(mark[i])
                if filled:
                    ov_fills += filled
                    total_fills += filled
                    ov_tok[i] += f_tok
                    ov_buck += f_buck
                    cum_fees += f_tok * mark[i] + f_buck

        # 4. Check overlay exits (when USD price recovers to recorded target trend).
        for i in range(n):
            if ov_target[i] > 0 and usd[i] >= ov_target[i]:
                exits += 1
                if ov_pos[i] is not None:
                    p_tok, p_buck = ov_pos[i].amounts()
                    ov_tok[i] += p_tok
                    ov_buck += p_buck
                    ov_pos[i] = None
                if ov_tok[i] > 0:
                    gross = ov_tok[i] * mark[i]
                    cost = gross * OUTSIDE_COST
                    ov_buck += gross - cost
                    cum_exec_cost += cost
                    ov_tok[i] = 0.
                # Retire debt from recovered BUCK.
                repay = min(ov_buck, ov_debt[i])
                ov_buck -= repay
                ov_debt[i] -= repay
                ov_target[i] = 0.

        # 5. Check overlay entries on causal trend + turn trigger.
        if strategy != "fixed-core" and credit_fraction > 0:
            cap_total = equity * shares * credit_fraction
            cap_per_tok = cap_total / n
            used_total = math.fsum(ov_debt)
            for i in range(n):
                if not triggers[i] or ov_target[i] > 0:
                    continue
                room = min(cap_per_tok - ov_debt[i], cap_total - used_total)
                if room <= 1e-6:
                    continue
                p_target_buck = mark[i] * (trend_usd[i] / usd[i])
                if p_target_buck <= mark[i] * 1.01:
                    continue
                entries += 1
                if strategy in ("overlay-hold-100", "overlay-sell-range"):
                    draw = room
                    cost = draw * OUTSIDE_COST
                    tok_bought = (draw - cost) / mark[i]
                    cum_exec_cost += cost
                    ov_debt[i] += draw
                    used_total += draw
                    ov_target[i] = trend_usd[i]
                    if strategy == "overlay-sell-range":
                        ov_pos[i] = make_sell_range(tok_bought, mark[i], p_target_buck)
                    else:
                        ov_tok[i] += tok_bought
                elif strategy == "overlay-hold-50":
                    draw = room * .5
                    cost = draw * OUTSIDE_COST
                    tok_bought = (draw - cost) / mark[i]
                    cum_exec_cost += cost
                    ov_debt[i] += draw
                    used_total += draw
                    ov_target[i] = trend_usd[i]
                    ov_tok[i] += tok_bought
                elif strategy == "overlay-lp":
                    draw = room
                    half = draw * .5
                    cost = half * OUTSIDE_COST
                    tok_bought = (half - cost) / mark[i]
                    buck_side = tok_bought * mark[i]
                    leftover_buck = half - buck_side
                    cum_exec_cost += cost
                    ov_debt[i] += draw
                    used_total += draw
                    ov_target[i] = trend_usd[i]
                    ov_buck += leftover_buck
                    ov_pos[i] = make_lp_range(tok_bought, buck_side, mark[i], p_target_buck)

        # Helper to compute current inventory and NAV.
        def _snapshot():
            base = pools.inventory() if pools is not None else list(core_idle)
            pos_tok = [0.] * n
            pos_buck = 0.
            for i in range(n):
                if ov_pos[i] is not None:
                    t, b = ov_pos[i].amounts()
                    pos_tok[i] = t
                    pos_buck += b
            base_val = math.fsum(q * p for q, p in zip(base, mark[:n], strict=True))
            ov_tok_val = math.fsum((ov_tok[i] + pos_tok[i]) * mark[i] for i in range(n))
            debt_val = math.fsum(ov_debt)
            nav_val = base_val + ov_tok_val + ov_buck + pos_buck - debt_val
            return base, pos_tok, pos_buck, base_val, debt_val, nav_val

        # 6. Process any redemption bursts scheduled for today.
        exit_payout = 0.
        exit_cost_today = 0.
        nav_ps_before = None
        debt_ps_before = None
        core_ps_before = None
        if day in redemption_map:
            base_b, _, _, _, debt_b, nav_b = _snapshot()
            nav_ps_before = nav_b / shares
            debt_ps_before = debt_b / shares
            core_ps_before = [q / shares for q in base_b]
            for r_frac, r_mode in redemption_map[day]:
                if not 0 < r_frac < 1:
                    continue
                base_now, _, _, _, _, nav_now = _snapshot()
                claim = nav_now * r_frac
                if r_mode == "proportional":
                    # Release r_frac of core, overlay tokens, LP positions, cash, and debt.
                    keep = 1. - r_frac
                    rel_tok = [0.] * n
                    rel_buck = ov_buck * r_frac
                    ov_buck *= keep
                    if pools is not None:
                        for i in range(n):
                            rel_tok[i] += pools.idle[i] * r_frac
                            pools.idle[i] *= keep
                        for (i, j), pool in pools.pools.items():
                            l_rem = pool.liq.get(ME, 0.) * r_frac
                            x, y = pool.remove(ME, l_rem)
                            rel_tok[i] += x
                            rel_tok[j] += y
                    else:
                        for i in range(n):
                            rel_tok[i] += core_idle[i] * r_frac
                            core_idle[i] *= keep
                    for i in range(n):
                        rel_tok[i] += ov_tok[i] * r_frac
                        ov_tok[i] *= keep
                        if ov_pos[i] is not None:
                            t, b = ov_pos[i].scale(keep)
                            rel_tok[i] += t
                            rel_buck += b
                    rel_debt = 0.
                    for i in range(n):
                        d = ov_debt[i] * r_frac
                        ov_debt[i] *= keep
                        rel_debt += d
                    # Convert released TOKEN to BUCK to retire released debt and pay exit.
                    gross_tok = math.fsum(rel_tok[i] * mark[i] for i in range(n))
                    cost = gross_tok * OUTSIDE_COST
                    exit_cost_today += cost
                    cum_exit_cost += cost
                    exit_payout += rel_buck + gross_tok - cost - rel_debt
                    shares *= keep
                elif r_mode == "cash-first":
                    # Pay claim from idle BUCK cash first; if short, sell overlay then core TOKENs.
                    # Remaining holders keep the debt and any unsold positions.
                    paid = min(ov_buck, claim)
                    ov_buck -= paid
                    shortfall = claim - paid
                    if shortfall > 0:
                        # Unwind overlay tokens/LP proportionally to raise shortfall.
                        ov_assets = math.fsum(ov_tok[i] * mark[i] for i in range(n))
                        for i in range(n):
                            if ov_pos[i] is not None:
                                t, b = ov_pos[i].amounts()
                                ov_assets += t * mark[i] + b
                        if ov_assets > 0:
                            frac_ov = min(1., shortfall / (ov_assets * (1. - OUTSIDE_COST)))
                            raised_buck = 0.
                            raised_tok_val = 0.
                            for i in range(n):
                                t_sold = ov_tok[i] * frac_ov
                                ov_tok[i] -= t_sold
                                raised_tok_val += t_sold * mark[i]
                                if ov_pos[i] is not None:
                                    t, b = ov_pos[i].scale(1. - frac_ov)
                                    raised_tok_val += t * mark[i]
                                    raised_buck += b
                            cost = raised_tok_val * OUTSIDE_COST
                            exit_cost_today += cost
                            cum_exit_cost += cost
                            net_raised = raised_buck + raised_tok_val - cost
                            take = min(shortfall, net_raised)
                            paid += take
                            shortfall -= take
                            ov_buck += max(0., net_raised - take)
                    if shortfall > 0:
                        # Sell core inventory proportionally to cover remaining shortfall;
                        # exit bears its own execution cost.
                        base_val_now = math.fsum(base_now[i] * mark[i] for i in range(n))
                        gross_needed = shortfall / (1. - OUTSIDE_COST)
                        frac_core = min(1., gross_needed / base_val_now) if base_val_now > 0 else 0.
                        keep_core = 1. - frac_core
                        sold_val = 0.
                        if pools is not None:
                            for i in range(n):
                                sold_val += pools.idle[i] * frac_core * mark[i]
                                pools.idle[i] *= keep_core
                            for (i, j), pool in pools.pools.items():
                                l_rem = pool.liq.get(ME, 0.) * frac_core
                                x, y = pool.remove(ME, l_rem)
                                sold_val += x * mark[i] + y * mark[j]
                        else:
                            for i in range(n):
                                sold_val += core_idle[i] * frac_core * mark[i]
                                core_idle[i] *= keep_core
                        cost = sold_val * OUTSIDE_COST
                        exit_cost_today += cost
                        cum_exit_cost += cost
                        paid += sold_val - cost
                    exit_payout += paid
                    shares *= (1. - r_frac)
                else:
                    raise ValueError(f"unknown redemption mode: {r_mode}")

        base, pos_tok, pos_buck, base_val, debt_val, nav = _snapshot()
        nav_per_share = nav / shares
        peak_nav_per_share = max(peak_nav_per_share, nav_per_share)
        debt_per_share = debt_val / shares
        core_ps = [q / shares for q in base]
        target_ps = list(core_init)
        deficits = {f"deficit_{sym}": q / tgt - 1. for sym, q, tgt in zip(TOKENS, core_ps, target_ps, strict=True)}
        yield dict(
            day=day,
            shares=shares,
            nav_buck=nav,
            nav_per_share=nav_per_share,
            excess_per_share=nav_per_share / equity - 1.,
            drawdown=nav_per_share / peak_nav_per_share - 1.,
            base_buck=base_val,
            debt_buck=debt_val,
            debt_per_share=debt_per_share,
            ov_buck=ov_buck + pos_buck,
            fills=core_fills + ov_fills,
            total_fills=total_fills,
            entries=entries,
            exits=exits,
            cum_fees_buck=cum_fees,
            cum_exec_cost_buck=cum_exec_cost,
            cum_fin_cost_buck=cum_fin_cost,
            cum_exit_cost_buck=cum_exit_cost,
            exit_payout_buck=exit_payout,
            exit_cost_today_buck=exit_cost_today,
            nav_ps_shift=(nav_per_share - nav_ps_before) / equity if nav_ps_before is not None else 0.,
            debt_ps_shift=(debt_per_share - debt_ps_before) / equity if debt_ps_before is not None else 0.,
            max_core_ps_shift=max(abs(a / b - 1.) for a, b in zip(core_ps, core_ps_before, strict=True))
            if core_ps_before is not None else 0.,
            **deficits,
        )


def active_core_sweep(prices, equity, fractions=(0., .10, .25, .50, .75, 1.), band=RESTORE_BAND):
    """Measure per-TOKEN worst deficit and days outside band across active core fractions."""
    results = []
    for frac in fractions:
        rows = list(simulate_patient_overlay(prices, equity, 0., "fixed-core", active_core_fraction=frac))
        last = rows[-1]
        worst_deficits = {sym: min(r[f"deficit_{sym}"] for r in rows) for sym in TOKENS}
        days_out = {sym: sum(abs(r[f"deficit_{sym}"]) > band for r in rows) for sym in TOKENS}
        results.append(dict(
            active_fraction=frac,
            return_vs_core=last["excess_per_share"],
            drawdown=min(r["drawdown"] for r in rows),
            fees_buck=last["cum_fees_buck"],
            worst_deficit=min(worst_deficits.values()),
            worst_token=min(worst_deficits, key=worst_deficits.__getitem__),
            max_days_outside=max(days_out.values()),
            worst_deficits=worst_deficits,
            days_outside=days_out,
        ))
    return results


def deterministic_recovery_prices(warmup=100, drop_days=30, recover_days=60, tail=20, drop=.20):
    """Deterministic tape: LABR falls by `drop`, turns, and recovers fully to 1.0."""
    prices = [(1., 1., 1., 1., 1.)] * warmup
    for d in range(1, drop_days + 1):
        # Accelerating then decelerating drop so causal turn triggers near the trough.
        frac = math.sin((d / drop_days) * (math.pi / 2))
        prices.append((1. - drop * frac, 1., 1., 1., 1.))
    for d in range(1, recover_days + 1):
        frac = d / recover_days
        prices.append(((1. - drop) + drop * frac, 1., 1., 1., 1.))
    prices.extend([(1., 1., 1., 1., 1.)] * tail)
    return prices


def deterministic_divergence_prices(warmup=100, drop_days=30, bounce_days=10, drift_days=120, drop=.20):
    """Deterministic tape: LABR falls, bounces slightly to trigger entry, then diverges further."""
    prices = [(1., 1., 1., 1., 1.)] * warmup
    for d in range(1, drop_days + 1):
        frac = math.sin((d / drop_days) * (math.pi / 2))
        prices.append((1. - drop * frac, 1., 1., 1., 1.))
    for d in range(1, bounce_days + 1):
        prices.append((1. - drop + .02 * (d / bounce_days), 1., 1., 1., 1.))
    for d in range(1, drift_days + 1):
        prices.append((1. - drop + .02 - .15 * (d / drift_days), 1., 1., 1., 1.))
    return prices


def crosses(held, before, after, anchor, policy):
    """Execute only inventory posted before the new close. Quotes are finite one-sided rungs."""
    fills = []
    for i, balance in enumerate(held):
        lot = balance * DAILY_INVENTORY / (len(held) - 1) / 3
        if lot == 0:
            continue
        for j in range(len(held)):
            if i == j:
                continue
            old_ratio = before[i] / before[j]
            outside = after[i] / after[j]
            premium = SPREAD
            if policy in ("skew", "skew-wide") and (i < len(TOKENS) or j < len(TOKENS)):
                divergence = math.log(old_ratio / (anchor[i] / anchor[j]))
                if divergence < -SKEW_THRESHOLD:
                    continue
                if policy == "skew-wide" and divergence > SKEW_THRESHOLD:
                    premium *= 2
            for rung in (1, 2, 4):
                ask = old_ratio * (1 + premium * rung)
                gross = lot * ask / (1 - FEE)
                if gross >= lot * outside * (1 - OUTSIDE_COST):
                    break
                fills.append((i, j, lot, gross, gross * FEE))
    return fills


def simulate(prices, equity, credit_fraction, policy, annual_cost, restore_band=RESTORE_BAND):
    core, marks = marks_and_core(prices, equity)
    pools = BasePools(core, marks[0]) if policy in ("pool-core", "pool-restore", "pool-skew") else None
    debt = 0. if policy in ("core", "pool-core") else equity * credit_fraction
    orders = "skew" if policy == "pool-skew" else policy
    # Half the working credit buys the same initial mix as the protected core.
    # Keep the remaining half available in BUCK and USDC.
    held = [debt * .5 * w / p for w, p in zip(WEIGHTS, marks[0][:len(core)], strict=True)]
    held.extend((debt * .25, debt * .25 / marks[0][-1]))
    if policy == "pool-restore":
        held = [0.] * len(ASSETS)
        held[-2] = debt
    peak = equity
    total_fee = total_selection = total_restore_cost = 0.
    for day, (mark, usd) in enumerate(zip(marks, prices, strict=True)):
        base = core
        base_fills = 0
        restored = blocked = False
        if pools is not None:
            before = pools.inventory()
            base_fills, fees = pools.settle(mark)
            base = pools.inventory()
            total_fee += fees
            total_selection += math.fsum((end - start) * p for end, start, p in
                                         zip(base, before, mark[:len(core)], strict=True)) - fees
        if policy == "pool-restore" and any(abs(q / target - 1) > restore_band
                                            for q, target in zip(base, core, strict=True)):
            trades = [(target - q) * p for target, q, p in zip(core, base, mark[:len(core)], strict=True)]
            cost = math.fsum(map(abs, trades)) * OUTSIDE_COST
            spend = math.fsum(trades) + cost
            blocked = spend > held[-2]
            if not blocked:
                held[-2] -= spend
                total_restore_cost += cost
                pools = BasePools(core, mark)
                base = pools.inventory()
                restored = True
        fills = crosses(held, marks[day - 1], mark, marks[0], orders) if day and orders in (
            "symmetric", "skew", "skew-wide") else []
        for i, j, amount, received, fee in fills:
            held[i] -= amount
            held[j] += received
            total_selection += (received - fee) * mark[j] - amount * mark[i]
            total_fee += fee * mark[j]
        overlay = math.fsum(q * p for q, p in zip(held, mark, strict=True))
        debt_due = debt * (1 + annual_cost * day / 365.25)
        base_value = math.fsum(q * p for q, p in zip(base, mark[:len(core)], strict=True))
        nav = base_value + overlay - debt_due
        peak = max(peak, nav)
        inventory = {f"extra_{sym}": quantity for sym, quantity in zip(ASSETS, held, strict=True)}
        weights = {f"core_weight_{sym}": q * p / equity for sym, q, p in
                   zip(TOKENS, core, mark[:len(core)], strict=True)}
        quantities = {f"base_{sym}": q for sym, q in zip(TOKENS, base, strict=True)}
        usd_per_buck = usd[0] / mark[0]
        yield dict(day=day, usd_per_buck=usd_per_buck, core_buck=equity,
                   base_buck=base_value, nav_buck=nav, nav_usd=nav * usd_per_buck, overlay_buck=overlay,
                   debt_buck=debt_due, excess_buck=nav - equity, drawdown=nav / peak - 1,
                   fills=len(fills), core_pool_fills=base_fills, cum_fees_buck=total_fee,
                   active_core_pools=len(pools.pools) if pools else 0,
                   cum_execution_vs_close_buck=total_selection, restored=int(restored),
                   restore_blocked=int(blocked), cum_restore_cost_buck=total_restore_cost,
                   **weights, **quantities, **inventory)


def _write_csv(path, rows, start=None):
    with path.open("w", newline="") as stream:
        fields = ["date", *rows[0]] if start is not None else list(rows[0])
        writer = csv.DictWriter(stream, fields)
        writer.writeheader()
        for row in rows:
            if start is not None:
                writer.writerow(dict(date=start + timedelta(days=row["day"]), **row))
            else:
                writer.writerow(row)


def run_patient_overlay_report(output: Path, equity: float, credit_fraction: float,
                               annual_cost: float, relief_rate: float, restore_band: float,
                               trend_halflife: int, trend_band: float, redemption_fraction: float,
                               feed: str = "bridged"):
    output.mkdir(parents=True)
    summary = ["# Protected quantity core with patient TOKEN/BUCK overlay", ""]
    inputs = {}

    # 1. Active core capacity sweep on historical tapes.
    summary.extend([
        "## 1. Protected core active-range capacity sweep", "",
        f"Tracking band: +/-{restore_band:.0%} per TOKEN.", "",
        "| Tape | Active core | Return vs core | Drawdown | Fees (BUCK) | Worst deficit | Worst TOKEN | Max days outside band |",
        "|---|---:|---:|---:|---:|---:|---|---:|",
    ])
    for days in (1827, 3653):
        tag = f"2025-09-01-{days}d"
        prices, tape = historical_tape(days, feed)
        core, _ = marks_and_core(prices, equity)
        inputs[tag] = dict(**tape, core_units=dict(zip(TOKENS, core, strict=True)))
        for res in active_core_sweep(prices, equity, band=restore_band):
            summary.append(
                f"| {days}d | {res['active_fraction']:.0%} | {res['return_vs_core']:+.2%} "
                f"| {res['drawdown']:+.2%} | {res['fees_buck']:,.0f} "
                f"| {res['worst_deficit']:+.2%} | {res['worst_token']} | {res['max_days_outside']:,} |"
            )

    # 2. Patient overlay strategies on historical tapes (0% net cost and 2% annual cost sensitivity).
    summary.extend([
        "", "## 2. Patient credit-funded overlay on historical tapes", "",
        f"Credit cap: {credit_fraction:.0%} of equity (split equally across 5 TOKENs). "
        f"Trigger: {trend_band:.0%} below {trend_halflife}d causal USD EWMA + {TURN_WINDOW}d slowdown/turn.", "",
        "| Tape | Net rate | Strategy | Return vs core | vs Matched hold | Drawdown | Max debt | Fin cost | Fees | Exec cost | Entries/Exits |",
        "|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    ])
    cost_cases = [(annual_cost, relief_rate)]
    if annual_cost == 0. and relief_rate == 0.:
        cost_cases.append((.02, 0.))
    for days in (1827, 3653):
        prices, tape = historical_tape(days, feed)
        start = date.fromisoformat(tape["start"])
        for a_cost, r_rate in cost_cases:
            net_r = max(0., a_cost - r_rate)
            rate_tag = f"{int(round(net_r * 10000))}bp"
            results = {}
            for strat in OVERLAY_STRATEGIES:
                rows = list(simulate_patient_overlay(
                    prices, equity, credit_fraction, strat,
                    annual_cost=a_cost, relief_rate=r_rate,
                    trend_halflife=trend_halflife, trend_band=trend_band,
                ))
                results[strat] = rows
                _write_csv(output / f"{days}d-{rate_tag}-{strat}.csv", rows, start=start)
            hold_100 = results["overlay-hold-100"][-1]["excess_per_share"]
            hold_50 = results["overlay-hold-50"][-1]["excess_per_share"]
            for strat in OVERLAY_STRATEGIES:
                rows = results[strat]
                last = rows[-1]
                ret = last["excess_per_share"]
                if strat == "overlay-sell-range":
                    vs_match = f"{ret - hold_100:+.2%}"
                elif strat == "overlay-lp":
                    vs_match = f"{ret - hold_50:+.2%}"
                else:
                    vs_match = "-"
                max_debt = max(r["debt_buck"] for r in rows)
                dd = min(r["drawdown"] for r in rows)
                summary.append(
                    f"| {days}d | {net_r:.1%} | {strat} | {ret:+.2%} | {vs_match} | {dd:+.2%} "
                    f"| {max_debt:,.0f} | {last['cum_fin_cost_buck']:,.0f} | {last['cum_fees_buck']:,.0f} "
                    f"| {last['cum_exec_cost_buck']:,.0f} | {last['entries']}/{last['exits']} |"
                )

    # 3. Redemption bursts on 10y tape during divergence (day 2400) and recovery (day 3000).
    summary.extend([
        "", "## 3. Redemption bursts (10y tape, 25% burst during divergence and recovery)", "",
        "| Strategy | Exit mode | Final ret vs core | Max NAV/sh shift | Max debt/sh shift | Max core/sh shift | Exit cost (BUCK) |",
        "|---|---|---:|---:|---:|---:|---:|",
    ])
    prices_10y, tape_10y = historical_tape(3653, feed)
    start_10y = date.fromisoformat(tape_10y["start"])
    burst_days = (2400, 3000)
    for strat in ("overlay-hold-100", "overlay-sell-range", "overlay-lp"):
        for mode in ("proportional", "cash-first"):
            reds = [(d, redemption_fraction, mode) for d in burst_days]
            rows = list(simulate_patient_overlay(
                prices_10y, equity, credit_fraction, strat,
                annual_cost=annual_cost, relief_rate=relief_rate,
                redemptions=reds, trend_halflife=trend_halflife, trend_band=trend_band,
            ))
            _write_csv(output / f"3653d-redemption-{strat}-{mode}.csv", rows, start=start_10y)
            last = rows[-1]
            nav_shift = max((abs(r["nav_ps_shift"]) for r in rows), default=0.)
            debt_shift = max((abs(r["debt_ps_shift"]) for r in rows), default=0.)
            core_shift = max((r["max_core_ps_shift"] for r in rows), default=0.)
            summary.append(
                f"| {strat} | {mode} | {last['excess_per_share']:+.2%} "
                f"| {nav_shift:.4%} | {debt_shift:.4%} | {core_shift:.4%} "
                f"| {last['cum_exit_cost_buck']:,.0f} |"
            )

    # 4. Deterministic cases: full recovery, persistent divergence, partial redemption.
    summary.extend([
        "", "## 4. Deterministic cases", "",
        "| Case | Strategy | Return vs core | vs Matched hold | Drawdown | End debt | Fees | Exec cost | Exit cost |",
        "|---|---|---:|---:|---:|---:|---:|---:|---:|",
    ])
    det_cases = [
        ("recovery", deterministic_recovery_prices(), ()),
        ("divergence", deterministic_divergence_prices(), ()),
        ("divergence-exit-prop", deterministic_divergence_prices(), ((180, .25, "proportional"),)),
        ("divergence-exit-cash", deterministic_divergence_prices(), ((180, .25, "cash-first"),)),
    ]
    for cname, dprices, dreds in det_cases:
        dres = {}
        for strat in OVERLAY_STRATEGIES:
            rows = list(simulate_patient_overlay(
                dprices, equity, credit_fraction, strat,
                annual_cost=annual_cost, relief_rate=relief_rate,
                redemptions=dreds, trend_halflife=trend_halflife, trend_band=trend_band,
            ))
            dres[strat] = rows
            _write_csv(output / f"det-{cname}-{strat}.csv", rows)
        h100 = dres["overlay-hold-100"][-1]["excess_per_share"]
        h50 = dres["overlay-hold-50"][-1]["excess_per_share"]
        for strat in OVERLAY_STRATEGIES:
            if strat == "fixed-core" and cname != "recovery":
                continue
            rows = dres[strat]
            last = rows[-1]
            ret = last["excess_per_share"]
            vs_m = f"{ret - h100:+.2%}" if strat == "overlay-sell-range" else (
                f"{ret - h50:+.2%}" if strat == "overlay-lp" else "-"
            )
            summary.append(
                f"| {cname} | {strat} | {ret:+.2%} | {vs_m} | {min(r['drawdown'] for r in rows):+.2%} "
                f"| {last['debt_buck']:,.0f} | {last['cum_fees_buck']:,.0f} "
                f"| {last['cum_exec_cost_buck']:,.0f} | {last['cum_exit_cost_buck']:,.0f} |"
            )

    (output / "inputs.json").write_text(json.dumps(dict(
        mode="patient-overlay", equity=equity, credit_fraction=credit_fraction,
        annual_cost=annual_cost, relief_rate=relief_rate, restore_band=restore_band,
        trend_halflife=trend_halflife, trend_band=trend_band, turn_window=TURN_WINDOW,
        redemption_fraction=redemption_fraction, fee=FEE, outside_cost=OUTSIDE_COST,
        target_weights=dict(zip(TOKENS, WEIGHTS, strict=True)), tapes=inputs,
    ), indent=2) + "\n")
    (output / "summary.md").write_text("\n".join(summary) + "\n")
    print("\n".join(summary))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--feed", choices=TAPE_FEEDS, default="point",
                        help="price tape: point or proxy (quotes.feed), or the bridged hist- tapes")
    parser.add_argument("--equity", type=float, default=1_000_000)
    parser.add_argument("--credit-fraction", type=float, default=.25)
    parser.add_argument("--annual-cost", type=float, default=0.)
    parser.add_argument("--relief-rate", type=float, default=0.)
    parser.add_argument("--restore-band", type=float, default=RESTORE_BAND)
    parser.add_argument("--patient-overlay", action="store_true")
    parser.add_argument("--trend-halflife", type=int, default=TREND_HALFLIFE)
    parser.add_argument("--trend-band", type=float, default=TREND_BAND)
    parser.add_argument("--redemption-fraction", type=float, default=.25)
    args = parser.parse_args()
    if (not all(map(math.isfinite, (args.equity, args.credit_fraction, args.annual_cost, args.relief_rate)))
            or args.equity <= 0 or not 0 <= args.credit_fraction <= 1
            or args.annual_cost < 0 or args.relief_rate < 0):
        parser.error("use positive equity, credit between 0 and 1, and nonnegative annual/relief costs")
    if not 0 < args.restore_band < 1:
        parser.error("restore band must be between 0 and 1")
    if args.patient_overlay:
        run_patient_overlay_report(
            args.output, args.equity, args.credit_fraction, args.annual_cost,
            args.relief_rate, args.restore_band, args.trend_halflife,
            args.trend_band, args.redemption_fraction, args.feed,
        )
        return
    args.output.mkdir(parents=True)
    summary = ["# Fixed commodity core with credit-funded pool inventory", "",
               "| Historical tape | Policy | BUCK return vs core | Worst shortfall vs core | Drawdown in BUCK | Fills | Fees (BUCK) | Execution vs close, incl. fees (BUCK) | Restores / blocked |",
               "|---|---|---:|---:|---:|---:|---:|---:|---:|"]
    inputs = {}
    for days in (1827, 3653):
        tag = f"2025-09-01-{days}d"
        prices, tape = historical_tape(days, args.feed)
        core, _ = marks_and_core(prices, args.equity)
        start = date.fromisoformat(tape["start"])
        inputs[tag] = dict(**tape, core_units=dict(zip(TOKENS, core, strict=True)))
        for policy in POLICIES:
            rows = list(simulate(prices, args.equity, args.credit_fraction, policy, args.annual_cost, args.restore_band))
            with (args.output / f"{days}d-{policy}.csv").open("w", newline="") as stream:
                writer = csv.DictWriter(stream, ["date", *rows[0]])
                writer.writeheader()
                for row in rows:
                    writer.writerow(dict(date=start + timedelta(days=row["day"]), **row))
            last = rows[-1]
            fees = last["cum_fees_buck"]
            execution = last["cum_execution_vs_close_buck"] + fees
            summary.append(f"| {days} days | {policy} | {last['excess_buck'] / args.equity:+.2%} "
                           f"| {min(0., *(r['excess_buck'] / args.equity for r in rows)):+.2%} "
                           f"| {min(r['drawdown'] for r in rows):+.2%} | {sum(r['fills'] + r['core_pool_fills'] for r in rows):,} "
                           f"| {fees:,.0f} | {execution:+,.0f} "
                           f"| {sum(r['restored'] for r in rows)} / {sum(r['restore_blocked'] for r in rows)} |")
    (args.output / "inputs.json").write_text(json.dumps(dict(
        equity=args.equity, credit_fraction=args.credit_fraction, annual_cost=args.annual_cost,
        restore_band=args.restore_band,
        spread=SPREAD, fee=FEE, outside_cost=OUTSIDE_COST, skew_threshold=SKEW_THRESHOLD,
        daily_inventory=DAILY_INVENTORY, target_weights=dict(zip(TOKENS, WEIGHTS, strict=True)),
        core_pairs=list(combinations(TOKENS, 2)), tapes=inputs), indent=2) + "\n")
    (args.output / "summary.md").write_text("\n".join(summary) + "\n")
    print("\n".join(summary))


if __name__ == "__main__":
    main()
