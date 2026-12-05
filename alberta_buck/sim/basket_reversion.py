"""Inflation-anchored reversion strategies for the BUCK basket: fit on one period, test on another.

Hypothesis: each commodity's USD price reverts toward the CPI path, delayed by
a commodity-specific lag. For TOKEN i the gap is

    x_i(t) = log p_i(t) - log CPI(month of t - L_i)

using only CPI values published by t. Its mean is either fixed from the
training window or a trailing three- or five-year average. BUCK is the
basket itself, so only a TOKEN's gap relative to the basket can earn BUCK:
d_i = z_i - sum_j w_j z_j with z_i = x_i - mean.

Each lag L_i is fitted on the training window alone: the lag of 0-24 months
whose CPI year-over-year growth correlates best with the TOKEN's own. The
strategy keeps the required issuer-funded TOKEN/BUCK pools (20% of equity)
and a 50% issuer book whose weights are tilted by exp(-k d_i) within a cap,
using the previous close's signal. Optional covered calls are written only
on TOKENs whose d_i exceeds a threshold, and the pools can rebalance to the
same tilted weights. A grid of these settings is run on the training window;
the best is frozen and run on the test window, against the untilted book, the
best setting in hindsight and shuffled-return nulls of the test window.
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import statistics
from concurrent.futures import ProcessPoolExecutor
from dataclasses import asdict, dataclass
from datetime import date, timedelta
from functools import lru_cache
from itertools import product
from pathlib import Path

from alberta_buck.sim.basket_facility import Market, Strategy, annualized, simulate_strategy
from alberta_buck.sim.basket_lending import Terms
from alberta_buck.sim.basket_overlay import TOKENS, WEIGHTS
from alberta_buck.sim.basket_timing import shuffled
from alberta_buck.sim.quotes.feed import daily_prices, default_cache, observations

EQUITY = 1e6
QUIET = Terms(.55, 0, .02, 0., 0.)
LAGS = tuple(range(25))
SPANS = {"point": (date(2001, 1, 1), date(2026, 6, 30)), "proxy": (date(2009, 1, 1), date(2026, 6, 30)),
         "futures": (date(2009, 1, 1), date(2026, 6, 30))}
# Two halves of each span; each half trains once and tests once.
HALVES = {"point": ((date(2004, 1, 1), date(2014, 12, 31)), (date(2015, 1, 1), date(2026, 6, 30))),
          "proxy": ((date(2011, 1, 1), date(2018, 6, 30)), (date(2018, 7, 1), date(2026, 6, 30))),
          "futures": ((date(2011, 1, 1), date(2018, 6, 30)), (date(2018, 7, 1), date(2026, 6, 30)))}
NULLS = 200


@dataclass(frozen=True)
class Config:
    k: float                      # tilt strength on the relative gap
    cap: float = 1.               # tilt multipliers stay within [1 - cap, 1 + cap]
    band: float = .10             # relative drift that trades the book
    mean: str = "fixed"           # fixed (training mean) | roll3 | roll5 (trailing years)
    lags: str = "scan"            # scan (fitted CPI lag) | zero
    call_gate: float | None = None  # write calls only where d_i exceeds this
    pool_tilt: bool = False       # rebalance the pools to the tilted weights
    mix: bool = False             # control: rebalance the book to the opening value weights, no CPI signal
    only: str | None = None       # attribution: tilt this TOKEN alone

    def strategy(self) -> Strategy:
        return Strategy("reversion", pool=.20, book=.50, calls=.10 if self.call_gate is not None else 0.,
                        rebalance_band=.10 if self.pool_tilt else 0., tilt_band=self.band)

    def label(self) -> str:
        if self.mix:
            core = f"constant-mix band{self.band:g}"
        elif self.k == 0:
            core = "untilted"
        else:
            core = f"k{self.k:g} cap{self.cap:g} band{self.band:g} {self.mean} lag-{self.lags}"
        pools = ("pool-tilt" if self.k else "pool-rebal") if self.pool_tilt else ""
        extras = [f"calls>{self.call_gate:g}" if self.call_gate is not None else "", pools,
                  f"only-{self.only}" if self.only else ""]
        return " ".join([core, *filter(None, extras)])

    def causal_on(self, train, test) -> bool:
        """A mean fixed from the training window is only causal when training precedes the test."""
        return self.mean != "fixed" or self.k == 0 or train[1] < test[0]


def grid() -> list[Config]:
    out = [Config(0., call_gate=g, pool_tilt=p) for g, p in product((None, .10), (False, True))]
    out += [Config(0., band=b, mix=True) for b in (.05, .25)]
    out += [Config(k, cap, band, mean, lags, gate, pool)
            for k, cap, band, mean, lags, gate, pool in product(
                (1., 2., 4., 8.), (.5, 1.), (.05, .25), ("fixed", "roll3", "roll5"), ("scan", "zero"),
                (None, .10), (False, True))]
    return out


def _month_shift(m: date, k: int) -> date:
    idx = m.year * 12 + m.month - 1 + k
    return date(idx // 12, idx % 12 + 1, 1)


@lru_cache(maxsize=None)
def cpi_months() -> dict[date, tuple[float, date]]:
    """CPI-U by month: (index, publication date)."""
    obs, _ = observations("bls-cpi:cpi", default_cache())
    return {o.ref.replace(day=1): (o.value, o.published) for o in obs}


def lagged_cpi(dates, lag_months: int) -> list[float]:
    """CPI for the month ``lag_months`` before each date, or the latest earlier month already published."""
    cpi = cpi_months()
    out = []
    for d in dates:
        m = _month_shift(d.replace(day=1), -lag_months)
        while m not in cpi or cpi[m][1] > d:
            m = _month_shift(m, -1)
        out.append(cpi[m][0])
    return out


def lag_profile(dates, column, start, end) -> dict[int, float]:
    """Correlation of the TOKEN's year-over-year log growth with CPI's, L months earlier."""
    cpi = {m: math.log(v) for m, (v, _) in cpi_months().items()}
    month_end = {}
    for d, v in zip(dates, column):
        month_end[d.replace(day=1)] = math.log(v)
    months = [m for m in sorted(month_end) if start <= m <= end]
    out = {}
    for lag in LAGS:
        xs, ys = [], []
        for m in months:
            a, b, c = _month_shift(m, -12), _month_shift(m, -lag), _month_shift(m, -lag - 12)
            if a in month_end and b in cpi and c in cpi:
                xs.append(month_end[m] - month_end[a])
                ys.append(cpi[b] - cpi[c])
        out[lag] = statistics.correlation(xs, ys)
    return out


@lru_cache(maxsize=None)
def load(feed: str):
    start, end = SPANS[feed]
    prices, info = daily_prices(start, (end - start).days + 1, feed, "published")
    dates = [start + timedelta(days=k) for k in range(len(prices))]
    return prices, dates, info


@lru_cache(maxsize=None)
def fitted_lags(feed: str, train: tuple[date, date]) -> tuple[int, ...]:
    prices, dates, _ = load(feed)
    out = []
    for i in range(len(TOKENS)):
        profile = lag_profile(dates, [row[i] for row in prices], *train)
        out.append(max(profile, key=profile.get))
    return tuple(out)


@lru_cache(maxsize=64)
def gaps(feed: str, lags: tuple[int, ...], mean: str, train: tuple[date, date],
         window: tuple[date, date], null_seed: int | None = None):
    """Relative gaps d_i for every day of the span; a null shuffles the window's returns."""
    prices, dates, _ = load(feed)
    if null_seed is not None:
        lo, hi = dates.index(window[0]), dates.index(window[1])
        prices = list(prices[:lo]) + shuffled(prices[lo:hi + 1], null_seed) + list(prices[hi + 1:])
    n = len(TOKENS)
    x = [[math.log(prices[t][i]) - math.log(c) for t, c in enumerate(lagged_cpi(dates, lags[i]))] for i in range(n)]
    if mean == "fixed":
        lo, hi = dates.index(train[0]), dates.index(train[1])
        mu = [[statistics.fmean(x[i][lo:hi + 1])] * len(dates) for i in range(n)]
    else:
        span = int(mean[-1]) * 365
        mu = []
        for i in range(n):
            total, out = 0., []
            for t, value in enumerate(x[i]):
                total += value
                if t >= span:
                    total -= x[i][t - span]
                out.append(total / min(t + 1, span))
            mu.append(out)
    z = [[x[i][t] - mu[i][t] for t in range(len(dates))] for i in range(n)]
    return [tuple(z[i][t] - math.fsum(w * z[j][t] for j, w in enumerate(WEIGHTS)) for i in range(n))
            for t in range(len(dates))]


def run(job):
    """Simulate one setting on one window; ``job`` = (feed, train, window, config, null seed)."""
    feed, train, window, cfg, null_seed = job
    prices, dates, _ = load(feed)
    lo, hi = dates.index(window[0]), dates.index(window[1])
    tape = prices[lo:hi + 1]
    if null_seed is not None:
        tape = shuffled(tape, null_seed)
    tilt = gate = None
    if cfg.mix:
        units = [w / p for w, p in zip(WEIGHTS, tape[0], strict=True)]

        def tilt(day):
            value = math.fsum(u * p for u, p in zip(units, tape[day], strict=True))
            return [w * value / (u * p) for w, u, p in zip(WEIGHTS, units, tape[day], strict=True)]
    if cfg.k > 0 or cfg.call_gate is not None:
        lags = fitted_lags(feed, train) if cfg.lags == "scan" else (0,) * len(TOKENS)
        d = gaps(feed, lags, cfg.mean, train, window, null_seed)
        if cfg.k > 0:
            def tilt(day):
                if day == 0:
                    return None
                return [min(1. + cfg.cap, max(1. - cfg.cap, math.exp(-cfg.k * g)))
                        if cfg.only in (None, TOKENS[i]) else 1. for i, g in enumerate(d[lo + day - 1])]
        if cfg.call_gate is not None:
            def gate(day, i):
                return d[lo + day - 1][i] > cfg.call_gate
    rows = list(simulate_strategy(tape, EQUITY, cfg.strategy(), Market(), QUIET, tilt=tilt, gate=gate,
                                  pool_tilt=cfg.pool_tilt))
    last = rows[-1]
    years = (len(rows) - 1) / 365.25
    per_year = {k[4:-5]: v / EQUITY / years for k, v in last.items() if k.startswith("cum_") and k.endswith("_buck")}
    return dict(feed=feed, train=[d.isoformat() for d in train], window=[d.isoformat() for d in window],
                config=asdict(cfg), label=cfg.label(), null_seed=null_seed,
                annualized=annualized(last["share_return"], len(rows)), total=last["share_return"],
                drawdown=min(r["drawdown"] for r in rows), tilts=last["tilts"], calls_net=per_year["premium"]
                - per_year["payout"], tilt_cost=per_year["tilt_cost"], relief=per_year["relief"],
                demurrage=per_year["demurrage"], pool_vs_hold=last["pool_vs_hold_buck"] / EQUITY / years)


def _fmt_window(w):
    return f"{w[0].year}–{w[1].year}" if isinstance(w[0], date) else f"{w[0][:4]}–{w[1][:4]}"


TRAIN_START = {"point": date(2004, 1, 1), "proxy": date(2011, 1, 1), "futures": date(2011, 1, 1)}
FIRST_TEST = {"point": date(2008, 1, 1), "proxy": date(2014, 1, 1), "futures": date(2014, 1, 1)}
STEP_YEARS = 2


def _best(results, configs, keep):
    """The highest training return among the configs ``keep`` accepts."""
    labels = {c.label(): c for c in configs if keep(c)}
    return max((r for r in results if r["label"] in labels), key=lambda r: r["annualized"])["label"]


def split_test(pool, feed, train, test, configs, nulls):
    """Fit on ``train``, test on ``test``; returns summary lines and result records."""
    usable = [c for c in configs if c.causal_on(train, test)]
    results = list(pool.map(run, [(feed, train, w, c, None) for w in (train, test) for c in usable], chunksize=4))
    fit = {r["label"]: r for r in results if r["window"][0] == train[0].isoformat()}
    out = {r["label"]: r for r in results if r["window"][0] == test[0].isoformat()}
    by_label = {c.label(): c for c in usable}
    ranked = sorted(fit, key=lambda k: fit[k]["annualized"], reverse=True)
    winner = ranked[0]
    mix = _best(fit.values(), usable, lambda c: c.mix)
    test_rank = sorted(out, key=lambda k: out[k]["annualized"], reverse=True)
    cfg = by_label[winner]
    null_runs = list(pool.map(run, [(feed, train, test, cfg, s) for s in range(1, nulls + 1)]))
    null_ret = [r["annualized"] for r in null_runs]
    attribution = []
    if cfg.k > 0:
        parts = [Config(cfg.k, cfg.cap, cfg.band, cfg.mean, cfg.lags, only=t) for t in TOKENS]
        attribution = list(pool.map(run, [(feed, train, test, c, None) for c in parts]))
    years = (test[1] - test[0]).days / 365.25
    base = out["untilted"]["annualized"]
    lines = ["", f"### Trained {_fmt_window(train)}, tested {_fmt_window(test)}", "",
             f"{len(usable)} settings{'' if len(usable) == len(configs) else ' (a mean fixed from later data is excluded)'}.", "",
             "| Setting | Training | Test | Test rank | Test drawdown | Book trades/yr | Calls net | Tilt costs |",
             "|---|---:|---:|---:|---:|---:|---:|---:|"]
    for label in dict.fromkeys([*ranked[:6], mix, "untilted"]):
        t = out[label]
        lines.append(f"| {label} | {fit[label]['annualized']:+.2%} | {t['annualized']:+.2%} "
                     f"| {test_rank.index(label) + 1}/{len(test_rank)} | {t['drawdown']:+.2%} "
                     f"| {t['tilts'] / years:.1f} | {t['calls_net']:+.3%} | {-t['tilt_cost']:+.3%} |")
    best = test_rank[0]
    lines += ["", f"- Trained winner over the untilted book in the test: {out[winner]['annualized'] - base:+.2%} a year; "
              f"over the constant-mix control chosen on training: {out[winner]['annualized'] - out[mix]['annualized']:+.2%}.",
              f"- Best in hindsight on the test window: {best}, {out[best]['annualized']:+.2%}.",
              f"- Shuffled-return nulls of the test window for the winner: mean {statistics.fmean(null_ret):+.2%}, "
              f"sd {statistics.pstdev(null_ret):.2%}; {sum(r >= out[winner]['annualized'] for r in null_ret) / len(null_ret):.2f} "
              f"of {len(null_ret)} at or above the test result."]
    if attribution:
        lines.append("- Tilting one TOKEN at a time with the winner's signal (test, over untilted): " + ", ".join(
            f"{r['config']['only']} {r['annualized'] - base:+.2%}" for r in attribution) + ".")
    return lines, results + null_runs + attribution


def walk_forward(pool, feed, configs):
    """Refit on all data before each two-year block and test on the block."""
    lines = ["", f"### Walk-forward: refit on {TRAIN_START[feed].year} to each block, test the next {STEP_YEARS} years", "",
             "| Test block | Chosen on training | Chosen | Untilted | Best tilt (training) | Constant-mix (training) |",
             "|---|---|---:|---:|---:|---:|"]
    records = []
    excess = {"chosen": [], "tilt": [], "mix": []}
    t = FIRST_TEST[feed]
    while t < SPANS[feed][1]:
        test = (t, min(date(t.year + STEP_YEARS, 1, 1) - timedelta(days=1), SPANS[feed][1]))
        train = (TRAIN_START[feed], t - timedelta(days=1))
        fit = list(pool.map(run, [(feed, train, train, c, None) for c in configs], chunksize=4))
        chosen = _best(fit, configs, lambda c: True)
        tilt = _best(fit, configs, lambda c: c.k > 0)
        mix = _best(fit, configs, lambda c: c.mix)
        by_label = {c.label(): c for c in configs}
        picks = dict.fromkeys([chosen, tilt, mix, "untilted"])
        out = {r["label"]: r for r in pool.map(run, [(feed, train, test, by_label[k], None) for k in picks])}
        records += fit + list(out.values())
        base = out["untilted"]["annualized"]
        for key, label in (("chosen", chosen), ("tilt", tilt), ("mix", mix)):
            excess[key].append(out[label]["annualized"] - base)
        lines.append(f"| {test[0].year}–{test[1].year} | {chosen} | {out[chosen]['annualized']:+.2%} | {base:+.2%} "
                     f"| {out[tilt]['annualized']:+.2%} | {out[mix]['annualized']:+.2%} |")
        t = test[1] + timedelta(days=1)

    def describe(xs):
        sd = statistics.stdev(xs) if len(xs) > 1 else 0.
        tstat = statistics.fmean(xs) / (sd / math.sqrt(len(xs))) if sd else float("nan")
        return f"mean {statistics.fmean(xs):+.2%} a year, {sum(x > 0 for x in xs)}/{len(xs)} blocks positive, t {tstat:+.1f}"

    lines += ["", f"- Chosen setting over untilted: {describe(excess['chosen'])}.",
              f"- Best tilt over untilted: {describe(excess['tilt'])}.",
              f"- Constant-mix control over untilted: {describe(excess['mix'])}.",
              f"- Best tilt over the constant-mix control: "
              f"{describe([a - b for a, b in zip(excess['tilt'], excess['mix'])])}."]
    return lines, records


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("output", type=Path)
    parser.add_argument("--feeds", nargs="+", default=["point", "proxy", "futures"], choices=sorted(SPANS))
    parser.add_argument("--nulls", type=int, default=NULLS)
    parser.add_argument("--jobs", type=int, default=24)
    args = parser.parse_args(argv)
    args.output.mkdir(parents=True)
    configs = grid()
    summary = ["# Inflation-anchored reversion: fitted on one period, tested on another", "",
               "Pools 20% and issuer book 50% of equity throughout, full relief, no exit shocks. "
               "Annualized share returns in BUCK over the fixed-quantity core.", ""]
    inputs = {"configs": [asdict(c) for c in configs], "nulls": args.nulls, "feeds": {}}
    records = []
    with ProcessPoolExecutor(args.jobs) as pool:
        for feed in args.feeds:
            prices, dates, info = load(feed)
            inputs["feeds"][feed] = dict(span=[d.isoformat() for d in SPANS[feed]], halves=[
                [d.isoformat() for d in h] for h in HALVES[feed]], components=info["components"])
            first, second = HALVES[feed]
            summary += [f"## {feed} feed", "", "### Fitted CPI lags (months) and their correlation", "",
                        "| Training window | " + " | ".join(TOKENS) + " |", "|---|" + "---:|" * len(TOKENS)]
            for train in (first, second):
                cells = []
                for i, lag in enumerate(fitted_lags(feed, train)):
                    profile = lag_profile(dates, [row[i] for row in prices], *train)
                    cells.append(f"{lag} ({profile[lag]:+.2f}, lag 0 {profile[0]:+.2f})")
                summary.append(f"| {_fmt_window(train)} | " + " | ".join(cells) + " |")
            for train, test in ((first, second), (second, first)):
                lines, recs = split_test(pool, feed, train, test, configs, args.nulls)
                summary += lines
                records += recs
            lines, recs = walk_forward(pool, feed, configs)
            summary += lines + [""]
            records += recs
    with (args.output / "results.csv").open("w", newline="") as stream:
        fields = ["feed", "train", "window", "label", "null_seed", "annualized", "total", "drawdown", "tilts",
                  "calls_net", "tilt_cost", "relief", "demurrage", "pool_vs_hold"]
        writer = csv.DictWriter(stream, fields, extrasaction="ignore")
        writer.writeheader()
        for r in records:
            writer.writerow({**r, "train": "..".join(r["train"]), "window": "..".join(r["window"])})
    (args.output / "inputs.json").write_text(json.dumps(inputs, indent=2, default=str) + "\n")
    (args.output / "summary.md").write_text("\n".join(summary) + "\n")
    print("\n".join(summary))


if __name__ == "__main__":
    main()
