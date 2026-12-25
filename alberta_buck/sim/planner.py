"""What should an economy do next, given where it is?

    python -m alberta_buck.sim.planner [--quick]

Searches growth_economy.py for the plan that gives people the most, starting
from several economies. A plan sets a few things for the next ten years and for
the years after: how much to build with BUCK bonds, what to build, how strongly
to launch when the BUCK is cheap, how much workers save, and the hours worked.

"The most" is consumption, the use of a home and free time, over 60 years and beyond, less a cost
for unsteady prices and, if asked, for what people owe. Free time is weighted so
that neutral would keep today's hours. Those weights are judgements. So is the
model. Read a plan as a direction, not a prescription.
"""
from __future__ import annotations

import argparse
import copy
import functools
from concurrent.futures import ProcessPoolExecutor
from dataclasses import replace

import numpy as np

from alberta_buck.sim import growth_economy as ge

YEARS, NOW                      = 60, 10        # a plan's whole life, and its first part
PATIENCE                        = .03           # a year later is worth this much less
SIGMA                           = 1.25          # above 1, people take some of their gains as free time
AT_WORK                         = .32           # share of waking hours: 36 of 112 a week
HOME_USE                        = .06           # what a year in a home is worth, as a share of what it cost to build
UNSTEADY                        = 5.            # cost of the square of BVIB's distance from 1
# Owners borrow what they need. Money, home values and loans are near Canada's.
BASE                            = replace(ge.NEUTRAL, owner_return=.28, cash_months=5., land=1.6, borrowers=.71, firms_borrow=.95,
                                          middle_use=1., mature_use=1., repay_rate=.075)
# Two values each, now and later, then the settings that hold throughout.
KNOBS                           = (("launch", 0., .10), ("hours", .8, 1.15), ("saving", .05, .35))
STEADY                          = (("public", 0., 1.), ("business", 0., 1.), ("launch_timing", 0., 3.), ("repaying", 0., 1.))
STARTS                          = {
    "like Canada": {},
    "borrows to consume": dict(launch=.04, creates=0.),
    "retiring": dict(ge.MIXES["retiring"]),
    "a quarter of payments in BUCKs": dict(reach=.25),
}


def follow(start, schedule, years):
    """Monthly statistics while `schedule(month)` names the settings in force."""
    w                           = copy.deepcopy(ge.neutral(start))
    rows                        = []
    for month in range(12 * years):
        w.e                     = schedule(month)
        rows.append(w.step())
    return {key: np.array([r[key] for r in rows]) for key in rows[0]}


def schedule(start, plan):
    """Settings by month. Changes ease in over a year. Bonds that built something replace those that did not."""
    n                           = len(KNOBS)
    fixed                       = dict(zip((name for name, *_ in STEADY), plan[2 * n:], strict=True))
    total                       = max(1., fixed["public"] + fixed["business"])
    fixed                       = {**fixed, "public": fixed["public"] / total, "business": fixed["business"] / total, "creates": 1.}

    def at(month):
        years                   = month / 12
        into, later             = min(1., years), min(1., max(0., years - NOW))
        moved                   = {}
        for i, (name, *_) in enumerate(KNOBS):
            now, then           = plan[2 * i], plan[2 * i + 1]
            moved[name]         = (1 - into) * getattr(start, name) + into * ((1 - later) * now + later * then)
        return replace(start, **moved, **fixed)
    return at


@functools.cache
def free_time():
    """The weight on free time at which neutral would keep today's hours."""
    def gain(hours):
        return _living(follow(BASE, lambda m: replace(BASE, hours=hours), YEARS))
    slope                       = (gain(1.01) - gain(.99)) / .02
    rest                        = (_rested(1.01) - _rested(.99)) / .02 * _weights().sum()
    return -slope / rest


def _weights():
    yearly                      = (1 + PATIENCE) ** -np.arange(YEARS, dtype=float)
    yearly[-1]                 += yearly[-1] / PATIENCE                 # the last year goes on for good
    return yearly / yearly.sum()


def _rested(hours):
    return np.log(1 - AT_WORK * hours)


def _enjoyed(r):
    return r["consumption"] + HOME_USE * r["housing"]


def _living(r):
    c                           = _enjoyed(r).reshape(YEARS, 12).mean(1) / float(_enjoyed(ge.neutral(BASE).stats))
    return float(_weights() @ (np.maximum(c, .05) ** (1 - SIGMA) / (1 - SIGMA)))


def score(start, plan, owing=0.):
    """Returns the plan's score and its monthly statistics. `owing` costs what people owe, in years of consumption."""
    at                          = schedule(start, plan) if plan is not None else lambda month: start
    r                           = follow(start, at, YEARS)
    hours                       = np.array([at(12 * y + 6).hours for y in range(YEARS)])
    yearly                      = lambda x: x.reshape(YEARS, 12).mean(1)        # noqa: E731
    cost                        = UNSTEADY * yearly((r["bvib"] - 1) ** 2) + owing * yearly(r["owed"] / r["consumption"])
    return _living(r) + float(_weights() @ (free_time() * _rested(hours) - cost)), r


def _try(job):
    start, plan, owing          = job
    try:
        return score(start, plan, owing)[0]
    except AssertionError:
        return -np.inf


def bounds():
    return np.array([b for name, *b in KNOBS for _ in range(2)] + [b for name, *b in STEADY])


def search(pool, start, owing=0., rounds=24, tries=48, seed=1):
    """Differential evolution: keep a crowd of plans, and replace any that a mixture of others beats."""
    rng, (low, high)            = np.random.default_rng(seed), bounds().T
    plans                       = low + (high - low) * rng.random((tries, len(low)))
    same                        = [getattr(start, name) for name, *_ in KNOBS for _ in range(2)] + [getattr(start, name) for name, *_ in STEADY]
    plans[0]                    = np.clip(same, low, high)
    scores                      = np.array(list(pool.map(_try, [(start, p, owing) for p in plans])))
    for _ in range(rounds):
        a, b                    = (plans[rng.permutation(tries)] for _ in range(2))
        mixed                   = plans + .7 * (plans[scores.argmax()] - plans) * rng.random((tries, 1)) + .6 * (a - b)
        trial                   = np.clip(np.where(rng.random(plans.shape) < .8, mixed, plans), low, high)
        new                     = np.array(list(pool.map(_try, [(start, p, owing) for p in trial])))
        better                  = new > scores
        plans[better], scores[better] = trial[better], new[better]
    return plans[scores.argmax()], float(scores.max())


def main():
    parser                      = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--quick", action="store_true")
    parser.add_argument("--owing", type=float, nargs="+", default=[0.])
    parser.add_argument("--workers", type=int)
    args                        = parser.parse_args()
    free_time()
    starts                      = {name: replace(BASE, **c) for name, c in STARTS.items()}
    for s in starts.values():
        ge.neutral(s)
    names                       = [f"{n} {w}" for n, *_ in KNOBS for w in ("now", "later")] + [n for n, *_ in STEADY]
    print(f"weight on free time {free_time():.2f}", flush=True)
    with ProcessPoolExecutor(args.workers) as pool:
        for owing in args.owing:
            for name, start in starts.items():
                plan, best      = search(pool, start, owing, *((4, 16) if args.quick else ()))
                (was, idle), (_, r) = score(start, None, owing), score(start, plan, owing)
                print(f"\n{name}, cost of owing {owing:g}: score {was:.4f} -> {best:.4f}")
                print("  " + ", ".join(f"{n} {v:.3g}" for n, v in zip(names, plan, strict=True)))
                for key in ("k", "per_person", "consumption", "housing", "wealth", "owed"):
                    print(f"  {key:12}" + "  ".join(
                        f"yr{y}: {idle[key][12 * y - 12:12 * y].mean():.2f} -> {r[key][12 * y - 12:12 * y].mean():.2f}" for y in (1, 5, 10, 30, 60)))
                print(f"  BVIB {r['bvib'].min():.3f} to {r['bvib'].max():.3f}, was {idle['bvib'].min():.3f} to {idle['bvib'].max():.3f}", flush=True)


if __name__ == "__main__":
    main()
