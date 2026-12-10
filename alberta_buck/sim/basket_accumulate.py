"""Credit-funded accumulation of under-weight TOKENs, released when their recovery slows.

The basket's core holds fixed units, so a TOKEN whose BUCK price falls is
under-weight by value. The sleeve issues BUCK against the basket's spare
credit and buys such a TOKEN while its gap g = log(price / neutral price) is
below -entry, holding ``size`` times the units the core lacks at neutral:
size x core units x (exp(-g) - 1). It keeps the units while the TOKEN
recovers and sells them by one of the release rules:

  neutral    as soon as g >= 0
  slowing    g >= 0 and the acceleration of smoothed g is negative
  overshoot  g >= band and the acceleration is negative
  trail      g has reached 0 and has since fallen ``band`` from its peak
  gradual    holds size x the current deficit, so it sells as the gap closes
  never      holds forever (the carry control)

Neutral is the TOKEN's opening BUCK price (``fixed``) or an exponential
average of its log price with the centre of mass of a one-, three- or
five-year mean (``ema1`` ...). The gap is smoothed by an exponential average
over ``span`` days; velocity is the same average of that path's daily change
and acceleration the same average of the velocity's daily change. Every
signal is a running average, as a contract would keep it. Signals use the
previous close. The sleeve may hold at most ``credit``
of the basket's credit headroom, measured without the sleeve. ``lend`` of the
sleeve's units can be kept on ``term``-day loans: loans are laddered, stop
while a TOKEN is sold down, and the remainder is sold as loans mature.

Relief is excluded (coverage 0): every BUCK the sleeve issues would earn the
same relief whatever it buys, so the study measures what the timing earns.
Results are compared with the same basket without a sleeve, and walk-forward
selection is tested against shuffled-return nulls.
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import statistics
from concurrent.futures import ProcessPoolExecutor
from dataclasses import asdict, dataclass, replace
from datetime import date, timedelta
from functools import lru_cache
from itertools import product
from pathlib import Path

from alberta_buck.sim.basket_facility import Market, Strategy, annualized, simulate_strategy
from alberta_buck.sim.basket_lending import Terms
from alberta_buck.sim.basket_overlay import TOKENS, WEIGHTS, marks_and_core
from alberta_buck.sim.basket_reversion import SPANS
from alberta_buck.sim.basket_timing import shuffled
from alberta_buck.sim.quotes.feed import daily_prices

EQUITY = 1e6
QUIET = Terms(.55, 0, .02, 0., 0.)
NO_RELIEF = Market(relief_coverage=0.)
BASE = Strategy("pool-20")
WARMUP = 365
TRAIN_START = {"point": date(2002, 1, 1), "proxy": date(2010, 1, 1), "futures": date(2010, 1, 1)}
FIRST_TEST = {"point": date(2008, 1, 1), "proxy": date(2014, 1, 1), "futures": date(2014, 1, 1)}
STEP_YEARS = 2
MAX_DRAWDOWN = -.10
RELEASES = ("neutral", "slowing", "overshoot", "trail", "gradual", "never")
NEUTRALS = ("fixed", "ema1", "ema3", "ema5")


@dataclass(frozen=True)
class Policy:
    neutral: str = "ema3"
    entry: float = .05
    turn: bool = False     # buy only while the decline is slowing
    size: float = 4.
    credit: float = .5
    release: str = "slowing"
    band: float = .05
    span: int = 20
    lend: float = 0.
    term: int = 7

    def label(self) -> str:
        parts = [self.neutral, f"e{self.entry:g}", "turn" if self.turn else "", f"x{self.size:g}",
                 f"c{self.credit:g}", self.release]
        if self.release in ("overshoot", "trail"):
            parts.append(f"b{self.band:g}")
        if self.turn or self.release in ("slowing", "overshoot"):
            parts.append(f"s{self.span}")
        if self.lend:
            parts.append(f"lend{self.lend:g}/{self.term}d")
        return " ".join(filter(None, parts))


def grid() -> list[Policy]:
    """Accumulation settings without lending; labels drop parameters a rule does not read."""
    out = {}
    for neutral, entry, turn, size, credit, release, span in product(
            NEUTRALS, (0., .05, .10), (False, True), (1., 4., 16.), (.1, .25, .5, 1.), RELEASES, (10, 30)):
        band = .05
        p = Policy(neutral, entry, turn, size, credit, release, band, span)
        out.setdefault(p.label(), p)
    return list(out.values())


def signals(marks, neutral: str, span: int):
    """Per TOKEN: gap g, and the acceleration of its smoothed path, for every day."""
    n = len(TOKENS)
    alpha = 2. / (span + 1.)
    gaps, accels = [], []
    for i in range(n):
        x = [math.log(m[i]) for m in marks]
        mean, beta = x[0], 0. if neutral == "fixed" else 2. / (int(neutral[-1]) * 365 + 1.)
        smooth = vel = acc = 0.
        g, a = [], []
        for v in x:
            mean += beta * (v - mean)
            gap = v - mean
            step = alpha * (gap - smooth)
            smooth += step
            change = alpha * (step - vel)
            vel += change
            acc += alpha * (change - acc)
            g.append(gap)
            a.append(acc)
        gaps.append(g)
        accels.append(a)
    return gaps, accels


def onchain_signals(prices, weights, neutral_days: int, span: int, means=None):
    """AccumulationSleeve's signals, day by day: per TOKEN (gap, acceleration).

    ``prices`` are in any one unit (USD or BUCK); x is each log price less the weight-averaged
    log price, so the unit cancels. ``neutral_days`` 0 fixes the mean at the first observation
    unless ``means`` seeds it, as ``AccumulationSleeve.seed`` does.
    """
    n = len(weights)
    total = math.fsum(weights)
    alpha = 2. / (span + 1.)
    beta = 0. if neutral_days == 0 else 2. / (neutral_days + 1.)
    mean = list(means) if means is not None else [0.] * n
    smooth, vel, acc = [0.] * n, [0.] * n, [0.] * n
    out = []
    for t, row in enumerate(prices):
        logs = [math.log(p) for p in row]
        avg = math.fsum(w * v for w, v in zip(weights, logs, strict=True)) / total
        day = []
        for i in range(n):
            x = logs[i] - avg
            if t == 0 and means is None:
                mean[i] = x
            else:
                mean[i] += beta * (x - mean[i])
            gap = x - mean[i]
            if t == 0:
                smooth[i] = gap
            step = alpha * (gap - smooth[i])
            smooth[i] += step
            change = alpha * (step - vel[i])
            vel[i] += change
            acc[i] += alpha * (change - acc[i])
            day.append((gap, acc[i]))
        out.append(day)
    return out


def onchain_means(prices, weights, neutral_days: int):
    """The means ``AccumulationSleeve.seed`` should start from after the history ``prices``."""
    beta = 2. / (neutral_days + 1.)
    total = math.fsum(weights)
    mean = None
    for row in prices:
        logs = [math.log(p) for p in row]
        avg = math.fsum(w * v for w, v in zip(weights, logs, strict=True)) / total
        x = [v - avg for v in logs]
        mean = x if mean is None else [m + beta * (v - m) for m, v in zip(mean, x, strict=True)]
    return mean


class Sleeve:
    """``simulate_strategy``'s accumulation hook for one policy on one tape."""

    def __init__(self, policy: Policy, prices, equity: float):
        self.policy = policy
        self.lend, self.term = policy.lend, policy.term
        self.core, marks = marks_and_core(prices, equity)
        self.gaps, self.accels = signals(marks, policy.neutral, policy.span)
        self.state = ["flat"] * len(TOKENS)
        self.peak = [-math.inf] * len(TOKENS)
        self.shares = 1.

    def targets(self, day, mark, held, budget, *, grain=0.):
        """Plan in TOKEN units with an optional minimum trade value in whole BUCK."""
        p = self.policy
        if day <= WARMUP:
            return list(held)
        t = day - 1
        want = list(held)
        for i in range(len(TOKENS)):
            g, a = self.gaps[i][t], self.accels[i][t]
            deficit = max(0., self.core[i] * self.shares * (math.exp(-g) - 1.))
            enter = g < -p.entry and (not p.turn or a > 0)
            if p.release == "gradual":
                if enter or (self.state[i] == "long" and g < 0):
                    self.state[i] = "long"
                    want[i] = p.size * deficit
                else:
                    self.state[i] = "flat"
                    want[i] = 0.
                continue
            economic = held[i] > 1e-12 and held[i] * mark[i] > grain
            if self.state[i] == "release":
                if economic:
                    want[i] = 0.
                    continue
                if held[i] > 1e-12 and not enter:
                    continue
                self.state[i] = "flat"
            if enter:
                self.state[i] = "long"
                self.peak[i] = -math.inf
                want[i] = max(held[i], p.size * deficit)
            elif self.state[i] == "long":
                if g >= 0:
                    self.peak[i] = max(self.peak[i], g)
                fire = {"neutral": g >= 0, "slowing": g >= 0 and a < 0, "overshoot": g >= p.band and a < 0,
                        "trail": self.peak[i] >= 0 and g <= self.peak[i] - p.band, "never": False}[p.release]
                if fire:
                    self.state[i] = "release"
                    if economic:
                        want[i] = 0.
            else:
                want[i] = 0.
        # Hold at most ``credit`` of the headroom; growth is scaled down, holdings are never forced out.
        value = math.fsum(h * m for h, m in zip(held, mark, strict=True))
        adds = [max(0., w - h) * m for w, h, m in zip(want, held, mark, strict=True)]
        room = p.credit * budget - value + math.fsum(max(0., h - w) * m for w, h, m in zip(want, held, mark))
        total = math.fsum(adds)
        if total > max(0., room):
            scale = max(0., room) / total
            want = [h + (w - h) * scale if w > h else w for w, h in zip(want, held, strict=True)]
        return want


@lru_cache(maxsize=None)
def load(feed: str, null_seed: int | None = None):
    start, end = SPANS[feed]
    prices, _ = daily_prices(start, (end - start).days + 1, feed, "published")
    if null_seed is not None:
        prices = shuffled(prices, null_seed)
    dates = [start + timedelta(days=k) for k in range(len(prices))]
    return prices, dates


def checkpoints(dates) -> list[int]:
    """Indexes of the first day of each month."""
    return [k for k, d in enumerate(dates) if d.day == 1]


@lru_cache(maxsize=None)
def baseline(feed: str, null_seed: int | None = None):
    prices, _ = load(feed, null_seed)
    return [r["nav_per_share"] for r in simulate_strategy(prices, EQUITY, BASE, NO_RELIEF, QUIET)]


def run(job):
    """One policy over a feed's span; ``job`` = (feed, policy, lend APR, null seed)."""
    feed, policy, apr, null_seed = job
    prices, dates = load(feed, null_seed)
    base = baseline(feed, null_seed)
    sleeve = Sleeve(policy, prices, EQUITY)
    market = replace(NO_RELIEF, lend_apr=apr)
    marks, peak, worst = [], 1., 0.
    sleeve_days = sleeve_sum = 0.
    last = None
    for row in simulate_strategy(prices, EQUITY, BASE, market, QUIET, accumulate=sleeve):
        sleeve.shares = row["shares"]
        ratio = row["nav_per_share"] / base[row["day"]]
        peak = max(peak, ratio)
        worst = min(worst, ratio / peak - 1.)
        sleeve_sum += row["acc_buck"] / row["shares"]
        sleeve_days += 1
        if dates[row["day"]].day == 1:
            marks.append(ratio)
        last = row
    years = (len(prices) - 1) / 365.25
    per_year = {k[4:-5]: v / EQUITY / years for k, v in last.items() if k.startswith("cum_") and k.endswith("_buck")}
    final_ratio = last["nav_per_share"] / base[last["day"]]
    return dict(feed=feed, label=policy.label(), policy=asdict(policy), apr=apr, null_seed=null_seed,
                excess=annualized(final_ratio - 1., len(prices)), drawdown=worst,
                monthly=marks, sleeve=sleeve_sum / sleeve_days / EQUITY, pnl=per_year["acc_pnl"],
                cost=per_year["acc_cost"], interest=per_year["acc_interest"] - per_year["acc_bad_debt"],
                min_headroom=last["min_headroom"])


def window_excess(record, lo, hi):
    """Annualized excess over the baseline between two month-start indexes, and its drawdown."""
    path = record["monthly"][lo:hi + 1]
    peak, worst = path[0], 0.
    for v in path:
        peak = max(peak, v)
        worst = min(worst, v / peak - 1.)
    years = (hi - lo) / 12.
    return (path[-1] / path[0]) ** (1. / years) - 1., worst


def _describe(xs):
    if not xs:
        return "no blocks"
    sd = statistics.stdev(xs) if len(xs) > 1 else 0.
    tstat = statistics.fmean(xs) / (sd / math.sqrt(len(xs))) if sd else float("nan")
    return (f"equal-weight mean {statistics.fmean(xs):+.2%} a year, "
            f"{sum(x > 0 for x in xs)}/{len(xs)} blocks positive, t {tstat:+.1f}")


def duration_weighted_excess(blocks):
    """Compound hypothetical block returns, weighted by their calendar months."""
    durations = [(hi.year - lo.year) * 12 + hi.month - lo.month for lo, hi in (b["block"] for b in blocks)]
    if not durations:
        return 0.
    log_return = math.fsum(months * math.log1p(b["test"]) for months, b in zip(durations, blocks, strict=True))
    return math.expm1(log_return / sum(durations))


def walk_forward(feed, records):
    """Select on prior month starts and score the selected policy's continuous path on each test block.

    Each candidate carries the inventory it would have accumulated before the switch.
    Switching scores therefore exclude inventory transfers and transition trades.
    """
    _, dates = load(feed)
    months = [dates[k] for k in checkpoints(dates)]
    index = {m: k for k, m in enumerate(months)}
    blocks, t = [], FIRST_TEST[feed]
    while True:
        end = date(t.year + STEP_YEARS, 1, 1)
        if end not in index:
            end = months[-1]
        if t >= end:
            break
        blocks.append((t, end))
        if end == months[-1]:
            break
        t = end
    out = []
    for lo, hi in blocks:
        train = [(r, *window_excess(r, index[TRAIN_START[feed]], index[lo])) for r in records]
        safe = [x for x in train if x[2] >= MAX_DRAWDOWN] or train
        chosen = max(safe, key=lambda x: x[1])[0]
        test, test_dd = window_excess(chosen, index[lo], index[hi])
        out.append(dict(block=(lo, hi), chosen=chosen["label"], train=max(safe, key=lambda x: x[1])[1],
                        test=test, test_drawdown=test_dd))
    return out


def lending_grid(policy: Policy) -> list[tuple[Policy, float]]:
    out = [(policy, 0.)]
    for lend, term, apr in product((.25, .5, 1.), (3, 7, 14, 30), (0., .01, .04)):
        out.append((replace(policy, lend=lend, term=term), apr))
    return out


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("output", type=Path)
    parser.add_argument("--feeds", nargs="+", default=["futures", "point"], choices=sorted(SPANS))
    parser.add_argument("--nulls", type=int, default=8, help="shuffled tapes for the walk-forward null")
    parser.add_argument("--fixed-nulls", type=int, default=100, help="shuffled tapes for the chosen policy")
    parser.add_argument("--jobs", type=int, default=12)
    args = parser.parse_args(argv)
    args.output.mkdir(parents=True)
    policies = grid()
    summary = ["# Credit-funded accumulation of under-weight TOKENs", "",
               f"{len(policies)} accumulation settings per feed. Pools 20% of equity throughout; relief excluded; "
               "lending off unless stated. Excess is the annualized share return over the same basket without "
               "the sleeve, in BUCK. Full-span returns use the final close. Full-span drawdowns are sampled daily "
               "and block drawdowns at month starts. Both use the same treatment/control ratio.", ""]
    records_out = []
    with ProcessPoolExecutor(args.jobs) as pool:
        for feed in args.feeds:
            _, dates = load(feed)
            records = list(pool.map(run, [(feed, p, .01, None) for p in policies], chunksize=8))
            records_out += records
            by_label = {r["label"]: r for r in records}
            summary += [f"## {feed} feed, {SPANS[feed][0]} to {SPANS[feed][1]}", ""]

            def table(title, key, keys):
                lines = [f"### Best in hindsight by {title}", "",
                         f"| {title} | Setting | Excess | Drawdown | Mean sleeve | Sleeve P&L | Costs |",
                         "|---|---|---:|---:|---:|---:|---:|"]
                for k in keys:
                    group = [r for r in records if key(r) == k]
                    if not group:
                        continue
                    r = max(group, key=lambda r: r["excess"])
                    lines.append(f"| {k} | {r['label']} | {r['excess']:+.2%} | {r['drawdown']:+.2%} "
                                 f"| {r['sleeve']:.1%} | {r['pnl']:+.2%} | {-r['cost']:+.2%} |")
                return lines + [""]

            summary += table("release rule", lambda r: r["policy"]["release"], RELEASES)
            summary += table("credit share", lambda r: r["policy"]["credit"], (.1, .25, .5, 1.))
            summary += table("neutral", lambda r: r["policy"]["neutral"], NEUTRALS)
            summary += table("size", lambda r: r["policy"]["size"], (1., 4., 16.))
            safe = [r for r in records if r["drawdown"] >= MAX_DRAWDOWN]
            summary += [f"{len(safe)} of {len(records)} settings kept the drawdown within {MAX_DRAWDOWN:.0%}; "
                        f"{sum(r['excess'] > 0 for r in records)} had a positive excess.", ""]

            wf = walk_forward(feed, records)
            summary += [f"### Walk-forward: refit from {TRAIN_START[feed].year} before each {STEP_YEARS}-year block", "",
                        "Selection uses the highest training excess among settings whose month-start drawdown "
                        f"stayed within {MAX_DRAWDOWN:.0%} when one qualifies.",
                        "Each block inherits the inventory that its selected policy would have accumulated "
                        "before the switch. The compounded result is hypothetical and excludes transition trades.", "",
                        "| Test block | Chosen on training | Training | Test | Test drawdown |",
                        "|---|---|---:|---:|---:|"]
            for b in wf:
                summary.append(f"| {b['block'][0]}–{b['block'][1]} | {b['chosen']} | {b['train']:+.2%} "
                               f"| {b['test']:+.2%} | {b['test_drawdown']:+.2%} |")
            real = [b["test"] for b in wf]
            weighted = duration_weighted_excess(wf)
            summary += ["", f"- Walk-forward test excess: {_describe(real)}.",
                        f"- Duration-weighted geometric excess: {weighted:+.2%} a year."]

            # The whole selection procedure on shuffled tapes: no serial structure, same volatility and correlation.
            null_means, null_weighted = [], []
            for seed in range(1, args.nulls + 1):
                null = list(pool.map(run, [(feed, p, .01, seed) for p in policies], chunksize=8))
                null_blocks = walk_forward(feed, null)
                null_means.append(statistics.fmean(b["test"] for b in null_blocks))
                null_weighted.append(duration_weighted_excess(null_blocks))
            if null_means:
                mean = statistics.fmean(real)
                summary.append(f"- The same walk-forward on {len(null_means)} shuffled tapes: mean test excess "
                               f"{statistics.fmean(null_means):+.2%} (range {min(null_means):+.2%} to "
                               f"{max(null_means):+.2%}); {sum(m >= mean for m in null_means)} at or above the real "
                               f"{mean:+.2%}.")
                summary.append(f"- Duration-weighted geometric excess on shuffled tapes: "
                               f"mean {statistics.fmean(null_weighted):+.2%}; "
                               f"{sum(m >= weighted for m in null_weighted)} at or above the real {weighted:+.2%}.")

            final = wf[-1]["chosen"]
            chosen = next(p for p in policies if p.label() == final)
            fixed = list(pool.map(run, [(feed, chosen, .01, s) for s in range(1, args.fixed_nulls + 1)]))
            excess = [r["excess"] for r in fixed]
            summary.append(f"- The last block's choice ({final}) over the whole span: {by_label[final]['excess']:+.2%} "
                           f"a year, drawdown {by_label[final]['drawdown']:+.2%}; on {len(excess)} shuffled tapes "
                           f"mean {statistics.fmean(excess):+.2%}, sd {statistics.pstdev(excess):.2%}, "
                           f"{sum(e >= by_label[final]['excess'] for e in excess)} at or above.")
            records_out += fixed

            summary += ["", f"### Lending the sleeve ({final})", "",
                        "Lent units are sold only as their loans mature, so a release waits up to one term. "
                        "At 0% APR the difference from the unlent sleeve is the cost of that delay.", "",
                        "| Lent share | Term | APR | Excess | Over unlent | Drawdown | Lending net |",
                        "|---:|---:|---:|---:|---:|---:|---:|"]
            lend = list(pool.map(run, [(feed, p, apr, None) for p, apr in lending_grid(chosen)]))
            records_out += lend
            unlent = lend[0]["excess"]
            for r in lend:
                p = r["policy"]
                summary.append(f"| {p['lend']:.0%} | {p['term']} d | {r['apr']:.0%} | {r['excess']:+.2%} "
                               f"| {r['excess'] - unlent:+.2%} | {r['drawdown']:+.2%} | {r['interest']:+.2%} |")
            summary.append("")

    with (args.output / "results.csv").open("w", newline="") as stream:
        fields = ["feed", "label", "apr", "null_seed", "excess", "drawdown", "sleeve", "pnl", "cost", "interest",
                  "min_headroom"]
        writer = csv.DictWriter(stream, fields, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(records_out)
    (args.output / "inputs.json").write_text(json.dumps(dict(
        policies=[asdict(p) for p in policies], spans={k: [str(d) for d in v] for k, v in SPANS.items()},
        train_start={k: str(v) for k, v in TRAIN_START.items()}, first_test={k: str(v) for k, v in FIRST_TEST.items()},
        step_years=STEP_YEARS, max_drawdown=MAX_DRAWDOWN, nulls=args.nulls, fixed_nulls=args.fixed_nulls,
        weights=WEIGHTS), indent=2) + "\n")
    (args.output / "summary.md").write_text("\n".join(summary) + "\n")
    print("\n".join(summary))


if __name__ == "__main__":
    main()
