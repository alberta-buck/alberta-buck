"""Combined BUCK basket facility: protected lending core, BuckCredit buffer, and capped AMM sleeve."""

from __future__ import annotations

import argparse
import csv
import json
import math
import random
from dataclasses import asdict, dataclass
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
    BasePools,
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--seed", type=int, default=41404)
    parser.add_argument("--equity", type=float, default=1_000_000)
    parser.add_argument("--annual-cost", type=float, default=.02)
    parser.add_argument("--relief-rate", type=float, default=.02)
    args = parser.parse_args()
    if not math.isfinite(args.equity) or args.equity <= 0:
        parser.error("equity must be finite and positive")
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
        prices, tape = historical_tape(days)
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
