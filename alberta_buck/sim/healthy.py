"""Which stable economies are good to live in?

    python -m alberta_buck.sim.healthy [--draws 400] [--json PATH]

Starts every economy where growth_economy.py's neutral one rests, changes its
habits, and looks 30 years on. Four numbers say how it is to live there:

    work     hours a week that give people the living they have in the neutral economy,
             without new loans from outsiders to pay for it
    owes     bonds and outsiders' loans a person, in years of neutral output. BUCKs are
             left out: nobody can call them in, and someone here holds each one
    owns     homes, firms' assets and public works a person, in the same unit
    runway   months that working people could live on what they own besides a home

Runway stands for bargaining power. Someone who can wait a year for the right
job is asked differently from someone who can't wait a week. All four are
averages. The model has no rich and poor, so it cannot say who holds what.
"""
from __future__ import annotations

import argparse
import copy
import json
from concurrent.futures import ProcessPoolExecutor
from dataclasses import replace
from pathlib import Path

import numpy as np

from alberta_buck.sim import growth_economy as ge
from alberta_buck.sim.planner import HOME_USE

WEEK, YEARS                     = 36., 30       # hours worked in the neutral economy, and how long habits have had
MEASURES                        = ("work", "owes", "owns", "runway")
# Two stable economies, a generation apart in habits.
TREADMILL                       = dict(saving=.09, cash_months=2.5, basket_months=2., launch=.04, creates=0., outside=2., home_price_drift=.01)
HEALTHY                         = dict(creates=1., saving=.17, cash_months=6.4, basket_months=12., launch=.02, public=1., business=0., repaying=1.)
LIVES                           = {"treadmill": TREADMILL, "like Canada": {}, "healthy": HEALTHY}
HABITS                          = dict(
    saving=(.07, .20), cash_months=(1.5, 8.), basket_months=(1., 12.), repaying=(0., 1.), launch=(0., .04),
    creates=(0., 1.), public=(0., 1.), outside=(0., 2.), home_price_drift=(-.01, .03), joined=(.4, 1.), home_renewal=(.7, 1.1))
# What can go wrong. Each gives the settings it moves, by years since it began.
SHOCKS                          = {
    "a tenth less is made for two years": lambda year: dict(harvest=.9) if year < 2 else {},
    "... and half lose faith in the BUCK": lambda year: dict(harvest=.9, anchored=.5) if year < 2 else {},
    "outsiders stop lending": lambda year: dict(outside=0.),
    "homes lose a fifth in a year": lambda year: dict(home_price_drift=-.2) if year < 1 else {},
    "people want 30% more money for a year": lambda year: dict(cash_months=lambda months: 1.3 * months) if year < 1 else {},
}
# What the treadmill can do once outsiders stop lending. New habits take a year.
ANSWERS                         = {"carry on": {}, "take up healthy habits": HEALTHY}
CHOSEN                          = dict(
    saving="pay that workers save", cash_months="months of cash", basket_months="months in the basket", launch="bonds sold a year, of output",
    creates="share of them that build", repaying="firms that repay")
NAMES                           = dict(
    saving="Pay that workers save", cash_months="Months of cash", basket_months="Months in the basket", repaying="Firms that repay",
    launch="Bonds sold, of output", creates="Share of bonds that build", public="Public works among them", outside="Outsiders' eagerness to lend",
    home_price_drift="Home prices against the basket", joined="Owners who use BUCKs", home_renewal="Homes' renewal over wear")


def living(r):
    """What people enjoy in a run's last year and could go on enjoying."""
    return ge.end(r, "consumption") + HOME_USE * ge.end(r, "housing") - ge.end(r, "lent_in")


def measure(changes, years=YEARS):
    """The four numbers, with K and BVIB, for an economy with these habits."""
    base                        = ge.run(years)
    want, output                = living(base), ge.end(base, "per_person")
    hours, r                    = 1., ge.run(years, **changes)
    for _ in range(3):
        hours                  *= (want / living(r)) ** 1.25
        r                       = ge.run(years, **changes, hours=hours)
    return dict(work=WEEK * hours, owes=(ge.end(r, "bonds") + max(0., -ge.end(r, "abroad"))) * ge.end(r, "per_person") / output,
                owns=ge.end(r, "wealth") / output, runway=ge.end(r, "runway"), k=ge.end(r), time_price=ge.end(r, "time_price"),
                low=float(r["bvib"].min()), high=float(r["bvib"].max()), miss=living(r) / want - 1)


def draw(rng):
    habits                      = {name: float(rng.uniform(*span)) for name, span in HABITS.items()}
    return {**habits, "business": (1 - habits["public"]) / 2}


def _try(habits):
    try:
        return measure(habits)
    except AssertionError:
        return None


def after(changes, shock, years=12, settle=YEARS):
    """Monthly statistics from the day a shock starts, against the same economy without it.
    `shock(year)` gives the settings it moves."""
    world                       = copy.deepcopy(ge.neutral())
    for month in range(12 * settle):
        done                    = min(1., (month + 1) / 12)
        world.e                 = replace(ge.NEUTRAL, **{f: (1 - done) * getattr(ge.NEUTRAL, f) + done * v for f, v in changes.items()})
        world.step()
    runs                        = []
    for moves in (lambda year: {}, shock):
        w                       = copy.deepcopy(world)
        rows                    = []
        for month in range(12 * years):
            w.e                 = replace(world.e, **{k: v(getattr(world.e, k)) if callable(v) else v for k, v in moves(month / 12).items()})
            rows.append(w.step())
        runs.append({key: np.array([r[key] for r in rows]) for key in rows[0]})
    return runs


def answer(habits):
    """The treadmill after outsiders stop lending, if it takes up `habits`. None lets the lending go on."""
    def moves(year):
        eased                   = {k: (lambda old, v=v: old + (v - old) * min(1., year)) for k, v in (habits or {}).items()}
        return {**eased, **({} if habits is None else {"outside": 0.})}
    return after(TREADMILL, moves, years=30)[1]


def drawn():
    """The economies kept from the last full search, and how many of the four each does well on."""
    rows                        = json.loads(Path(__file__).with_suffix(".json").read_text())
    return rows, sort(rows)


def sort(rows):
    """On how many of the four each economy does better than the middle one. 4 is healthy and 0 is degenerate."""
    base                        = {m: np.median([r[m] for _, r in rows]) for m in MEASURES}
    better                      = lambda r: [r["work"] < base["work"], r["owes"] < base["owes"], r["owns"] > base["owns"], r["runway"] > base["runway"]]     # noqa: E731
    return np.array([sum(better(r)) for _, r in rows])


def main():
    parser                      = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--draws", type=int, default=400)
    parser.add_argument("--workers", type=int)
    parser.add_argument("--json", default=str(Path(__file__).with_suffix(".json")))
    args                        = parser.parse_args()
    for name, changes in LIVES.items():
        print(f"{name:12}" + "  ".join(f"{k} {v:.3g}" for k, v in measure(changes).items()))
    rng                         = np.random.default_rng(1)
    habits                      = [draw(rng) for _ in range(args.draws)]
    with ProcessPoolExecutor(args.workers) as pool:
        rows                    = [(h, r) for h, r in zip(habits, pool.map(_try, habits, chunksize=4), strict=True) if r]
    steady                      = [(h, r) for h, r in rows if r["low"] > .9 and r["high"] < 1.1]
    score                       = sort(steady)
    k                           = np.array([r["k"] for _, r in steady])
    print(f"{args.draws} drawn, {len(rows)} ran, {len(steady)} kept BVIB within 10% of 1. Better than the middle one on 0 to 4 counts: {np.bincount(score, minlength=5)}")
    for side, name in ((0, "degenerate"), (4, "healthy")):
        if (score == side).any():
            print(f"  {name}: K median {np.median(k[score == side]):.2f}, from {k[score == side].min():.2f} to {k[score == side].max():.2f}")
    print("  median habits: degenerate, all, healthy, and rank correlation with each measure and with K")
    rank                        = lambda x: np.argsort(np.argsort(x))         # noqa: E731
    for name in HABITS:
        x                       = np.array([h[name] for h, _ in steady])
        corr                    = "  ".join(f"{m} {np.corrcoef(rank(x), rank(np.array([r[m] for _, r in steady])))[0, 1]:+.2f}" for m in (*MEASURES, "k"))
        mid                     = [np.median(x[pick]) if pick.any() else np.nan for pick in (score == 0, score >= 0, score == 4)]
        print(f"    {name:17}" + " ".join(f"{m:7.3f}" for m in mid) + "   " + corr)
    with open(args.json, "w") as f:
        json.dump([[{k: round(v, 4) for k, v in part.items()} for part in row] for row in steady], f, separators=(",", ":"))


if __name__ == "__main__":
    main()
