"""The savings sandbox's prices, for its world in the browser (core/js/src/scenarios/savings-world.js).

An experiment's TOKENs -- symbols, decimals, declared weights, day-0 prices -- and its daily reference
prices, the history window, its reverting twin and synthetic commodity cycles, as the Python world
resolves them (experiment.build), written as
JSON. Standard library only (no web3, no kernels), so the sandbox's build runs it anywhere, the Pages
runner included:

    PYTHONPATH=. python3 -m alberta_buck.sim.savings_prices --out core/js/artifacts/savings-prices.json

Prices are USDC micro (6-dec) per whole TOKEN, as Prices.ref gives them.
"""
from __future__ import annotations

import argparse
import csv
import json
import tomllib
from datetime import date, timedelta
from pathlib import Path

from alberta_buck.sim.gen_historical import BINDINGS, gen
from alberta_buck.sim.gen_prices import gen_three_phase, revert_like
from alberta_buck.sim.prices import CSV_DIR, PRICE_SCALE, Prices
from alberta_buck.sim.quotes import QuoteSource, Unit
from alberta_buck.sim.quotes.metrics import US_TOKENS
from alberta_buck.sim.scenario import EQUILIBRIUM_TOKENS, Scenario, keep_tokens

ROOT = Path(__file__).resolve().parents[2]
EXPERIMENT = ROOT / "alberta_buck/sim/experiments/economy.toml"

# Other five years from the same records, by how fast the basket's USD price rose. Of the 441 windows that
# start on the first of a month from 1984, the first is at the median (2.7% a year) and the second is the
# lowest (-0.2%). The default history, from September 2020, is among the highest tenth (6.7%).
WINDOWS = {"median": date(2009, 11, 1), "flat": date(2011, 9, 1)}


def window(start: date, days: int, tokens: list[str], p0: list[int]) -> list[list[int]]:
    """Daily prices from `start`, scaled so that each TOKEN opens at its usual price."""
    sources = {"us": QuoteSource(Unit.USD, tokens=US_TOKENS), "xau": QuoteSource(Unit.USD)}
    bound = {sym: (metric, source) for sym, _, metric, source in BINDINGS}
    series = []
    for sym, opening in zip(tokens, p0, strict=True):
        metric, source = bound[sym]
        at = [sources[source].at(metric, start + timedelta(days=k)) for k in range(days)]
        series.append([round(opening * price / at[0]) for price in at])
    return series


def commodity_cycles(files: list[str], days: int) -> list[list[int]]:
    """Use the experiment's cycle generator without writing intermediate CSVs."""
    series = []
    for index, file in enumerate(files):
        with (CSV_DIR / file).open() as stream:
            rows = csv.reader(stream)
            next(rows)
            start = int(next(rows)[1])
        prices = gen_three_phase(start, index, len(files), days)
        series.append([round(price) // PRICE_SCALE for price in prices])
    return series


def resolve(path: str | Path = EXPERIMENT) -> dict:
    """The experiment's TOKENs and price paths, as experiment.build resolves them."""
    s = tomllib.loads(Path(path).read_text()).get("scenario", {})
    if s.get("family", "equilibrium") not in ("equilibrium", "rebalancing-eq"):
        raise ValueError("the savings world's prices follow the equilibrium worlds' basket")
    years = s.get("years")
    files, n_days, first, last = gen(start=s.get("start") or None, end=s.get("end") or None,
                                     years=1.5 if not years else float(years))
    sc = Scenario(name="savings", tokens=list(EQUILIBRIUM_TOKENS), csv_files=files, agents={}, days=n_days)
    if s.get("tokens"):
        keep_tokens(sc, list(s["tokens"]))
    history = sc.prices
    revert = Prices(revert_like(sc.csv_files))
    symbols, p0 = [t[0] for t in sc.tokens], [history.day0(i) for i in range(len(sc.tokens))]
    return {
        "experiment": str(Path(path).relative_to(ROOT)) if Path(path).is_relative_to(ROOT) else str(path),
        "start": str(first), "starts": {name: str(start) for name, start in WINDOWS.items()}, "end": str(last), "days": history.days,
        "tokens": [{"sym": t[0], "name": t[1], "dec": t[2], "weightBp": t[3], "p0": history.day0(i)}
                   for i, t in enumerate(sc.tokens)],
        "series": {"history": [row[:history.days] for row in history.series],
                   "revert": [row[:history.days] for row in revert.series],
                   "three-phase": commodity_cycles(sc.csv_files, history.days),
                   **{name: window(start, history.days, symbols, p0) for name, start in WINDOWS.items()}},
    }


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--experiment", default=str(EXPERIMENT))
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    data = resolve(a.experiment)
    out.write_text(json.dumps(data, separators=(",", ":")) + "\n")
    print(f"{out}: {len(data['tokens'])} TOKENs, {data['days']} days from {data['start']}")


if __name__ == "__main__":
    main()
