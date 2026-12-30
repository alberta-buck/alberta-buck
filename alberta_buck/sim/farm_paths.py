"""Five years of prices for the farm page (core/js/sandbox/src/farm), one value a month.

K, the BUCK's USD price and what a basket costs come from five-year runs of the BUCK's contracts, on the price
histories in savings_prices.py. Farm prices are the Bank of Canada's agriculture index, and the Canadian
dollar is its monthly rate. The runs take hours, so what the page needs of them is kept in paths.json:

    PYTHONPATH=. python3 -m alberta_buck.sim.farm_paths --runs build/sim/circ-012/five
"""
from __future__ import annotations

import argparse
import json
from datetime import date
from pathlib import Path

from alberta_buck.sim.quotes import ingest
from alberta_buck.sim.savings_prices import WINDOWS

ROOT                            = Path(__file__).resolve().parents[2]
OUT                             = ROOT / "core/js/sandbox/src/farm/paths.json"
STARTS                          = {"history": date(2020, 9, 1), **WINDOWS}
MONTHS                          = 60


def month_after(start, months):
    return date(start.year + (start.month - 1 + months) // 12, (start.month - 1 + months) % 12 + 1, 1)


def path(name, rows):
    """One run by month: the average of the week that ends on the first of each month.

    The opening is the average of the first week. On its first day the BUCK trades 3% above its basket.
    """
    start                       = STARTS[name]
    dates                       = [month_after(start, m) for m in range(MONTHS + 1)]
    days                        = [(d - start).days for d in dates]
    if len(rows) < days[-1] - 1:       # a run is 1,826 days, and five years with two leap days are 1,827
        raise ValueError(f"{name}: {len(rows)} days is short of five years")

    def monthly(key, places):
        weeks                   = [rows[max(0, d - 6):max(7, d + 1)] for d in days]
        return [round(sum(r[key] for r in week) / len(week), places) for week in weeks]

    crops, cad                  = dict(ingest.load_bcpi()["FOOD"]), ingest.load_fx()
    return dict(start=str(start), k=monthly("k", 3), usd=monthly("usd", 4), bvib=monthly("bvib", 4),
                cad=[round(cad[d], 4) for d in dates], farm=[round(crops[d] / crops[start], 4) for d in dates])


def main():
    ap                          = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--runs", required=True, help="folder of <history>-plain.jsonl")
    ap.add_argument("--out", default=str(OUT))
    a                           = ap.parse_args()
    paths                       = {}
    for name in STARTS:
        lines                   = Path(a.runs, f"{name}-plain.jsonl").read_text().splitlines()
        paths[name]             = path(name, [json.loads(line) for line in lines if line.endswith("}")])
    Path(a.out).write_text(json.dumps(paths, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    main()
