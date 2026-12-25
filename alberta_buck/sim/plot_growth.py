"""Figures for alberta-buck-levers.org. Each function draws one file and returns its path."""
from __future__ import annotations

import json
from concurrent.futures import ProcessPoolExecutor
from dataclasses import replace
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np

from alberta_buck.sim import consols as uk
from alberta_buck.sim import growth_economy as ge
from alberta_buck.sim import healthy as hl
from alberta_buck.sim import insurer_shares, plausible

INK, MUTED, GRID                = "#191919", "#666666", "#dddddd"
RAMP                            = ("#84b9f3", "#519ced", "#2370cd", "#1757ac", "#0e3d7e")     # light to dark is low to high dose
SERIES                          = ("#257de0", "#f47230", "#00b894")
STYLE                           = {
    "font.family": "sans-serif", "font.size": 9, "text.color": INK, "axes.labelcolor": MUTED,
    "axes.edgecolor": GRID, "axes.titlesize": 9.5, "axes.titlelocation": "left", "axes.spines.top": False,
    "axes.spines.right": False, "axes.grid": True, "grid.color": GRID, "grid.linewidth": .6, "axes.axisbelow": True,
    "xtick.color": MUTED, "ytick.color": MUTED, "xtick.major.size": 0, "ytick.major.size": 0, "lines.linewidth": 1.8,
    "legend.frameon": False, "savefig.dpi": 200, "savefig.bbox": "tight", "savefig.facecolor": "white"}


def _save(fig, path):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(path, metadata={"Software": None})
    plt.close(fig)
    return str(path)


def _dots(ax, x, y, colors):
    ax.plot(x, y, color=MUTED, linewidth=1, zorder=2)
    ax.scatter(x, y, c=colors, s=46, edgecolors="white", linewidths=1.5, zorder=3)


def dose(field, path, years=30, price="bvib"):
    """How K and a price move for each dose of one lever, and where K and output end."""
    lever                       = ge.LEVERS[field]
    runs                        = ge.dose(field, years=years)
    neutral                     = getattr(ge.NEUTRAL, field)
    with plt.rc_context(STYLE):
        fig, axes               = plt.subplots(2, 2, figsize=(7.2, 4.9), layout="constrained")
        (k, bvib), (last, out)  = axes
        for color, (d, r) in zip(RAMP, runs.items(), strict=False):
            name                = lever.label(d) + (" (neutral)" if d == neutral else "")
            k.plot(r["year"], r["k"], color=color, label=name)
            bvib.plot(r["year"], r[price], color=color)
        k.set(title="K", ylim=(0, 1), xlabel="years")
        if price == "bvib":
            bvib.set(title="BVIB: what the basket costs in BUCKs", xlabel="years")
            low, high           = bvib.get_ylim()
            bvib.set_ylim(min(low, .97), max(high, 1.03))
        else:
            bvib.set(title="The yield, after inflation", xlabel="years")
            bvib.yaxis.set_major_formatter(matplotlib.ticker.PercentFormatter(1, 0))
        x, colors               = list(runs), RAMP[:len(runs)]
        _dots(last, x, [ge.end(r) for r in runs.values()], colors)
        last.set(title=f"K after {years} years, by dose", ylim=(0, 1), xticks=x, xticklabels=[lever.label(d) for d in x])
        ends                    = [ge.end(r, "growth") for r in runs.values()]
        _dots(out, x, ends, colors)
        out.set(title="Output a person, start = 1", xticks=x, xticklabels=[lever.label(d) for d in x],
                ylim=(min(1, .95 * min(ends)), max(2., 1.08 * max(ends))))
        for ax in (last, out):
            ax.grid(axis="x", visible=False)
            ax.tick_params(axis="x", labelsize=8)
        fig.legend(*k.get_legend_handles_labels(), title=lever.name, loc="outside upper center", ncols=len(runs))
        return _save(fig, path)


def summary(path, years=30):
    """Every lever's reach: K at its lowest dose, its highest, and neutral."""
    ends                        = {f: (lever.doses[0], lever.doses[-1]) for f, lever in ge.LEVERS.items()}
    ge.neutral()
    with ProcessPoolExecutor() as pool:
        jobs                    = {(f, d): pool.submit(ge.run, years, **{f: d}) for f, pair in ends.items() for d in pair}
        k                       = {key: ge.end(job.result()) for key, job in jobs.items()}
    base                        = ge.end(ge.run(years))
    order                       = sorted(ends, key=lambda f: abs(k[f, ends[f][0]] - k[f, ends[f][1]]))
    with plt.rc_context(STYLE | {"axes.grid": False}):
        fig, ax                 = plt.subplots(figsize=(7.2, 4.2), layout="constrained")
        ax.grid(axis="x")
        ax.axvline(base, color=MUTED, linewidth=1)
        for y, f in enumerate(order):
            pair                = [k[f, d] for d in ends[f]]
            ax.plot(pair, [y, y], color=GRID, linewidth=5, solid_capstyle="round", zorder=2)
            for i, (d, x) in enumerate(zip(ends[f], pair, strict=True)):
                ax.scatter(x, y, color=(RAMP[0], RAMP[4])[i], s=60, edgecolors="white", linewidths=1.5, zorder=3,
                           label=("lowest dose", "highest dose")[i] if y == 0 else None)
                right           = x > pair[1 - i] or (x == pair[1 - i] and i)
                ax.annotate(ge.LEVERS[f].label(d), (x, y), xytext=(8 if right else -8, 0), textcoords="offset points",
                            ha="left" if right else "right", va="center", fontsize=8, color=MUTED)
        ax.set(xlim=(0, 1.05), yticks=range(len(order)), yticklabels=[ge.LEVERS[f].name for f in order],
               xlabel=f"K after {years} years")
        ax.spines["left"].set_visible(False)
        ax.tick_params(axis="y", labelcolor=INK)
        ax.annotate("neutral", (base, 1), xycoords=("data", "axes fraction"), xytext=(0, 3), textcoords="offset points",
                    ha="center", fontsize=8, color=MUTED)
        fig.legend(loc="outside lower center", ncols=2)
        return _save(fig, path)


def _bars(path, panels, height=2.3):
    """Small bar panels that share their names. The first row is what the others are compared with."""
    with plt.rc_context(STYLE | {"axes.grid": False}):
        fig, axes               = plt.subplots(1, len(panels), figsize=(7.2, height), layout="constrained", sharey=True)
        for ax, (title, values, form) in zip(axes, panels, strict=True):
            names               = list(values)[::-1]
            ax.barh(names, [values[n] for n in names], color=[MUTED if n == names[-1] else SERIES[0] for n in names], height=.55)
            top                 = max(values.values())
            for y, n in enumerate(names):
                ax.annotate(form.format(values[n]), (max(0, values[n]), y), xytext=(4, 0), textcoords="offset points", va="center", fontsize=8)
            ax.set(title=title, xlim=(0, 1.35 * top), xticks=[])
            ax.spines[["left", "bottom"]].set_visible(False)
            ax.tick_params(axis="y", labelcolor=INK)
        return _save(fig, path)


def _ends(cases, years):
    ge.neutral()
    with ProcessPoolExecutor() as pool:
        jobs                    = {name: pool.submit(ge.run, years, **c) for name, c in cases.items()}
        return {name: job.result() for name, job in jobs.items()}


def bonds(path, years=30):
    """What bonds worth 4% of output a year do, by what they pay for."""
    runs                        = _ends({"no bonds": {}} | ge.BONDS, years)
    base                        = runs["no bonds"]
    against                     = lambda r, key: ge.end(r, key) / ge.end(base, key)     # noqa: E731
    return _bars(path, (("K", {n: ge.end(r) for n, r in runs.items()}, "{:.2f}"),
                        ("The yield", {n: ge.end(r, "time_price") for n, r in runs.items()}, "{:.1%}"),
                        ("Output", {n: against(r, "per_person") for n, r in runs.items()}, "{:.2f}"),
                        ("Homes", {n: against(r, "housing") for n, r in runs.items()}, "{:.2f}")))


def mixes(path, years=30):
    """Whole economies."""
    runs                        = _ends({"like Canada": {}} | ge.MIXES, years)
    base                        = runs["like Canada"]
    against                     = lambda r, key: ge.end(r, key) / ge.end(base, key)     # noqa: E731
    return _bars(path, (("K", {n: ge.end(r) for n, r in runs.items()}, "{:.2f}"),
                        ("Output a person", {n: against(r, "per_person") for n, r in runs.items()}, "{:.2f}"),
                        ("Consumption", {n: against(r, "consumption") for n, r in runs.items()}, "{:.2f}"),
                        ("Owed to outsiders", {n: max(0., -ge.end(r, "abroad")) for n, r in runs.items()}, "{:.2f}")))


def lives(path):
    """Three stable economies, by what they are like to live in."""
    r                           = {name: hl.measure(hl.LIVES[name]) for name in ("like Canada", "treadmill", "healthy")}
    pick                        = lambda key: {name: row[key] for name, row in r.items()}       # noqa: E731
    return _bars(path, (("Hours a week", pick("work"), "{:.0f}"), ("Owes, years", pick("owes"), "{:.1f}"), ("Owns, years", pick("owns"), "{:.1f}"),
                        ("Runway, months", pick("runway"), "{:.0f}"), ("K", pick("k"), "{:.2f}")), height=1.6)


def living(path):
    """Where random economies end up, and that K does not tell them apart."""
    rows, score                 = hl.drawn()
    get                         = lambda key: np.array([r[key] for _, r in rows])       # noqa: E731
    groups                      = (("in between", (score > 0) & (score < 4), "#c9ced6"), ("degenerate", score == 0, SERIES[1]), ("healthy", score == 4, SERIES[0]))
    with plt.rc_context(STYLE):
        fig, (ax, k)            = plt.subplots(1, 2, figsize=(7.2, 3.2), layout="constrained", width_ratios=(3, 2))
        for name, who, color in groups:
            ax.scatter(get("work")[who], get("runway")[who], color=color, s=20, edgecolors="white", linewidths=.6, label=f"{name}, {who.sum()}")
        ax.set(title="How each economy lives", xlabel="hours a week for the same living", ylabel="months of runway")
        ax.legend(fontsize=8)
        rng                     = np.random.default_rng(0)
        for y, (name, who, color) in enumerate(groups):
            k.scatter(get("k")[who], y + .3 * (rng.random(who.sum()) - .5), color=color, s=14, edgecolors="white", linewidths=.5)
        k.set(title="K does not tell them apart", xlabel="K", yticks=range(3), yticklabels=[name for name, *_ in groups], xlim=(.2, .95))
        k.grid(axis="y", visible=False)
        return _save(fig, path)


def answers(path):
    """What the treadmill's choices lead to when outsiders stop lending."""
    runs                        = {"if the lending went on": hl.answer(None)} | {name: hl.answer(habits) for name, habits in hl.ANSWERS.items()}
    first                       = runs["if the lending went on"]["consumption"][0]
    with plt.rc_context(STYLE):
        fig, axes               = plt.subplots(1, 3, figsize=(7.2, 2.9), layout="constrained")
        for (name, r), color in zip(runs.items(), (MUTED, SERIES[1], SERIES[0]), strict=True):
            t                   = (np.arange(len(r["k"])) + 1) / 12
            for ax, y in zip(axes, (r["consumption"] / first, -r["abroad"], r["runway"]), strict=True):
                year            = np.convolve(np.pad(y, (11, 0), mode="edge"), np.ones(12) / 12, mode="valid")      # a year's average
                ax.plot(t, year, color=color, linestyle="--" if color == MUTED else "-", label=name)
        for ax, title in zip(axes, ("Consumption, start = 1", "Owed abroad, years of output", "Months of runway"), strict=True):
            ax.set(title=title, xlabel="years")
        axes[0].set_ylim(.8, 1.6)
        axes[1].set_ylim(0, 2)
        axes[2].set_ylim(0, 50)
        fig.legend(*axes[0].get_legend_handles_labels(), loc="outside upper center", ncols=3)
        return _save(fig, path)


PACES                           = {
    "all owners in five years": lambda month: min(1., .05 + .95 * month / 60),
    "owners five years ahead": lambda month: ge.spreading(month + 60),
    "in step": ge.spreading,
    "owners at half the pace": lambda month: .5 * ge.spreading(month),
}


def spread(path):
    """K while BUCKs spread through the economy, by how fast owners join beside it."""
    runs                        = {name: ge.spread(owners) for name, owners in PACES.items()}
    nobody                      = ge.spread(PACES["owners at half the pace"], start=replace(ge.NEUTRAL, expecting=0.))
    with plt.rc_context(STYLE):
        fig, (k, bvib)          = plt.subplots(1, 2, figsize=(7.2, 3.1), layout="constrained")
        for color, (name, r) in zip((RAMP[0], RAMP[2], RAMP[4], SERIES[1]), runs.items(), strict=True):
            t                   = (np.arange(len(r["k"])) + 1) / 12
            k.plot(t, r["k"], color=color, label=name)
            bvib.plot(t, r["bvib"], color=color)
        bvib.plot(t, nobody["bvib"], color=SERIES[1], linestyle="--", label="half the pace, and nobody waits")
        k.set(title="K", ylim=(0, 1), xlabel="years")
        bvib.set(title="BVIB: what the basket costs in BUCKs", ylim=(.5, 1.1), xlabel="years")
        handles, labels         = (a + b for a, b in zip(k.get_legend_handles_labels(), bvib.get_legend_handles_labels(), strict=True))
        fig.legend(handles, labels, loc="outside upper center", ncols=2)
        return _save(fig, path)


def sway(path, periods=(.5, 1, 2, 4, 8, 16)):
    """How far the price moves when the BUCKs people want swing by 5%, by how long a swing lasts."""
    sides                       = {"nobody thinks ahead": 0., "everyone expects one basket": ge.NEUTRAL.expecting}
    with ProcessPoolExecutor() as pool:
        jobs                    = {name: [pool.submit(ge.sway, p, x) for p in periods] for name, x in sides.items()}
        moved                   = {name: [job.result() for job in row] for name, row in jobs.items()}
    with plt.rc_context(STYLE):
        fig, ax                 = plt.subplots(figsize=(7.2, 2.7), layout="constrained")
        for color, (name, y) in zip(SERIES, moved.items(), strict=False):
            ax.plot(periods, y, color=color, marker="o", markersize=6, markeredgecolor="white", label=name)
        ax.set(xscale="log", xticks=periods, xticklabels=[f"{p:g}" for p in periods], ylim=(0, None), xlabel="years a swing lasts",
               title="How far BVIB moves when the BUCKs people want swing by 5%")
        ax.xaxis.set_minor_locator(matplotlib.ticker.NullLocator())
        ax.yaxis.set_major_formatter(matplotlib.ticker.PercentFormatter(1, 0))
        ax.legend()
        return _save(fig, path)


def drawn():
    """K in the random economies kept from plausible.py, and which of them are near what is measured."""
    rows                        = json.loads(Path(plausible.__file__).with_suffix(".json").read_text())
    rows                        = [r for r in rows if abs(r["bvib"] - 1) < .02]
    return np.array([r["k"] for r in rows]), np.array([plausible.fits(r) for r in rows])


def scan(path):
    """Where K rests in random economies, and in those near what is measured."""
    k, near                     = drawn()
    with plt.rc_context(STYLE):
        fig, ax                 = plt.subplots(figsize=(7.2, 2.7), layout="constrained")
        bins                    = np.arange(.1, .91, .05)
        ax.hist(k, bins, color="#c9ced6", edgecolor="white", linewidth=1.5, label=f"all {len(k)}")
        ax.hist(k[near], bins, color=SERIES[0], edgecolor="white", linewidth=1.5, label=f"the {near.sum()} near what is measured")
        ax.set(xlabel="K at rest", title="Random economies, by where K rests")
        ax.grid(axis="x", visible=False)
        ax.legend()
        return _save(fig, path)


def insurer(path, bonds=(.02, .03, .04)):
    """What a premium pool earns at each K, for three bond yields after inflation."""
    k                           = np.linspace(.1, .8, 141)
    with plt.rc_context(STYLE):
        fig, ax                 = plt.subplots(figsize=(7.2, 3.1), layout="constrained")
        for color, bond in zip(SERIES, bonds, strict=True):
            y                   = insurer_shares.pool_yield(k, bond)
            ax.plot(k, y, color=color, label=f"bonds pay {bond:.0%}")
            ax.annotate(f"{bond:.0%}", (k[-1], y[-1]), xytext=(5, 0), textcoords="offset points", va="center", fontsize=8)
        ax.axhline(insurer_shares.POOL_NEED, color=INK, linewidth=1)
        ax.annotate("what the policies need", (.11, insurer_shares.POOL_NEED), xytext=(0, 4), textcoords="offset points",
                    fontsize=8, color=MUTED)
        ax.set(xlabel="K", title="Yearly return on the premium pool, in BUCKs", ylim=(0, None), xlim=(.1, .8))
        ax.yaxis.set_major_formatter(matplotlib.ticker.PercentFormatter(1, 0))
        ax.legend(loc="upper left", bbox_to_anchor=(0, .92))
        return _save(fig, path)


def pension(path, pension=3000, rates=(.02, .035, .05), years=30):
    """What a fixed monthly pension still buys."""
    t                           = np.linspace(0, years, 121)
    with plt.rc_context(STYLE):
        fig, ax                 = plt.subplots(figsize=(7.2, 2.8), layout="constrained")
        ax.plot(t, np.full_like(t, pension), color=INK, label="paid in BUCKs")
        for color, rate in zip(SERIES, rates, strict=True):
            y                   = insurer_shares.purchasing_power(pension, rate, t)
            ax.plot(t, y, color=color, label=f"prices rise {rate:.1%} a year".replace(".0%", "%"))
            ax.annotate(f"${y[-1]:,.0f}", (years, y[-1]), xytext=(5, 0), textcoords="offset points", va="center", fontsize=8)
        ax.set(xlabel="years retired", title="What $3,000 a month still buys, in today's dollars", ylim=(0, 3300), xlim=(0, years))
        ax.yaxis.set_major_formatter(matplotlib.ticker.StrMethodFormatter("${x:,.0f}"))
        ax.legend(loc="lower left", ncols=2)
        return _save(fig, path)


def consols(path, start=1821, end=1975, off_gold=1914):
    """What the income from one British consol bought, year by year."""
    years                       = np.arange(start, end + 1)
    y                           = np.array([uk.income(t, start) for t in years])
    with plt.rc_context(STYLE):
        fig, ax                 = plt.subplots(figsize=(7.2, 2.9), layout="constrained")
        ax.plot(years, y, color=SERIES[0])
        ax.axvline(off_gold, color=MUTED, linewidth=1)
        ax.annotate("on gold", (off_gold, 1), xycoords=("data", "axes fraction"), xytext=(-6, -10), textcoords="offset points",
                    ha="right", fontsize=8, color=MUTED)
        ax.annotate("off gold", (off_gold, 1), xycoords=("data", "axes fraction"), xytext=(6, -10), textcoords="offset points",
                    fontsize=8, color=MUTED)
        ax.annotate(f"{y[-1]:.2f}", (end, y[-1]), xytext=(5, 0), textcoords="offset points", va="center", fontsize=8)
        ax.set(title=f"What the income from a consol buys, {start} = 1", ylim=(0, 1.45), xlim=(start, end))
        return _save(fig, path)


SANDBOX                         = Path(__file__).with_name("sandbox-k.json")       # weekly K and BVIB from the runs named below
SWEEPS                          = {
    "K, by owners' loans": ("k", {"$10M": "ar/wait-loans-10m", "$20M": "ar/wait-loans-20m", "$40M": "ar/wait", "$80M": "ar/wait-loans-80m"}),
    "K, by payments in BUCKs": ("k", {"20%": "ar/wait", "40%": "ar/wait-40", "60%": "ar/wait-60"}),
    "BVIB, at 60%": ("bvib", {"nobody waits": "ap/slim-60", "people wait": "ar/wait-60", "and owners sell": "as/both-60"}),
}


YEAR_FOUR                       = {
    "$10M of owners' loans": "ar/wait-loans-10m", "$20M": "ar/wait-loans-20m", "$40M": "ar/wait", "$80M": "ar/wait-loans-80m",
    "$40M, 40% of payments": "ar/wait-40", "$40M, 60% of payments": "ar/wait-60", "... and owners sell dear BUCKs": "as/both-60"}


def keep_sandbox(folder):
    """Keep a little of each long sandbox run. They come from core/js/bin/savings-circulation.mjs and take hours."""
    kept                        = {}
    for name in sorted({n for _, row in SWEEPS.values() for n in row.values()}):
        rows                    = [json.loads(line) for line in Path(folder, name + ".jsonl").read_text().splitlines() if line.endswith("}")]
        kept[name]              = dict(k=[round(float(r["k"]), 3) for r in rows[::7]], bvib=[round(float(r["bvib"]), 4) for r in rows[::7]])
    SANDBOX.write_text(json.dumps(kept, separators=(",", ":")))


def sandbox():
    return json.loads(SANDBOX.read_text())


def contracts(path):
    """The savings sandbox, which runs the contracts themselves."""
    kept                        = sandbox()
    with plt.rc_context(STYLE):
        fig, axes               = plt.subplots(1, 3, figsize=(7.2, 3.), layout="constrained")
        for ax, (title, (key, row)) in zip(axes, SWEEPS.items(), strict=True):
            hues                = (SERIES[1], RAMP[2], RAMP[4]) if key == "bvib" else (RAMP[0], RAMP[2], RAMP[4], SERIES[1])
            for color, (label, name) in zip(hues, row.items(), strict=False):
                y               = kept[name][key]
                ax.plot(np.arange(len(y)) * 7 / 365, y, color=color, label=label)
            ax.set(title=title, ylim=(0, 1 if key == "k" else 1.1), xlim=(0, 4), xlabel="years")
            ax.legend(loc="lower left" if key == "k" else "center right", ncols=2 if key == "k" else 1, fontsize=8, handlelength=1.2)
        return _save(fig, path)
