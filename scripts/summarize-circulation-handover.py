"""Compare runs of core/js/bin/savings-circulation.mjs by who owes and holds BUCK.

Partial files are accepted and reported at their last complete close, so the
table can be read while a sweep is running.
"""

import argparse
import json
from pathlib import Path
from statistics import fmean

SEED_ISSUERS = ("simlp",)
OWNER_ISSUERS = ("owners", "opening_property", "households")
HEAD = ("Run", "Closes", "K end", "K range", "BVIB end", "Error %", "Signed %", "Outside 2% %", "At K rail",
        "Supply M", "Property owners %", "Basket %", "SimLP %", "Seed stake %", "USDC pay owed M", "BUCK pay owed M")


def load(path):
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        try:
            rows.append(json.loads(line))
        except ValueError:
            break  # the line being written
    return rows


def summary(name, rows, start, stop):
    window = [r for r in rows if r["day"] >= start and (stop is None or r["day"] <= stop)]
    if not window:
        return None
    last = window[-1]
    issuers = {k: int(v) for k, v in last["supply_breakdown"]["issuers"].items()}
    total = sum(issuers.values())
    owners = last.get("basket_ownership") or {}
    held = int(owners.get("shares", {}).get("deployer", 0))
    shares = int(owners.get("totalShares", 0)) or 1
    ks = [r["k"] for r in window]
    # A discount on BUCK makes the basket cost more than one BUCK, so the
    # signed column is negative when BUCK is cheap.
    return (name, str(last["day"] + 1), f"{last['k']:.3f}", f"{min(ks):.2f}-{max(ks):.2f}", f"{last['bvib']:.4f}",
            f"{fmean(r['tick_abs_error'] for r in window):.2%}", f"{fmean(r['tick_signed_error'] for r in window):+.2%}",
            f"{sum(abs(r['bvib'] - 1) > .02 for r in window) / len(window):.0%}",
            str(sum(r["k_at_floor"] or r["k_at_ceiling"] for r in window)), f"{total / 1e12:.1f}",
            f"{sum(issuers.get(k, 0) for k in OWNER_ISSUERS) / total:.0%}", f"{issuers['basket'] / total:.0%}",
            f"{sum(issuers.get(k, 0) for k in SEED_ISSUERS) / total:.0%}", f"{held / shares:.0%}",
            f"{last.get('payroll_arrears_usdc', 0) / 1e6:.2f}", f"{last['payroll_arrears_buck'] / 1e6:.2f}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("files", nargs="+", type=Path)
    parser.add_argument("--from-day", type=int, default=0)
    parser.add_argument("--to-day", type=int)
    args = parser.parse_args()
    table = [HEAD] + [row for path in args.files if (row := summary(path.stem, load(path), args.from_day, args.to_day))]
    widths = [max(len(row[i]) for row in table) for i in range(len(HEAD))]
    for i, row in enumerate(table):
        print("| " + " | ".join(cell.ljust(w) for cell, w in zip(row, widths)) + " |")
        if i == 0:
            print("|-" + "-+-".join("-" * w for w in widths) + "-|")


if __name__ == "__main__":
    main()
