"""Test a fixed-quantity BUCK basket with a separately financed range-order overlay."""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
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
SPREAD = .003
FEE = .003
OUTSIDE_COST = .001
DAILY_INVENTORY = .12
SKEW_THRESHOLD = .05
RESTORE_BAND = .02


def marks_and_core(prices, equity):
    core = tuple(equity * w / p for w, p in zip(WEIGHTS, prices[0], strict=True))
    marks = []
    for row in prices:
        usd_per_buck = math.fsum(q * p for q, p in zip(core, row, strict=True)) / equity
        marks.append(tuple(p / usd_per_buck for p in row) + (1., 1. / usd_per_buck))
    return core, marks


def historical_tape(days):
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
    def __init__(self, core, opening):
        self.pools = {}
        self.idle = list(core)
        n = len(core)
        values = [q * p for q, p in zip(core, opening[:n], strict=True)]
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--equity", type=float, default=1_000_000)
    parser.add_argument("--credit-fraction", type=float, default=.25)
    parser.add_argument("--annual-cost", type=float, default=0.)
    parser.add_argument("--restore-band", type=float, default=RESTORE_BAND)
    args = parser.parse_args()
    if (not all(map(math.isfinite, (args.equity, args.credit_fraction, args.annual_cost)))
            or args.equity <= 0 or not 0 <= args.credit_fraction <= 1 or args.annual_cost < 0):
        parser.error("use positive equity, credit between 0 and 1, and nonnegative annual cost")
    if not 0 < args.restore_band < 1:
        parser.error("restore band must be between 0 and 1")
    args.output.mkdir(parents=True)
    summary = ["# Fixed commodity core with credit-funded pool inventory", "",
               "| Historical tape | Policy | BUCK return vs core | Worst shortfall vs core | Drawdown in BUCK | Fills | Fees (BUCK) | Execution vs close, incl. fees (BUCK) | Restores / blocked |",
               "|---|---|---:|---:|---:|---:|---:|---:|---:|"]
    inputs = {}
    for days in (1827, 3653):
        tag = f"2025-09-01-{days}d"
        prices, tape = historical_tape(days)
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
