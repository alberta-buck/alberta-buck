"""Where would K rest in economies that look like real ones?

    python -m alberta_buck.sim.plausible [--draws 600] [--json PATH]

Draws every uncertain setting of growth_economy.py from a range, lets each
economy settle, and keeps those whose money held, investment, home values and
firms' returns are near what we can measure. Owners insure once K covers the loan they need. K is not used to choose them. The ranges are
judgements where the comment gives no source.
"""
from __future__ import annotations

import argparse
import json
from concurrent.futures import ProcessPoolExecutor
from dataclasses import replace

import numpy as np

from alberta_buck.sim import growth_economy as ge

RANGES                          = dict(
    cash_months=(1.5, 7.5),                     # wide enough to cover every value of money below
    firm_days=(20., 60.),
    borrowers=(.35, .75),                       # homes with a loan to replace. 71% of owner households have one, and not all will switch
    firms_borrow=(.5, 1.),                      # the same for firms, which owe about 38% of what they own
    most_owed=(.7, .9),                         # largest loan over value. 0.8 fits Canadian mortgages: 26% of all home value is
                                                # owed, and about 70% of mortgages are at or below 65%
    land=(1.2, 1.9),
    mature_use=(.7, 1.),                        # below 1, some need no loan at that age
    middle_use=(.5, 1.),
    saving=(.08, .20),
    risk_premium=(.05, .12),                    # above the yield. CEOs ask 12% in all, after inflation
    pass_through=(.3, 1.),                      # firms rarely lower what they ask when money is cheap (Gormsen & Huber)
    money_elasticity=(.3, .6),                  # Benati, Lucas, Nicolini & Weber
    saving_response=(0., .1),
    launch_response=(0., .4),
    land_response=(0., 1.),
    repaying=(0., 1.),
    insurance=(.0025, .0075),                   # a year. Mortgage and residual-value insurance cost about 0.1 to 0.6%
    technology=(0., .02),
    population=(0., .015),
    launch=(0., .04),                           # projects paid for with bonds
    public=(0., 1.),
)
MEASURED                        = dict(
    issued=(.33, .54),                          # Canada: broad money 1880-1913, M1+ in 2025
    invested=(.187, .229),                      # Canada 2025, without and with governments'
    time_price=(.01, .05),                      # a safe or rated yield after inflation
    homes=(2.3, 2.9),                           # homes and land: $8,451B over $3,247B, Canada 2025
    profit=(.06, .11),                          # US firms before tax, 8.5% (Poterba 1999); 6 to 9% (Farhi & Gourio 2018)
)
KEEP                            = ("k", "bvib", "issued", "invested", "profit", "insured", "time_price", "consumption", "capital", "homes")


GUESS                           = dict(pledged=(.10, .70))      # with --guess, the share insured is drawn instead of chosen by owners


def draw(rng, guess=False):
    spans                       = {k: v for k, v in RANGES.items() if k not in ("borrowers", "firms_borrow", "most_owed")} | GUESS if guess else RANGES
    setting                     = {name: float(rng.uniform(*span)) for name, span in spans.items()}
    return {**setting, "business": (1 - setting["public"]) / 2, "repay_rate": .075}


def rest(setting):
    try:
        stats                   = ge.neutral.__wrapped__(replace(ge.CANADA, **setting)).stats
    except AssertionError:
        return None
    return {key: float(stats[key]) for key in KEEP}


def fits(stats, measured=None):
    return all(low <= stats[key] <= high for key, (low, high) in (measured or MEASURED).items())


def report(rows):
    settled                     = [(s, r) for s, r in rows if r and abs(r["bvib"] - 1) < .02]
    print(f"{len(rows)} drawn, {len(settled)} settle with BVIB within 2% of 1")
    subsets                     = [("all of them", {})] + [(f"match {key}", {key: MEASURED[key]}) for key in MEASURED] + [("match all", MEASURED)]
    for name, measured in subsets:
        k                       = np.array([r["k"] for _, r in settled if fits(r, measured or {"k": (0, 1)})])
        if len(k):
            print(f"  {name:18} {len(k):4}  K median {np.median(k):.2f}, middle half {np.quantile(k, .25):.2f} to {np.quantile(k, .75):.2f}, "
                  f"above 0.6: {(k > .6).mean():.0%}")
    kept                        = [(s, r) for s, r in settled if fits(r)]
    if len(kept) > 20:
        ks                      = np.array([r["k"] for _, r in kept])
        print("  among those that match, how K moves with each setting (rank correlation), and the median setting below and above K 0.6")
        rank                    = lambda x: np.argsort(np.argsort(x))         # noqa: E731
        by                      = {n: np.array([s[n] for s, _ in kept]) for n in kept[0][0] if n in RANGES or n in GUESS}
        for name, x in sorted(by.items(), key=lambda item: -abs(np.corrcoef(rank(item[1]), rank(ks))[0, 1])):
            low, high           = (np.median(x[side]) if side.any() else np.nan for side in (ks <= .6, ks > .6))
            print(f"    {name:13} {np.corrcoef(rank(x), rank(ks))[0, 1]:+.2f}   {low:.3g} / {high:.3g}")


def main():
    parser                      = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--draws", type=int, default=600)
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--guess", action="store_true", help="draw the share insured, instead of letting owners choose it")
    parser.add_argument("--workers", type=int)
    parser.add_argument("--json")
    args                        = parser.parse_args()
    rng                         = np.random.default_rng(args.seed)
    settings                    = [draw(rng, args.guess) for _ in range(args.draws)]
    with ProcessPoolExecutor(args.workers) as pool:
        rows                    = list(zip(settings, pool.map(rest, settings, chunksize=4), strict=True))
    report(rows)
    if args.json:
        with open(args.json, "w") as f:
            json.dump(rows, f)


if __name__ == "__main__":
    main()
