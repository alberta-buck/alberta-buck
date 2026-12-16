"""Compare only completed closes shared by the citizen pilot arms in the manifest."""

import argparse
import json
from pathlib import Path
from statistics import fmean, median


RAW = 10**6
MARKOUT_USDC = "markout_buck_usdc_usdc_notional_raw"
MARKOUT_BUCK = "markout_token_buck_buck_notional_raw"


def read_frames(path):
    if not path.is_file():
        return []
    rows = []
    with path.open() as stream:
        for line in stream:
            if not line.endswith("\n"):
                break
            row = json.loads(line)
            if row["day"] != len(rows):
                raise ValueError(f"nonconsecutive closes in {path}")
            rows.append(row)
    return rows


def reference_usd(frame):
    return [token["ref_usd"] for token in frame["market"]["tokens"]]


def summarize(frames, previous, deploy, arm):
    def flow(key):
        return sum(int(row.get("operating_economy", {}).get("daily_flows", {}).get(key, 0)) for row in frames)

    def cumulative_delta(key):
        return int(frames[-1]["citizen_pilot"][key]) - int(previous["citizen_pilot"][key])

    markout_usdc, markout_buck = cumulative_delta(MARKOUT_USDC), cumulative_delta(MARKOUT_BUCK)
    liquid = [int(row.get("operating_economy", {}).get("liquid_operating_buck", 0)) / RAW for row in frames]
    payroll, spending, suppliers = (flow(key) for key in ("payroll_buck", "spending_buck", "supplier_buck"))
    paid, recovered = flow("bought_usdc"), flow("sold_usdc")
    k = [row["control"]["k"] for row in frames]
    bvib = [row["control"]["bvib"] for row in frames]
    peak = previous["basket"]["share_price"]
    drawdown = 0
    for row in frames:
        mark = row["basket"]["share_price"]
        peak = max(peak, mark)
        drawdown = min(drawdown, mark / peak - 1)
    return (
        ("Opening operating funding (USDC)", arm["opening_usdc"], ",.2f"),
        ("Entrant funding in window (USDC)", flow("entrant_usdc") / RAW, ",.2f"),
        ("Median liquid operating stock (BUCK)", median(liquid), ",.2f"),
        ("Closing liquid operating stock (BUCK)", liquid[-1], ",.2f"),
        ("Median liquid stock / BUCK supply", median(row["citizen_pilot"]["liquid_operating_buck_share_of_supply"]
                                                    for row in frames), ".3%"),
        ("Median liquid stock / basket equity", median(row["citizen_pilot"]["liquid_operating_buck_share_of_basket_equity"]
                                                       for row in frames), ".3%"),
        ("Payroll (BUCK)", payroll / RAW, ",.2f"),
        ("Citizens' purchases (BUCK)", spending / RAW, ",.2f"),
        ("Supplier payments (BUCK)", suppliers / RAW, ",.2f"),
        ("Total of the three payment flows (BUCK)", (payroll + spending + suppliers) / RAW, ",.2f"),
        ("TOKEN/BUCK reserve-delta notional (BUCK)", markout_buck / RAW, ",.2f"),
        ("Payment flows / TOKEN/BUCK reserve-delta notional", (payroll + spending + suppliers) / markout_buck
         if markout_buck else None, ".2%"),
        ("Net USDC spent on BUCK", (paid - recovered) / RAW, ",.2f"),
        ("Gross USDC exchanged for or from BUCK", (paid + recovered) / RAW, ",.2f"),
        ("BUCK/USDC reserve-delta notional (USDC)", markout_usdc / RAW, ",.2f"),
        ("Gross USDC exchanged / BUCK/USDC reserve-delta notional", (paid + recovered) / markout_usdc
         if markout_usdc else None, ".2%"),
        ("Median BVIB", median(bvib), ".4f"),
        ("Mean absolute BVIB error from 1", fmean(abs(value - 1) for value in bvib), ".2%"),
        ("Closes with BVIB > 1.02", fmean(value > 1.02 for value in bvib), ".2%"),
        ("Median K", median(k), ".4f"),
        ("Closes within 0.0001 of K floor", fmean(value <= deploy["kmin"] + .0001 for value in k), ".2%"),
        ("Closes within 0.0001 of K ceiling", fmean(value >= deploy["kmax"] - .0001 for value in k), ".2%"),
        ("Worst basket share drawdown", drawdown, ".2%"),
        ("Closing basket share mark", frames[-1]["basket"]["share_price"], ".4f"),
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("campaign", type=Path)
    parser.add_argument("--since", type=int, help="First included close, default first treatment close")
    parser.add_argument("--until", type=int, help="Last eligible close, default latest common close")
    args = parser.parse_args()
    manifest = json.loads((args.campaign / "manifest.json").read_text())
    start = manifest["start_day"]
    first = args.since if args.since is not None else start
    if first < start or (args.until is not None and args.until < first):
        parser.error(f"select a window on or after treatment close {start}")

    arms = list(manifest["arms"])
    baseline = "zero" if "zero" in arms else arms[0]
    runs = {arm: args.campaign / "runs" / manifest["arms"][arm]["run_id"] for arm in arms}
    frames = {arm: read_frames(path / "frames.jsonl") for arm, path in runs.items()}
    last = min(map(len, frames.values())) - 1
    print("Recorded closes " + ", ".join(f"{arm} {len(frames[arm])}" for arm in arms))
    if last < first:
        print(f"The arms have no common closes in the requested treatment window starting at {first}.")
        return
    if args.until is not None:
        last = min(last, args.until)
    if any(rows[:start] != frames[baseline][:start] for rows in frames.values()):
        raise ValueError("the arms differ before treatment")
    for arm in arms:
        for control, treatment in zip(frames[baseline][first:last + 1], frames[arm][first:last + 1], strict=True):
            funded = manifest["arms"][arm]["opening_usdc"] > 0
            if reference_usd(control) != reference_usd(treatment) or (funded and "operating_economy" not in treatment):
                raise ValueError(f"the {arm} arm has an invalid treatment close on day {treatment['day']}")

    deploy = json.loads((runs[baseline] / "manifest.json").read_text())["experiment"]["deploy"]
    results = [summarize(frames[arm][first:last + 1], frames[arm][first - 1], deploy, manifest["arms"][arm])
               for arm in arms]
    print(f"\nCommon treatment closes {first}–{last} inclusive ({last - first + 1} days).\n")
    labels = [manifest["arms"][arm].get("label", arm.title()) for arm in arms]
    print("| Metric | " + " | ".join(labels) + " |")
    print("|---|" + "---:|" * len(labels))
    for group in zip(*results, strict=True):
        values = [format(value, fmt) if value is not None else "—" for _, value, fmt in group]
        print(f"| {group[0][0]} | " + " | ".join(values) + " |")
    print("\nPool notionals use the existing markout ledger's net reserve changes per agent act. "
          "Payment flows can include repeated use of the same BUCK. Drawdown starts at the preceding close.")


if __name__ == "__main__":
    main()
