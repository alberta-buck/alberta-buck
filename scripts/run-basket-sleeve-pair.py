"""Run one stock-study cell from its opening twice: strict maintenance, and maintenance plus the
accumulation sleeve (alberta_buck.sim.basket_accumulate on the EVM), one arm per process.

Both arms replay the cell's frozen experiment, price tape and opening endowment, deploy the same
contracts at the upkeep switch and switch in the same block. The sleeve arm then attaches an
AccumulationSleeve, its means seeded from the feed's history before the switch. Its facet
trades the sleeve after every response.
Use --facet-mode untraced for the BasketUpkeepAccumulation contract used by WebEVM Savings.

    python scripts/run-basket-sleeve-pair.py OUT --campaign DIR --study stock-5y-discount \\
        --cell ID --arm sleeve --facet-mode untraced --record-root DIR/runs --run-id ID --set machine.sleeve_size=4
    python scripts/run-basket-sleeve-pair.py OUT --compare
"""

import argparse
from datetime import date, timedelta
import importlib.util
import json
import math
from pathlib import Path
import statistics

from alberta_buck.sim import basket_machine, experiment
from alberta_buck.sim.basket_accumulate import onchain_means
from alberta_buck.sim.chain import load_artifact
from alberta_buck.sim.runrecord import RunRecorder

HERE = Path(__file__).resolve().parent
FACETS = {
    "traced": {"maintenance": "BasketUpkeepSignalTraceMaintenance", "sleeve": "BasketUpkeepSignalTraceAccumulation"},
    "untraced": {"maintenance": "BasketUpkeepMaintenanceControl", "sleeve": "BasketUpkeepAccumulation"},
}
HISTORY_START = date(2009, 1, 1)


def script(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), HERE / (name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def seed_means(feed, first_day, warmup_days, weights, neutral_days):
    """The sleeve's means from the feed's history up to the upkeep switch, as the Python study
    measures them: a fixed mean is the history's first day, an exponential one its average since."""
    from alberta_buck.sim.quotes.feed import daily_prices
    switch = first_day + timedelta(days=warmup_days)
    prices, _ = daily_prices(HISTORY_START, (switch - HISTORY_START).days, feed, "published")
    if neutral_days == 0:
        return onchain_means(prices[:1], weights, 1)
    return onchain_means(prices, weights, neutral_days)


def installer(machine, means, contracts):
    def install_treatment(d, arm, peer_window=None):
        upkeep = d.equity_upkeep.functions
        constructor = (upkeep.pairPolicy().call(), upkeep.parity().call(), upkeep.parityGain().call(),
                       upkeep.parityGainDear().call())
        libraries = d.upkeep_libraries if hasattr(d, "upkeep_libraries") else d.net_basket.libraries
        module = basket_machine.deploy_sleeve_module(d, libraries)
        facets = {}
        for name, contract in contracts.items():
            args = constructor + ((module.address,) if name == "sleeve" else ())
            abi, code = load_artifact(contract, libraries=libraries)
            facets[name] = d.chain.deploy(contract, *args, abi=abi, bytecode=code)
        chosen = facets[arm]
        gov = d.basket.functions.governance().call()
        receipt = d.chain.send(d.basket.functions.setEquityWheel(chosen.address), sender=gov)
        if d.basket.functions.equityWheel().call() != chosen.address:
            raise ValueError("governance switch failed")
        d.equity_upkeep = chosen
        d.record_core_inventory = True
        if arm == "sleeve":
            basket_machine.attach_sleeve(d, machine, means)
        return dict(deployed={name: f.address for name, f in facets.items()}, contracts=contracts,
                    module=module.address, selected=chosen.address, block=int(receipt["blockNumber"]))
    return install_treatment


def run_arm(args):
    facet_mode = args.facet_mode or "traced"
    contracts = FACETS[facet_mode]
    patient = script("run-basket-patient-holder")
    grid = script("run-basket-stock-grid")
    endow = script("basket_jubilee_endowment").apply_opening_endowment
    folder = args.campaign / args.study
    manifest = json.loads((folder / "manifest.json").read_text())
    cell = next(c for c in manifest["cells"] if c["id"] == args.cell)
    settings = grid.cell_settings(manifest["experiment"], cell) + [f"machine.{s}" if not s.startswith("machine.")
                                                                    else s for s in args.settings]
    exp = experiment.load(manifest["experiment"], sets=settings)
    machine = basket_machine.settings(exp.cfg.get("machine"))
    scenario = experiment.build(exp)
    first_day = date.fromisoformat(str(exp.scenario["end"])) - timedelta(days=scenario.prices.days - 1)
    weights = [w for *_, w in scenario.tokens]
    means = seed_means(exp.scenario.get("feed", "bridged"), first_day, cell["warmup_days"], weights,
                       int(machine["sleeve_neutral_days"]))
    patient.FACETS = contracts
    patient.install_treatment = installer(machine, means, contracts)
    audit = []

    def opening(deployment):
        audit.append(endow(deployment, cell["endowment_buck"], cash_buck=cell["opening_cash_buck"]))

    recorder = RunRecorder(args.record_root, f"sleeve-{args.arm}", run_id=f"{args.run_id}-{args.arm}")
    try:
        result = patient.replay(args.arm, experiment_path=manifest["experiment"], days=cell["days"],
                                warmup_days=cell["warmup_days"], settings=settings,
                                price_files=[folder / "prices" / name for name in cell["files"]],
                                on_day_start=None, on_frame=None, recorder=recorder, fund_opening=opening,
                                signal_decisions=facet_mode == "traced")
    except (Exception, KeyboardInterrupt) as error:
        if recorder.manifest:
            recorder.close(status="failed", error=str(error))
        raise
    recorder.manifest["settings"] = dict(arm=args.arm, study=args.study, cell=args.cell, warmup_days=cell["warmup_days"],
                                        facet_mode=facet_mode, facet_contract=contracts[args.arm],
                                        switch=result["switch"], price_files=result["price_files"],
                                        sleeve={k: v for k, v in machine.items() if k.startswith("sleeve_")},
                                        seed_means=means)
    recorder.close()
    result.update(cell=cell, study=args.study, endowment_audit=audit, sleeve_settings=recorder.manifest["settings"])
    args.output.mkdir(parents=True, exist_ok=True)
    (args.output / f"{args.arm}.json").write_text(json.dumps(result, separators=(",", ":")) + "\n")
    print(args.output / f"{args.arm}.json")


def _annual(first, last, days):
    return (last / first) ** (365.25 / days) - 1.


def compare(args):
    arms = {arm: json.loads((args.output / f"{arm}.json").read_text()) for arm in FACETS["traced"]}
    base, sleeve = arms["maintenance"], arms["sleeve"]
    mode = base["sleeve_settings"].get("facet_mode", "traced")
    if sleeve["sleeve_settings"].get("facet_mode", "traced") != mode:
        raise ValueError("the arms used different facet modes")
    if args.facet_mode is not None and args.facet_mode != mode:
        raise ValueError("the arms used a different facet mode from the requested comparison")
    if (base["cell"]["fingerprint"] != sleeve["cell"]["fingerprint"]
            or any(base[key] != sleeve[key] for key in ("study", "config", "endowment_audit"))):
        raise ValueError("the arms used different cells, configurations or opening endowments")
    if any(base["switch"][key] != sleeve["switch"][key] for key in ("block", "deployed", "module")):
        raise ValueError("the arms used different upkeep deployments or switch blocks")
    warmup = base["cell"]["warmup_days"]
    if base["opening"] != sleeve["opening"] or base["daily"][:warmup] != sleeve["daily"][:warmup]:
        raise ValueError("the arms diverged before the upkeep switch")
    if [r["prices"] for r in base["daily"]] != [r["prices"] for r in sleeve["daily"]]:
        raise ValueError("the arms used different price tapes")
    lines = [f"# Accumulation sleeve on the EVM: {base['study']} {base['cell']['id']}", "",
             f"Facet mode {mode}. Maintenance uses `{FACETS[mode]['maintenance']}` "
             f"and the sleeve uses `{FACETS[mode]['sleeve']}`.",
             f"Switch at close {warmup}; {len(base['daily']) - warmup} treatment closes.", "",
             "| Arm | Share return (annualized) | Worst drawdown | Final share mark |", "|---|---:|---:|---:|"]
    for arm, data in arms.items():
        marks = [r["share"] for r in data["daily"][warmup:]]
        peak, worst = marks[0], 0.
        for m in marks:
            peak = max(peak, m)
            worst = min(worst, m / peak - 1.)
        lines.append(f"| {arm} | {_annual(marks[0], marks[-1], len(marks) - 1):+.2%} | {worst:+.2%} | {marks[-1]} |")
    ratio = [s["share"] / b["share"] for s, b in zip(sleeve["daily"][warmup:], base["daily"][warmup:])]
    lines += ["", f"- Sleeve over maintenance: {_annual(ratio[0], ratio[-1], len(ratio) - 1):+.2%} a year; "
                  f"daily ratio sd {statistics.pstdev(math.log(r) for r in ratio):.4f}."]
    (args.output / "summary.md").write_text("\n".join(lines) + "\n")
    print("\n".join(lines))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("output", type=Path)
    parser.add_argument("--campaign", type=Path)
    parser.add_argument("--study")
    parser.add_argument("--cell")
    parser.add_argument("--arm", choices=sorted(FACETS["traced"]))
    parser.add_argument("--facet-mode", choices=sorted(FACETS), help="upkeep artifacts (default traced)")
    parser.add_argument("--set", dest="settings", action="append", default=[], help="machine.sleeve_*=VALUE")
    parser.add_argument("--record-root", type=Path)
    parser.add_argument("--run-id")
    parser.add_argument("--compare", action="store_true")
    args = parser.parse_args()
    if args.compare:
        return compare(args)
    if not all((args.campaign, args.study, args.cell, args.arm, args.record_root, args.run_id)):
        parser.error("an arm needs --campaign, --study, --cell, --arm, --record-root and --run-id")
    return run_arm(args)


if __name__ == "__main__":
    main()
