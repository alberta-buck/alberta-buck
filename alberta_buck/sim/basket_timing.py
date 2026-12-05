"""Check the patient overlay's entry timing on causal tapes against random-walk worlds.

The frozen ``hist-*`` tapes bridge monthly anchors that are stamped on the
first day of their month, so each day already moves toward a monthly average
that is published weeks later. Between anchors the path is a Brownian bridge
pinned to both anchors, so every intra-month excursion returns. This replay
reruns the credit-funded hold overlay on the frozen bridges, on the same
bridges delayed until both anchors are published, and on a causal tape that
holds the latest published average.

The null world replaces each TOKEN's monthly anchors with a correlated random
walk of the same monthly volatility, then builds the same three tapes from
it. Random-walk anchors contain no reversion, so an overlay gain that appears
in the null is produced by the tape construction.
"""

from __future__ import annotations

import argparse
import bisect
import csv
import hashlib
import json
import math
import random
import statistics
from dataclasses import asdict, dataclass
from datetime import date, datetime, timedelta
from pathlib import Path

from alberta_buck.sim.basket_overlay import (
    OUTSIDE_COST,
    TOKENS,
    TREND_BAND,
    TREND_HALFLIFE,
    TURN_WINDOW,
    causal_trend_and_turn,
    historical_tape,
    marks_and_core,
)


# Quote metric and source for each basket TOKEN (see gen_historical.BINDINGS).
ANCHOR_METRICS = (("LABR", "LABR_US", "us"), ("CNST", "CNST", "us"), ("FOOD", "FOOD_US", "us"),
                  ("NRGC", "NRGC", "us"), ("PAXG", "XAU", "xau"))
# Days after the end of the month before its average is public. Average hourly
# earnings appear in the first-Friday employment report; PPI and CPI average
# prices about mid-month; a monthly gold average is known when the month closes.
PUBLICATION_LAG_DAYS = {"LABR": 7, "CNST": 14, "FOOD": 14, "NRGC": 14, "PAXG": 1}
CREDIT_FRACTION = .25
NULL_WORLDS = 200


def _next_month(d: date) -> date:
    return date(d.year + (d.month == 12), d.month % 12 + 1, 1)


def published_anchors(lags=PUBLICATION_LAG_DAYS):
    """Return {TOKEN: [(publication date, monthly value), ...]} in USD."""
    return {sym: [(_next_month(d) + timedelta(days=lags[sym]), v) for d, v in anchors]
            for sym, anchors in stamped_anchors().items()}


def causal_tape(days, lags=PUBLICATION_LAG_DAYS):
    """Daily closes over the frozen window holding only the latest published anchor."""
    _, frozen = historical_tape(days)
    start = date.fromisoformat(frozen["start"])
    anchors = published_anchors(lags)
    series = []
    for sym in TOKENS:
        published = [d for d, _ in anchors[sym]]
        values = [v for _, v in anchors[sym]]
        column = []
        for k in range(days):
            idx = bisect.bisect_right(published, start + timedelta(days=k)) - 1
            if idx < 0:
                raise ValueError(f"no {sym} anchor published by {start + timedelta(days=k)}")
            column.append(values[idx])
        series.append(column)
    prices = list(zip(*series, strict=True))
    digest = hashlib.sha256(json.dumps({s: [(d.isoformat(), v) for d, v in a]
                                        for s, a in anchors.items()}).encode()).hexdigest()
    return prices, dict(start=frozen["start"], end=frozen["end"], lags=dict(lags), anchors_sha256=digest)


def lagged_tape(days, lags=PUBLICATION_LAG_DAYS):
    """The frozen bridges, delayed until both anchors of every bridge are published.

    A bridge through month ``m`` ends on the average of month ``m + 1``, which
    is public ``lag`` days after month ``m + 2`` begins. Delaying each TOKEN by
    62 days plus its lag keeps the bridges' daily texture without using an
    unpublished average.
    """
    from alberta_buck.sim.quotes import QuoteSource, Unit
    from alberta_buck.sim.quotes.metrics import US_TOKENS

    _, frozen = historical_tape(days)
    start = date.fromisoformat(frozen["start"])
    sources = {"us": QuoteSource(Unit.USD, tokens=US_TOKENS), "xau": QuoteSource(Unit.USD)}
    delays = {sym: 62 + lags[sym] for sym in TOKENS}
    series = [[sources[src].at(metric, start + timedelta(days=k - delays[sym])) for k in range(days)]
              for sym, metric, src in ANCHOR_METRICS]
    return list(zip(*series, strict=True)), dict(start=frozen["start"], end=frozen["end"], delay_days=delays)


@dataclass
class Trade:
    token: str
    signal_day: int
    entry_day: int
    exit_day: int
    closed: bool
    draw: float
    units: float
    entry_mark: float
    exit_mark: float
    relief: float
    pnl: float


def trade_pnl(draw, entry_mark, exit_mark, hold_days, relief_rate):
    """BUCK gain of buying with issued BUCK, selling later and repaying, both legs at OUTSIDE_COST.

    The issued BUCK is spent on TOKEN, so it pays no demurrage; the principal
    accrues relief at ``relief_rate`` while open.
    """
    relief = draw * relief_rate * hold_days / 365.25
    proceeds = draw * (1. - OUTSIDE_COST) * (exit_mark / entry_mark) * (1. - OUTSIDE_COST)
    return proceeds - draw + relief, relief


def overlay_trades(prices, equity, credit_fraction=CREDIT_FRACTION, fill_delay=1, relief_rate=0.,
                   halflife=TREND_HALFLIFE, band=TREND_BAND, turn_window=TURN_WINDOW):
    """Replay the hold overlay of ``basket_overlay.simulate_patient_overlay``.

    A decision made from close ``t`` fills at close ``t + fill_delay``. Entries
    use the causal EWMA band and slowdown trigger, size each TOKEN at its
    credit share and exit once the USD close regains the EWMA level recorded
    when the signal fired. Returns the trades and the final BUCK gain per
    opening share, which matches the original hold arm when ``fill_delay=0``
    and ``relief_rate=0``.
    """
    _, marks = marks_and_core(prices, equity)
    signals = list(causal_trend_and_turn(prices, halflife, band, turn_window))
    n = len(TOKENS)
    days = len(prices)
    held = [0.] * n
    debt = [0.] * n
    cash = 0.
    target = [0.] * n
    pending_exit = [None] * n
    opened = [None] * n
    trades: list[Trade] = []
    cap_total = equity * credit_fraction
    cap_each = cap_total / n

    for day in range(days):
        mark = marks[day]
        if day > 0 and relief_rate > 0:
            debt = [d * (1. - relief_rate / 365.25) for d in debt]
        # Exits decided from an earlier close fill now.
        seen = day - fill_delay
        for i in range(n):
            if target[i] > 0 and pending_exit[i] is None and seen >= 0 and prices[seen][i] >= target[i]:
                pending_exit[i] = seen
            if pending_exit[i] is not None and day >= pending_exit[i] + fill_delay:
                gross = held[i] * mark[i]
                cash += gross * (1. - OUTSIDE_COST)
                repay = min(cash, debt[i])
                cash -= repay
                debt[i] -= repay
                trades.append(_close(opened[i], day, mark[i], True, relief_rate))
                held[i] = 0.
                target[i] = 0.
                pending_exit[i] = None
                opened[i] = None
        # Entries signalled at an earlier close fill now.
        if seen < 0:
            continue
        trend_usd, _, triggers = signals[seen]
        used = math.fsum(debt)
        for i in range(n):
            if not triggers[i] or target[i] > 0:
                continue
            room = min(cap_each - debt[i], cap_total - used)
            if room <= 1e-6:
                continue
            if trend_usd[i] / prices[seen][i] <= 1.01:
                continue
            units = room * (1. - OUTSIDE_COST) / mark[i]
            held[i] += units
            debt[i] += room
            used += room
            target[i] = trend_usd[i]
            opened[i] = (TOKENS[i], seen, day, room, units, mark[i])
    last = days - 1
    for i in range(n):
        if opened[i] is not None:
            trades.append(_close(opened[i], last, marks[last][i], False, relief_rate))
    nav = math.fsum(h * m for h, m in zip(held, marks[last][:n], strict=True)) + cash - math.fsum(debt)
    return trades, nav / equity


def _close(opened, exit_day, exit_mark, closed, relief_rate):
    token, signal_day, entry_day, draw, units, entry_mark = opened
    pnl, relief = trade_pnl(draw, entry_mark, exit_mark, exit_day - entry_day, relief_rate)
    return Trade(token, signal_day, entry_day, exit_day, closed, draw, units, entry_mark, exit_mark, relief, pnl)


def stamped_anchors():
    """Return {TOKEN: [(month start, monthly value), ...]} in USD."""
    from alberta_buck.sim.quotes import QuoteSource, Unit
    from alberta_buck.sim.quotes.metrics import US_TOKENS

    sources = {"us": QuoteSource(Unit.USD, tokens=US_TOKENS), "xau": QuoteSource(Unit.USD)}
    return {sym: [(stamp.date(), value) for stamp, value in sources[src].anchors(metric)]
            for sym, metric, src in ANCHOR_METRICS}


def _cholesky(matrix):
    n = len(matrix)
    lower = [[0.] * n for _ in range(n)]
    for i in range(n):
        for j in range(i + 1):
            total = matrix[i][j] - math.fsum(lower[i][k] * lower[j][k] for k in range(j))
            lower[i][j] = math.sqrt(max(total, 1e-18)) if i == j else total / lower[j][j]
    return lower


def null_anchors(real, start, end, seed, history=date(2013, 1, 1)):
    """Correlated random-walk anchors on the real anchor dates from ``history`` on.

    Each TOKEN keeps its first value and its monthly log volatility over
    [start, end]; the steps share the TOKENs' monthly return correlation.
    """
    dates = sorted(set.intersection(*({d for d, _ in real[sym] if d >= history} for sym in TOKENS)))
    values = {sym: dict(real[sym]) for sym in TOKENS}
    window = [d for d in dates if start <= d <= end]
    rets = {sym: [math.log(values[sym][b] / values[sym][a]) for a, b in zip(window, window[1:])]
            for sym in TOKENS}
    sd = [statistics.pstdev(rets[sym]) for sym in TOKENS]
    corr = [[statistics.correlation(rets[a], rets[b]) if a != b else 1. for b in TOKENS] for a in TOKENS]
    lower = _cholesky(corr)
    rng = random.Random(seed)
    level = [math.log(values[sym][dates[0]]) for sym in TOKENS]
    out = {sym: [(dates[0], values[sym][dates[0]])] for sym in TOKENS}
    for d in dates[1:]:
        z = [rng.gauss(0., 1.) for _ in TOKENS]
        for i, sym in enumerate(TOKENS):
            level[i] += sd[i] * math.fsum(lower[i][k] * z[k] for k in range(i + 1))
            out[sym].append((d, math.exp(level[i])))
    return out


def tapes_from_anchors(anchors, start, days, lags=PUBLICATION_LAG_DAYS):
    """Build the bridged, lagged and causal tapes from stamped monthly anchors."""
    from alberta_buck.sim.quotes import walks
    from alberta_buck.sim.quotes.source import DEFAULT_AMP, DEFAULT_VOL_WINDOW, _TokenModel

    library = walks.library()
    cols = {"bridged": [], "lagged": [], "causal": []}
    dates = [start + timedelta(days=k) for k in range(days)]
    for sym in TOKENS:
        model = _TokenModel(sym, anchors[sym], library, DEFAULT_AMP, DEFAULT_VOL_WINDOW)
        shift = timedelta(days=62 + lags[sym])
        cols["bridged"].append([model.at(datetime(d.year, d.month, d.day)) for d in dates])
        cols["lagged"].append([model.at(datetime(d.year, d.month, d.day) - shift) for d in dates])
        published = [_next_month(d) + timedelta(days=lags[sym]) for d, _ in anchors[sym]]
        values = [v for _, v in anchors[sym]]
        cols["causal"].append([values[bisect.bisect_right(published, d) - 1] for d in dates])
    return {kind: list(zip(*columns, strict=True)) for kind, columns in cols.items()}


def null_returns(start, days, seeds, equity=1e6, credit_fraction=CREDIT_FRACTION, fill_delay=1):
    """Overlay returns and trade counts per tape kind over random-walk worlds."""
    real = stamped_anchors()
    end = start + timedelta(days=days - 1)
    out = {kind: [] for kind in ("bridged", "lagged", "causal")}
    for seed in seeds:
        tapes = tapes_from_anchors(null_anchors(real, start, end, seed), start, days)
        for kind, prices in tapes.items():
            trades, ret = overlay_trades(prices, equity, credit_fraction, fill_delay)
            out[kind].append((ret, len(trades)))
    return out


def shuffled(prices, seed):
    """The same daily return vectors in a random order: no serial dependence, same endpoints.

    Each day's returns move together, so the TOKENs keep their correlation.
    """
    rng = random.Random(seed)
    steps = [tuple(math.log(b / a) for a, b in zip(r0, r1, strict=True)) for r0, r1 in zip(prices, prices[1:])]
    rng.shuffle(steps)
    level = [math.log(p) for p in prices[0]]
    out = [tuple(prices[0])]
    for step in steps:
        level = [lv + st for lv, st in zip(level, step, strict=True)]
        out.append(tuple(math.exp(lv) for lv in level))
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--equity", type=float, default=1_000_000)
    parser.add_argument("--credit-fraction", type=float, default=CREDIT_FRACTION)
    parser.add_argument("--relief-rate", type=float, default=0.)
    parser.add_argument("--null-worlds", type=int, default=NULL_WORLDS)
    args = parser.parse_args()
    if not math.isfinite(args.equity) or args.equity <= 0 or not 0 < args.credit_fraction <= 1:
        parser.error("use positive equity and a credit fraction in (0, 1]")
    args.output.mkdir(parents=True)

    summary = [
        "# Patient overlay timing on causal tapes", "",
        f"Credit cap {args.credit_fraction:.0%} of equity, {args.credit_fraction / len(TOKENS):.0%} per TOKEN. "
        f"Relief on open principal {args.relief_rate:.2%}. Each null runs the overlay with next-day fills on "
        f"{args.null_worlds} random-walk worlds built into the same kind of tape.", "",
        "| Tape | Prices | Fill | Trades | Overlay return | Avg exposure | Null mean | Null sd "
        "| Null mean trades | Null share >= overlay |",
        "|---|---|---|---:|---:|---:|---:|---:|---:|---:|",
    ]
    token_lines = ["", "## Realized gain by TOKEN (BUCK)", "",
                   "| Tape | Prices | Fill | " + " | ".join(TOKENS) + " |",
                   "|---|---|---|" + "---:|" * len(TOKENS)]
    inputs = {}
    for days in (1827, 3653):
        tapes = {"bridged": historical_tape(days), "lagged": lagged_tape(days), "causal": causal_tape(days)}
        start = date.fromisoformat(tapes["causal"][1]["start"])
        null = null_returns(start, days, range(1, args.null_worlds + 1), args.equity, args.credit_fraction)
        for kind, (prices, tape) in tapes.items():
            inputs[f"{days}d-{kind}"] = tape
            outcomes = [r for r, _ in null[kind]]
            for delay in (0, 1):
                trades, ret = overlay_trades(prices, args.equity, args.credit_fraction, delay, args.relief_rate)
                exposure = math.fsum(t.draw * (t.exit_day - t.entry_day) for t in trades) / len(prices)
                fill = "same day" if delay == 0 else "next day"
                tag = f"{days}d-{kind}-delay{delay}"
                with (args.output / f"{tag}-trades.csv").open("w", newline="") as stream:
                    fields = ["entry_date", "exit_date", *asdict(trades[0])] if trades else ["token"]
                    writer = csv.DictWriter(stream, fields)
                    writer.writeheader()
                    for t in trades:
                        writer.writerow(dict(entry_date=start + timedelta(days=t.entry_day),
                                             exit_date=start + timedelta(days=t.exit_day), **asdict(t)))
                null_cells = (f"{statistics.fmean(outcomes):+.2%} | {statistics.pstdev(outcomes):.2%} "
                              f"| {statistics.fmean(n for _, n in null[kind]):.1f} "
                              f"| {sum(r >= ret for r in outcomes) / len(outcomes):.2f}"
                              if delay == 1 else "| | |")
                summary.append(f"| {days}d | {kind} | {fill} | {len(trades)} | {ret:+.2%} "
                               f"| {exposure / args.equity:.2%} | {null_cells} |")
                token_lines.append(f"| {days}d | {kind} | {fill} | " + " | ".join(
                    f"{math.fsum(t.pnl for t in trades if t.token == s):+,.0f}" for s in TOKENS) + " |")
    summary.extend([
        "", "## Point-price feeds", "",
        "The null shuffles the order of each tape's daily return vectors, which removes reversion and "
        f"momentum and keeps volatility, correlation and endpoints. {args.null_worlds} shuffles per row, "
        "next-day fills.", "",
        "| Tape | Feed | Fill | Trades | Overlay return | Avg exposure | Null mean | Null sd "
        "| Null mean trades | Null share >= overlay |",
        "|---|---|---|---:|---:|---:|---:|---:|---:|---:|",
    ])
    for days in (1827, 3653):
        for feed in ("point", "proxy"):
            prices, tape = historical_tape(days, feed)
            inputs[f"{days}d-{feed}"] = tape
            start = date.fromisoformat(tape["start"])
            null = [overlay_trades(shuffled(prices, seed), args.equity, args.credit_fraction, 1)
                    for seed in range(1, args.null_worlds + 1)]
            outcomes = [r for _, r in null]
            for delay in (0, 1):
                trades, ret = overlay_trades(prices, args.equity, args.credit_fraction, delay, args.relief_rate)
                exposure = math.fsum(t.draw * (t.exit_day - t.entry_day) for t in trades) / len(prices)
                with (args.output / f"{days}d-{feed}-delay{delay}-trades.csv").open("w", newline="") as stream:
                    fields = ["entry_date", "exit_date", *asdict(trades[0])] if trades else ["token"]
                    writer = csv.DictWriter(stream, fields)
                    writer.writeheader()
                    for t in trades:
                        writer.writerow(dict(entry_date=start + timedelta(days=t.entry_day),
                                             exit_date=start + timedelta(days=t.exit_day), **asdict(t)))
                null_cells = (f"{statistics.fmean(outcomes):+.2%} | {statistics.pstdev(outcomes):.2%} "
                              f"| {statistics.fmean(len(t) for t, _ in null):.1f} "
                              f"| {sum(r >= ret for r in outcomes) / len(outcomes):.2f}"
                              if delay == 1 else "| | |")
                fill = "same day" if delay == 0 else "next day"
                summary.append(f"| {days}d | {feed} | {fill} | {len(trades)} | {ret:+.2%} "
                               f"| {exposure / args.equity:.2%} | {null_cells} |")
                token_lines.append(f"| {days}d | {feed} | {fill} | " + " | ".join(
                    f"{math.fsum(t.pnl for t in trades if t.token == s):+,.0f}" for s in TOKENS) + " |")
    summary.extend(token_lines)
    (args.output / "inputs.json").write_text(json.dumps(dict(
        equity=args.equity, credit_fraction=args.credit_fraction, relief_rate=args.relief_rate,
        null_worlds=args.null_worlds, outside_cost=OUTSIDE_COST, trend_halflife=TREND_HALFLIFE,
        trend_band=TREND_BAND, turn_window=TURN_WINDOW, tapes=inputs), indent=2) + "\n")
    (args.output / "summary.md").write_text("\n".join(summary) + "\n")
    print("\n".join(summary))


if __name__ == "__main__":
    main()
