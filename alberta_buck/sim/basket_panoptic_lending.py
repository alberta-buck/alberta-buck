"""Replay utilization-priced native TOKEN loans and batched in-kind redemptions.

Loans model external users closing Panoptic positions. Close times, demand and
settlement are synthetic, and the vault has only the basket as a supplier.
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import random
from dataclasses import asdict, dataclass
from datetime import date, timedelta
from pathlib import Path

from alberta_buck.sim.basket_lending import SCENARIOS, TERM_DAYS, Loan, Terms, inventory, settle
from alberta_buck.sim.basket_overlay import TAPE_FEEDS, TOKENS, historical_tape, marks_and_core


# Panoptic v2 RiskEngine.sol at 7db40a3c, with the blue-chip lower bound.
TARGET_UTILIZATION = 2. / 3.
INITIAL_RATE = .04
MIN_RATE = .02
MAX_RATE = 2.
STEEPNESS = 4.
ADJUSTMENT_PER_YEAR = 50.
DAYS_PER_YEAR = 365.
RATE_UPDATES_PER_DAY = 6  # four hours, inside the RiskEngine's 16,384 second adaptation limit
BORROWER_RATE_LIMIT = .30  # synthetic, annualized
EPSILON = 1e-12


@dataclass(frozen=True)
class Policy:
    lend_fraction: float = .15
    daily_exit_cap: float = .05
    reserve_days: int = 1
    max_locked_after_exit: float = 1.

    def __post_init__(self):
        if not (0 <= self.lend_fraction <= 1 and 0 < self.daily_exit_cap < 1
                and 0 <= self.reserve_days * self.daily_exit_cap < 1 and 0 < self.max_locked_after_exit <= 1):
            raise ValueError("Invalid lending limit or daily redemption reserve")


@dataclass
class Request:
    day: int
    shares: float


def utilization_error(utilization):
    target = TARGET_UTILIZATION
    return (utilization - target) / (1 - target if utilization > target else target)


def rate_multiplier(error):
    slope = 1 - 1 / STEEPNESS if error < 0 else STEEPNESS - 1
    return 1 + slope * error


def accrue_rate(rate_at_target, utilization):
    """Return the next target APR and one day's compounded rate at fixed utilization."""
    error = utilization_error(utilization)
    multiplier = rate_multiplier(error)
    dt = 1 / (DAYS_PER_YEAR * RATE_UPDATES_PER_DAY)
    mid_growth = math.exp(ADJUSTMENT_PER_YEAR * error * dt / 2)
    growth = mid_growth * mid_growth
    log_accrual = 0.
    for _ in range(RATE_UPDATES_PER_DAY):
        middle = min(MAX_RATE, max(MIN_RATE, rate_at_target * mid_growth))
        end = min(MAX_RATE, max(MIN_RATE, rate_at_target * growth))
        # The same start/middle/end weights as v2, before fixed-point rounding.
        log_accrual += multiplier * (rate_at_target + 2 * middle + end) / 4 * dt
        rate_at_target = end
    return rate_at_target, math.expm1(log_accrual)


def vault_utilization(cash, loans):
    owed = math.fsum(loan.owed for loan in loans)
    return owed / (cash + owed) if owed else 0.


def fill_batch(requests, shares, liquid, owned, policy):
    """Apply one common fill fraction and protect each TOKEN's liquidity after the exit."""
    queued = math.fsum(request.shares for request in requests)
    if queued <= EPSILON:
        return 0., 0.
    available = min((cash / units for cash, units in zip(liquid, owned, strict=True) if units > 0), default=1.)
    reserve = max(policy.reserve_days * policy.daily_exit_cap, 1 - policy.max_locked_after_exit)
    # After paying x of current shares, the reserve only has to cover the shares that remain.
    liquid_fraction = max(0., (available - reserve) / (1 - reserve))
    filled = min(queued, shares * policy.daily_exit_cap, shares * liquid_fraction)
    fill_fraction = filled / queued
    for request in requests:
        request.shares *= 1 - fill_fraction
    return filled, fill_fraction


def redemption_schedule(days, terms):
    shock_day = days * 2 // 3
    requests = {d: .0002 for d in range(14, days, 14)}
    first = min(.50, terms.redemption_shock)
    requests[shock_day] = requests.get(shock_day, 0.) + first
    later = shock_day + 6
    if later < days and terms.redemption_shock > first:
        requests[later] = requests.get(later, 0.) + terms.redemption_shock - first
    return requests


def simulate(prices, equity, terms: Terms, policy: Policy, seed=41404, *, close_delay=0, schedule=None):
    if not math.isfinite(equity) or equity <= 0 or close_delay < 0:
        raise ValueError("Expected positive finite equity and nonnegative close delay")
    days = len(prices)
    shock_day = days * 2 // 3
    requests_by_day = redemption_schedule(days, terms) if schedule is None else schedule
    if (any(d < 0 or d >= days or amount < 0 or not math.isfinite(amount) for d, amount in requests_by_day.items())
            or math.fsum(requests_by_day.values()) >= 1.):
        raise ValueError("Redemption requests must be in the tape and total less than all opening shares")
    if terms.paxg_jump:
        prices = [(*row[:-1], row[-1] * (1 + terms.paxg_jump)) if shock_day <= day < shock_day + 14 else row
                  for day, row in enumerate(prices)]
    core, marks = marks_and_core(prices, equity)
    vault = [q * policy.lend_fraction for q in core]
    idle = [q - supplied for q, supplied in zip(core, vault, strict=True)]
    books: list[list[Loan]] = [[] for _ in core]
    target_rates = [INITIAL_RATE for _ in core]
    active_requests: list[Request] = []
    rng = random.Random(seed)
    shares = 1.
    interest = bad_debt = 0.
    max_wait = liquidity_bound_days = 0

    for day, row in enumerate(marks):
        mark = row[:len(core)]
        demand = [q * terms.borrow_demand * rng.uniform(.16, .46) / TERM_DAYS for q in core]
        repaid = 0.
        for i, price in enumerate(mark):
            if day == shock_day and close_delay:
                for loan in books[i]:
                    loan.maturity += close_delay
            if day and policy.lend_fraction:
                target_rates[i], daily_rate = accrue_rate(target_rates[i], vault_utilization(vault[i], books[i]))
                # Reuse the native-unit repayment and liquidation book. Its day uses a 365.25 divisor.
                books[i], cash, income, loss, _ = settle(books[i], day, price, daily_rate * 365.25, terms)
                vault[i] += cash
                repaid += cash * price
                interest += income
                bad_debt += loss

        requested = requests_by_day.get(day, 0.)
        if requested > 0:
            active_requests.append(Request(day, requested))
        queued_before = math.fsum(req.shares for req in active_requests)
        liquid = [a + b for a, b in zip(idle, vault, strict=True)]
        owned = inventory(liquid, books, mark, terms)
        filled, fill_fraction = fill_batch(active_requests, shares, liquid, owned, policy)
        if queued_before > EPSILON and filled + EPSILON < min(queued_before, shares * policy.daily_exit_cap):
            liquidity_bound_days += 1
        if active_requests:
            max_wait = max(max_wait, day - active_requests[0].day)
        active_requests = [req for req in active_requests if req.shares > EPSILON]
        fraction = filled / shares
        for i, total in enumerate(owned):
            payout = total * fraction
            from_wallet = min(idle[i], payout)
            idle[i] -= from_wallet
            vault[i] = max(0., vault[i] - (payout - from_wallet))
        shares -= filled

        # Avoid cycling repayments back into new loans while any redemption is waiting.
        if not active_requests:
            for i, price in enumerate(mark):
                claim = math.fsum(loan.owed for loan in books[i])
                vault_target = max(0., core[i] * shares * policy.lend_fraction - claim)
                move = min(idle[i], vault_target - vault[i])
                idle[i] -= move
                vault[i] += move
                utilization = vault_utilization(vault[i], books[i])
                quoted = target_rates[i] * rate_multiplier(utilization_error(utilization))
                amount = min(vault[i], demand[i] * shares * max(0., 1 - quoted / BORROWER_RATE_LIMIT))
                if amount > EPSILON:
                    vault[i] -= amount
                    books[i].append(Loan(amount, amount, amount * price / terms.initial_ltv, day + TERM_DAYS))

        liquid = [a + b for a, b in zip(idle, vault, strict=True)]
        owned = inventory(liquid, books, mark, terms)
        nav = math.fsum(q * p for q, p in zip(owned, mark, strict=True))
        utilization = [vault_utilization(cash, loans) for cash, loans in zip(vault, books, strict=True)]
        rates = [rate * rate_multiplier(utilization_error(u)) if policy.lend_fraction else 0.
                 for rate, u in zip(target_rates, utilization, strict=True)]
        pending = math.fsum(req.shares for req in active_requests)
        due = math.fsum(loan.principal * p for loans, p in zip(books, mark, strict=True) for loan in loans
                       if day < loan.maturity <= day + 7 and loan.liquidatable_since is None)
        max_locked = max((max(0., total - cash) / total for cash, total in zip(liquid, owned, strict=True)
                          if total > 0), default=0.)
        yield dict(day=day, shares=shares, share_return=nav / (shares * equity) - 1,
                   realized_interest_buck=interest, bad_debt_buck=bad_debt, repayments_buck=repaid,
                   loan_principal_due_next_7d_buck=due, requested=requested, paid=filled, fill_fraction=fill_fraction,
                   queued=pending, max_wait_days=max_wait, liquidity_bound_days=liquidity_bound_days,
                   max_locked_token_fraction=max_locked,
                   **{f"utilization_{t}": u for t, u in zip(TOKENS, utilization, strict=True)},
                   **{f"borrow_apr_{t}": r for t, r in zip(TOKENS, rates, strict=True)},
                   **{f"liquid_{t}": q for t, q in zip(TOKENS, liquid, strict=True)},
                   **{f"owned_{t}": q for t, q in zip(TOKENS, owned, strict=True)},
                   **{f"loan_principal_{t}": math.fsum(loan.principal for loan in loans)
                      for t, loans in zip(TOKENS, books, strict=True)})


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--seed", type=int, default=41404)
    parser.add_argument("--feed", choices=TAPE_FEEDS, default="point",
                        help="price tape: point or proxy (quotes.feed), or the bridged hist- tapes")
    args = parser.parse_args(argv)
    args.output.mkdir(parents=True)
    policies = {"15lend-5exit": Policy(), "25lend-5exit": Policy(.25), "25lend-20exit": Policy(.25, .20),
                "25lend-20exit-50lock": Policy(.25, .20, max_locked_after_exit=.50)}
    cases = {name: (SCENARIOS[name], 0) for name in ("base", "thin-demand", "stress-gap")}
    cases["stress-gap-late"] = SCENARIOS["stress-gap"], 15
    tapes = {}
    equity = 1_000_000.
    summary = ["# Panoptic-style lending and proportional redemptions", "",
               "| Days | Scenario | Policy | Share return | Mean utilization | Peak TOKEN locked | Longest wait | Liquidity-bound days | Queue at end |",
               "|---:|---|---|---:|---:|---:|---:|---:|---:|"]
    for days in (1827, 3653):
        prices, tapes[days] = historical_tape(days, args.feed)
        start = date.fromisoformat(tapes[days]["start"])
        for case, (terms, delay) in cases.items():
            for name, policy in policies.items():
                rows = list(simulate(prices, equity, terms, policy, args.seed, close_delay=delay))
                last = rows[-1]
                mean_utilization = math.fsum(r[f"utilization_{t}"] for r in rows for t in TOKENS) / (days * len(TOKENS))
                peak_locked = max(r["max_locked_token_fraction"] for r in rows)
                summary.append(f"| {days} | {case} | {name} | {last['share_return']:+.2%} | {mean_utilization:.1%} | "
                               f"{peak_locked:.1%} | {last['max_wait_days']} d | {last['liquidity_bound_days']} | "
                               f"{last['queued']:.2%} |")
                with (args.output / f"{days}d-{case}-{name}.csv").open("w", newline="") as stream:
                    writer = csv.DictWriter(stream, ["date", *rows[0]])
                    writer.writeheader()
                    writer.writerows(dict(date=start + timedelta(days=r["day"]), **r) for r in rows)
    (args.output / "inputs.json").write_text(json.dumps(dict(
        seed=args.seed, equity=equity, term_days=TERM_DAYS, rate_updates_per_day=RATE_UPDATES_PER_DAY,
        rate_target_utilization=TARGET_UTILIZATION, initial_rate=INITIAL_RATE, min_rate=MIN_RATE, max_rate=MAX_RATE,
        rate_steepness=STEEPNESS, rate_adjustment_per_year=ADJUSTMENT_PER_YEAR, borrower_rate_limit=BORROWER_RATE_LIMIT,
        policies={key: asdict(policy) for key, policy in policies.items()},
        cases={key: {**asdict(terms), "close_delay": delay} for key, (terms, delay) in cases.items()},
        tapes=tapes), indent=2) + "\n")
    (args.output / "summary.md").write_text("\n".join(summary) + "\n")
    print("\n".join(summary))


if __name__ == "__main__":
    main()
