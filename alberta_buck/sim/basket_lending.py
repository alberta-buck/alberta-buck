"""Replay TOKEN-denominated lending against a fixed-quantity commodity basket."""

from __future__ import annotations

import argparse
import csv
import json
import math
import random
from collections import deque
from dataclasses import asdict, dataclass
from datetime import date, timedelta
from pathlib import Path

from alberta_buck.sim.basket_overlay import TAPE_FEEDS, TOKENS, historical_tape, marks_and_core


TERM_DAYS = 30
LLTV = .80
IDLE_FLOOR = .60
BASE_LIMITS = {"hold": 0., "fixed-15": .15, "fixed-25": .25, "tilted": .25}


@dataclass(frozen=True)
class Terms:
    initial_ltv: float
    liquidation_delay: int
    liquidation_cost: float
    collateral_carry: float
    redemption_shock: float
    borrow_demand: float = 1.
    paxg_jump: float = 0.


SCENARIOS = {
    "base": Terms(.55, 0, .02, 0., .12),
    "thin-demand": Terms(.55, 0, .02, 0., .12, borrow_demand=.15),
    "stress": Terms(.76, 5, .08, .02, .78),
    "stress-gap": Terms(.76, 5, .08, .02, .78, paxg_jump=.60),
}


@dataclass
class Loan:
    principal: float
    owed: float
    collateral: float
    maturity: int
    liquidatable_since: int | None = None

    def recoverable(self, mark, terms):
        return min(self.owed, self.collateral / (mark * (1 + terms.liquidation_cost)))


def lending_limits(marks):
    """Slowdown signal built from closes already observed when the quote is made."""
    center = [math.log(p) for p in marks[0][:len(TOKENS)]]
    history = []
    for prices in marks:
        logged = [math.log(p) for p in prices[:len(TOKENS)]]
        gaps = [p - anchor for p, anchor in zip(logged, center, strict=True)]
        history.append(gaps)
        limits = [.25] * len(TOKENS)
        if len(history) >= 90:
            for i, gap in enumerate(gaps):
                direction = math.copysign(1., gap)
                previous_speed = direction * (history[-8][i] - history[-15][i])
                current_speed = direction * (gap - history[-8][i])
                if abs(gap) >= .04 and previous_speed > 0 and current_speed < previous_speed:
                    limits[i] -= .10 * direction
        yield limits
        center = [anchor + (p - anchor) * (1 - 2 ** (-1 / 90))
                  for p, anchor in zip(logged, center, strict=True)]


def borrow_rate(utilization):
    return .02 + .08 * utilization + .50 * max(0., utilization - .80)


def settle(loans, day, mark, rate, terms):
    """Accrue native TOKEN debt, then repay matured loans or resolve liquidations."""
    active = []
    returned = interest = bad_debt = 0.
    liquidations = 0
    for loan in loans:
        loan.owed *= 1 + rate / 365.25
        loan.collateral *= 1 - terms.collateral_carry / 365.25
        if loan.owed * mark > LLTV * loan.collateral:
            if loan.liquidatable_since is None:
                loan.liquidatable_since = day
            if day - loan.liquidatable_since < terms.liquidation_delay:
                active.append(loan)
                continue
            liquidations += 1
            recovered = loan.recoverable(mark, terms)
        elif day < loan.maturity:
            loan.liquidatable_since = None
            active.append(loan)
            continue
        else:
            recovered = loan.owed
        returned += recovered
        interest += max(0., recovered - loan.principal) * mark
        bad_debt += max(0., loan.principal - recovered) * mark
    return active, returned, interest, bad_debt, liquidations


def inventory(idle, books, mark, terms):
    """Value inventory in TOKEN units using recoverable claims for delinquent loans."""
    return [balance + math.fsum(loan.owed if loan.liquidatable_since is None
                                else loan.recoverable(price, terms) for loan in loans)
            for balance, loans, price in zip(idle, books, mark, strict=True)]


def simulate(prices, equity, policy, terms, seed):
    shock_day = len(prices) * 2 // 3
    if terms.paxg_jump:
        prices = [(*row[:-1], row[-1] * (1 + terms.paxg_jump))
                  if shock_day <= day < shock_day + 14 else row for day, row in enumerate(prices)]
    core, marks = marks_and_core(prices, equity)
    marks = [p[:len(TOKENS)] for p in marks]
    idle = list(core)
    books = [[] for _ in core]
    rates = [0.] * len(core)
    rng = random.Random(seed)
    requests = deque()
    shares = 1.
    interest = bad_debt = 0.
    liquidations = 0
    max_wait = 0
    for day, (mark, tilted) in enumerate(zip(marks, lending_limits(marks), strict=True)):
        # Each arm receives the same borrower requests regardless of prior fills.
        # The levels and durations are synthetic, since the tape contains prices only.
        demand = [q * terms.borrow_demand * rng.uniform(.16, .46) / TERM_DAYS for q in core]
        for i, price in enumerate(mark):
            books[i], credit, income, loss, count = settle(books[i], day, price, rates[i], terms)
            idle[i] += credit
            interest += income
            bad_debt += loss
            liquidations += count

        requested = .0002 if day and day % 14 == 0 else 0.
        if day == shock_day:
            requested += terms.redemption_shock
        if requested:
            requests.append((day, requested))
        paid = 0.
        owned = inventory(idle, books, mark, terms)
        while requests:
            since, amount = requests[0]
            due = [q * amount / shares for q in owned]
            if any(b < q for b, q in zip(idle, due, strict=True)):
                break
            requests.popleft()
            max_wait = max(max_wait, day - since)
            for i, q in enumerate(due):
                idle[i] -= q
                owned[i] -= q
            shares -= amount
            paid += amount

        limits = tilted if policy == "tilted" else [BASE_LIMITS[policy]] * len(core)
        principal = [math.fsum(loan.principal for loan in loans) for loans in books]
        for i, (price, target, limit) in enumerate(zip(mark, core, limits, strict=True)):
            capacity = target * shares * limit
            available = min(capacity - principal[i], idle[i] - target * shares * IDLE_FLOOR)
            amount = min(available, demand[i] * shares * max(.2, 1 - rates[i] / .30))
            if not requests and amount > 0:
                idle[i] -= amount
                principal[i] += amount
                books[i].append(Loan(amount, amount, amount * price / terms.initial_ltv, day + TERM_DAYS))
            rates[i] = borrow_rate(min(1., principal[i] / capacity)) if capacity else 0.

        owned = inventory(idle, books, mark, terms)
        nav = math.fsum(q * p for q, p in zip(owned, mark, strict=True))
        outstanding = math.fsum(q * p for q, p in zip(principal, mark, strict=True))
        if requests:
            max_wait = max(max_wait, day - requests[0][0])
        yield dict(day=day, shares=shares, nav_buck=nav, share_return=nav / (shares * equity) - 1,
                   outstanding_buck=outstanding, realized_interest_buck=interest, bad_debt_buck=bad_debt,
                   liquidations=liquidations, requested=requested, paid=paid,
                   redemption_queue=math.fsum(amount for _, amount in requests), max_wait_days=max_wait,
                   **{f"idle_{token}": q for token, q in zip(TOKENS, idle, strict=True)},
                   **{f"lent_{token}": q for token, q in zip(TOKENS, principal, strict=True)},
                   **{f"owned_{token}": q for token, q in zip(TOKENS, owned, strict=True)},
                   **{f"limit_{token}": limit for token, limit in zip(TOKENS, limits, strict=True)})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--feed", choices=TAPE_FEEDS, default="point",
                        help="price tape: point or proxy (quotes.feed), or the bridged hist- tapes")
    parser.add_argument("--seed", type=int, default=41404)
    parser.add_argument("--equity", type=float, default=1_000_000)
    args = parser.parse_args()
    if not math.isfinite(args.equity) or args.equity <= 0:
        parser.error("equity must be finite and positive")
    args.output.mkdir(parents=True)
    inputs = {}
    summary = [
        "# Commodity lending on historical commodity marks", "",
        "| Tape | Scenario | Policy | Share return vs hold | Mean lent share | Interest booked (BUCK) | Principal loss (BUCK) | Liquidations | Max queue share | Longest wait |",
        "|---|---|---|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for days in (1827, 3653):
        prices, tape = historical_tape(days, args.feed)
        inputs[days] = tape
        start = date.fromisoformat(tape["start"])
        for name, terms in SCENARIOS.items():
            for policy in BASE_LIMITS:
                rows = list(simulate(prices, args.equity, policy, terms, args.seed))
                with (args.output / f"{days}d-{name}-{policy}.csv").open("w", newline="") as stream:
                    writer = csv.DictWriter(stream, ["date", *rows[0]])
                    writer.writeheader()
                    for row in rows:
                        writer.writerow(dict(date=start + timedelta(days=row["day"]), **row))
                last = rows[-1]
                lent = math.fsum(r["outstanding_buck"] / (r["shares"] * args.equity) for r in rows) / days
                queue = max(r["redemption_queue"] for r in rows)
                summary.append(f"| {days} days | {name} | {policy} | {last['share_return']:+.3%} "
                               f"| {lent:.1%} | {last['realized_interest_buck']:,.0f} | {last['bad_debt_buck']:,.0f} "
                               f"| {last['liquidations']:,} | {queue:.1%} | {last['max_wait_days']} d |")
    (args.output / "inputs.json").write_text(json.dumps(dict(
        seed=args.seed, equity=args.equity, policies=BASE_LIMITS, term_days=TERM_DAYS, lltv=LLTV,
        idle_floor=IDLE_FLOOR, scenarios={name: asdict(terms) for name, terms in SCENARIOS.items()},
        tapes=inputs), indent=2) + "\n")
    (args.output / "summary.md").write_text("\n".join(summary) + "\n")
    print("\n".join(summary))


if __name__ == "__main__":
    main()
