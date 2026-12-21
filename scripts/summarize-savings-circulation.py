"""Compare completed JSONL runs from core/js/bin/savings-circulation.mjs."""

import argparse
import json
import math
import re
from pathlib import Path
from statistics import fmean


REFINANCED = "debtor_refinanced_usdc"
RETIRED = "debtor_retired_buck"
SPENDING_GAP = "spending_gap_buck"
USDC_ARREARS = "payroll_arrears_usdc"
NUMERIC_FIELDS = ("tick_abs_error", "tick_signed_error", "k", "liquid_operating_buck",
                  REFINANCED, RETIRED, "debtor_mortgage_usd", "payroll_arrears_buck", SPENDING_GAP)
RAILS = ("k_at_floor", "k_at_ceiling")


def read_run(path):
    rows = []
    with path.open(encoding="utf-8") as stream:
        for day, line in enumerate(stream):
            try:
                row = json.loads(line)
                if not isinstance(row, dict) or type(row.get("day")) is not int or row["day"] != day:
                    raise ValueError(f"expected close for day {day}")
                fields = NUMERIC_FIELDS + ((USDC_ARREARS,) if USDC_ARREARS in row else ())
                for key in fields:
                    value = row.get(key)
                    if type(value) not in (int, float) or not math.isfinite(value):
                        raise ValueError(f"invalid or missing {key}")
                if any(type(row.get(key)) is not bool for key in RAILS):
                    raise ValueError("invalid or missing K rail flags")
            except (ValueError, OverflowError) as exc:
                raise ValueError(f"{path}:{day + 1}: {exc}") from exc
            rows.append(row)
    controls = rows[0].get("controls") if rows else None
    if not isinstance(controls, dict) or type(controls.get("closes")) is not int:
        raise ValueError(f"{path}: missing controls.closes")
    if len(rows) != controls["closes"]:
        raise ValueError(f"{path}: expected {controls['closes']} closes, found {len(rows)}")
    tape = controls.get("price_sha256")
    if not isinstance(tape, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", tape):
        raise ValueError(f"{path}: missing or invalid controls.price_sha256")
    settings = controls.get("settings", {})
    if not isinstance(settings, dict):
        raise ValueError(f"{path}: invalid controls.settings")
    reported = sum(USDC_ARREARS in row for row in rows)
    enabled = settings.get("scenario.operating_usdc_flows") in (True, "true")
    if reported != len(rows) and (reported or enabled):
        raise ValueError(f"{path}: incomplete {USDC_ARREARS}")
    return rows, tape.lower()


def summarize(path, rows, from_day):
    window = rows[from_day:]
    if not window:
        raise ValueError(f"{path}: day {from_day} is outside the run")
    close = window[-1]
    before = rows[from_day - 1] if from_day else {}

    def flow(key):
        return close[key] - before.get(key, 0)

    def peak(key):
        return max(row[key] for row in window)

    def money(value):
        return f"{value:,.2f}"

    return (path.stem.replace("|", r"\vert{}"), str(len(window)),
            f"{fmean(row['tick_abs_error'] for row in window):.3%}",
            f"{fmean(row['tick_signed_error'] for row in window):+.3%}", f"{close['k']:.5f}",
            str(sum(any(row[key] for key in RAILS) for row in window)), money(close["liquid_operating_buck"]),
            money(flow(REFINANCED)), money(flow(RETIRED)), money(close["debtor_mortgage_usd"]),
            money(peak("payroll_arrears_buck")), money(peak(USDC_ARREARS)) if USDC_ARREARS in close else "n/a",
            money(flow(SPENDING_GAP)))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--from-day", type=int, default=0,
                        help="First day to include (inclusive). Stocks use the final close. "
                             "Cumulative flows exclude amounts booked before this day.")
    parser.add_argument("runs", nargs="+", type=Path, help="Runner JSONL files sharing a price tape")
    args = parser.parse_args()
    if args.from_day < 0:
        parser.error("--from-day must be nonnegative")
    table = [("Run", "Closes", "Abs tick error", "Signed tick error", "Close K", "Rail closes", "Liquid BUCK",
              "Refinanced USDC", "Retired BUCK", "Mortgage USD", "Peak overdue BUCK", "Peak overdue USDC",
              "Missed spending BUCK")]
    common_tape = None
    try:
        for path in args.runs:
            rows, tape = read_run(path)
            if common_tape is not None and tape != common_tape:
                raise ValueError(f"{path}: price tape differs from {args.runs[0]}")
            common_tape = tape
            table.append(summarize(path, rows, args.from_day))
    except (OSError, ValueError) as exc:
        parser.error(str(exc))
    widths = [max(map(len, column)) for column in zip(*table)]
    print(f"#+CAPTION: Circulation closes from day {args.from_day}")
    for index, row in enumerate(table):
        print("| " + " | ".join(cell.ljust(width) for cell, width in zip(row, widths)) + " |")
        if index == 0:
            print("|" + "+".join("-" * (width + 2) for width in widths) + "|")


if __name__ == "__main__":
    main()
