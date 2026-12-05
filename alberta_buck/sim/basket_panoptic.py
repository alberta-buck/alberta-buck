"""Measure the fee hurdle for covered TOKEN/BUCK call ranges on the frozen tapes.

Prices give the range's principal and inventory at close. They do not supply
swap volume or long option demand, so this is not a Panoptic premium backtest.
"""

from __future__ import annotations

import argparse
import csv
from dataclasses import asdict, dataclass
import json
import math
from pathlib import Path

from alberta_buck.sim.basket_overlay import (
    TAPE_FEEDS, TOKENS, TREND_BAND, TREND_HALFLIFE, causal_trend_and_turn, historical_tape, make_sell_range,
    marks_and_core,
)

EQUITY = 1_000_000.
TERM_DAYS = 30
CORE_FRACTION = .05
STRIKE_ABOVE_SPOT = .10
RANGE_WIDTH = .02
POLICIES = ("periodic", "above-trend")


@dataclass(frozen=True)
class Write:
    token: str
    opened: int
    closed: int
    notional_buck: float
    foregone_buck: float
    worst_core_shortfall: float
    reached_range: bool


def writes(prices, policy, *, equity=EQUITY, term=TERM_DAYS, cover=CORE_FRACTION, warmup=TREND_HALFLIFE):
    """Close each TOKEN's range before the next write and compare with holding its units."""
    if policy not in POLICIES or term <= 0 or not 0 < cover <= 1 or warmup < 0:
        raise ValueError("Expected a supported policy, positive term, valid core fraction and nonnegative warmup")
    core, marks = marks_and_core(prices, equity)
    next_write = [warmup] * len(core)
    for day, (_, gaps, _) in enumerate(causal_trend_and_turn(prices)):
        if day + term >= len(marks):
            break
        for i, target in enumerate(core):
            if day < next_write[i] or (policy == "above-trend" and gaps[i] < TREND_BAND):
                continue
            close = day + term
            next_write[i] = close
            units = cover * target
            spot = marks[day][i]
            lower = spot * (1 + STRIKE_ABOVE_SPOT)
            position = make_sell_range(units, lower, lower * (1 + RANGE_WIDTH))
            peak_price = max(marks[d][i] for d in range(day, close + 1))
            position.sqrt_p = math.sqrt(peak_price)
            min_token, _ = position.amounts()
            price = marks[close][i]
            position.sqrt_p = math.sqrt(price)
            token, buck = position.amounts()
            yield Write(TOKENS[i], day, close, units * spot, max(0., (units - token) * price - buck),
                        max(0., (units - min_token) / target), peak_price >= lower)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--feed", choices=TAPE_FEEDS, default="point",
                        help="price tape: point or proxy (quotes.feed), or the bridged hist- tapes")
    args = parser.parse_args(argv)
    args.output.mkdir(parents=True)
    summary = ["# Covered-call range fee hurdle", "",
               "| Days | Policy | Writes | Range reached | Principal gap (BUCK) | Hurdle (bp per write notional) | Worst TOKEN shortfall |",
               "|---:|---|---:|---:|---:|---:|---:|"]
    tapes = {}
    for days in (1827, 3653):
        prices, tapes[days] = historical_tape(days, args.feed)
        for policy in POLICIES:
            rows = list(writes(prices, policy))
            foregone = math.fsum(r.foregone_buck for r in rows)
            notional = math.fsum(r.notional_buck for r in rows)
            shortfall = max((r.worst_core_shortfall for r in rows), default=0.)
            with (args.output / f"{days}d-{policy}.csv").open("w", newline="") as stream:
                writer = csv.DictWriter(stream, list(Write.__dataclass_fields__))
                writer.writeheader()
                writer.writerows(asdict(row) for row in rows)
            hurdle = f"{10_000 * foregone / notional:.2f}" if notional else "–"
            reached = sum(r.reached_range for r in rows)
            summary.append(f"| {days} | {policy} | {len(rows)} | {reached} | {foregone:,.2f} | {hurdle} | {shortfall:.2%} |")
    (args.output / "inputs.json").write_text(json.dumps(dict(
        equity=EQUITY, term_days=TERM_DAYS, core_fraction=CORE_FRACTION, strike_above_spot=STRIKE_ABOVE_SPOT,
        range_width=RANGE_WIDTH, trend_halflife=TREND_HALFLIFE, trend_band=TREND_BAND, tapes=tapes), indent=2) + "\n")
    (args.output / "summary.md").write_text("\n".join(summary) + "\n")
    print("\n".join(summary))


if __name__ == "__main__":
    main()
