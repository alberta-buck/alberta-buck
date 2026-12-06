"""Replay a funded futures stock cell with zero, low and high citizen capital."""

import argparse
from datetime import date, timedelta
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory

from alberta_buck.sim import basket_machine, experiment, household_policy, identity
from alberta_buck.sim.gauge import active_reserves
from alberta_buck.sim.loop import run
from alberta_buck.sim.operating_economy import operating_settings
from alberta_buck.sim.prices import Prices
from alberta_buck.sim.pyrevm_backend import PyrevmAnvil
from alberta_buck.sim.runrecord import RunRecorder, _jsonable

from basket_jubilee_endowment import apply_opening_endowment


def load_script(name):
    from importlib.util import module_from_spec, spec_from_file_location

    spec = spec_from_file_location(name.replace("-", "_"), Path(__file__).with_name(name + ".py"))
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def write_json(path, value):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(_jsonable(value), indent=2, allow_nan=False) + "\n")
    temp.replace(path)


def plan(args):
    base = json.loads((args.study / "manifest.json").read_text())
    cell = next(c for c in base["cells"] if c["id"] == args.cell)
    if cell["endowment_buck"] <= 0 or cell["days"] != 1825:
        raise ValueError("choose a funded five-year stock cell")
    root = args.output
    root.mkdir(parents=True, exist_ok=True)
    inputs = root / "inputs"
    inputs.mkdir()
    exp_path = inputs / "experiment.toml"
    shutil.copyfile(base["experiment"], exp_path)
    if digest(exp_path) != base["runtime"]["experiment_sha256"]:
        raise ValueError("the stock cell experiment changed")
    files = [inputs / name for name in cell["files"]]
    for path in files:
        shutil.copyfile(args.study / "prices" / path.name, path)
    tape = json.dumps([base["tokens"], Prices(files).series], separators=(",", ":")).encode()
    if hashlib.sha256(tape).hexdigest() != cell["price_digest"]:
        raise ValueError("the stock cell price tape changed")
    grid = load_script("run-basket-stock-grid")
    sleeve = load_script("run-basket-sleeve-pair")
    settings = grid.cell_settings(exp_path, cell) + [f"machine.{setting}" for setting in args.sleeve_set]
    exp = experiment.load(exp_path, sets=settings)
    machine = basket_machine.settings(exp.cfg.get("machine"))
    scenario = experiment.build(exp)
    first_day = date.fromisoformat(str(exp.scenario["end"])) - timedelta(days=scenario.prices.days - 1)
    means = sleeve.seed_means(exp.scenario["feed"], first_day, cell["warmup_days"],
                             [w for *_, w in scenario.tokens], int(machine["sleeve_neutral_days"]))
    target_pool = exp.cfg["deploy"]["target_buck_lp_m"] * 1_000_000
    population_class = "HouseholdPopulationAgent"
    pop = household_policy.population(exp.cfg["agents"][population_class])
    populations = [pop] * scenario.agents[population_class]
    arms = {}
    for name, fraction in (("zero", 0), ("low", .01), ("high", .05)):
        capital = round(fraction * target_pool)
        arm_settings = [f"scenario.operating_start_day={cell['warmup_days'] + 1}",
                        f"scenario.citizens_per_household={10 if capital else 0}"]
        if capital:
            arm_settings.append(f"scenario.operating_capital_usd={capital}")
        else:
            arm_settings.append("scenario.citizen_arrival_rate=0")
        operating = operating_settings(experiment.load(exp_path, sets=settings + arm_settings).scenario, populations)
        initial_citizens = operating.initial_citizens if operating else 0
        arms[name] = dict(run_id=f"{root.name}-{name}", settings=arm_settings, opening_usdc=capital,
                          opening_citizens=initial_citizens,
                          arrival_rate_per_year=operating.annual_micros / 10**6 if operating else 0,
                          opening_usdc_per_citizen=capital / initial_citizens if capital else 0,
                          fraction_of_configured_pool_target=fraction)

    repo = Path(__file__).resolve().parents[1]
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()
    runtime = load_script("run-basket-signal-grid").runtime_inputs()
    runtime["driver_sha256"] = digest(Path(__file__))
    import pyrevm

    runtime["pyrevm_files"] = {path.name: digest(path) for path in sorted(Path(pyrevm.__file__).parent.glob("*.so"))}
    write_json(root / "manifest.json", dict(schema=1, source_study=str(args.study), cell=cell, source_commit=commit,
                                           runtime=runtime, initial_k=exp.cfg["deploy"]["k0"],
                                           configured_buck_usdc_pool_target_usd=target_pool,
                                           start_day=cell["warmup_days"] + 1, settings=settings, machine=machine,
                                           sleeve_means=means, contracts=sleeve.FACETS["untraced"], arms=arms,
                                           input_sha256={path.name: digest(path) for path in [exp_path, *files]}))


class PilotRecorder(RunRecorder):
    """Keep aggregate dashboard data and avoid duplicating household detail."""

    def __init__(self, *args, pilot, **kwargs):
        super().__init__(*args, **kwargs)
        self.pilot = pilot

    def open(self, **kwargs):
        super().open(**kwargs, source=self.pilot)
        self.manifest["capabilities"].update(agents=False, events=False)
        self.manifest["files"] = {k: v for k, v in self.manifest["files"].items() if k not in {"agents", "events"}}
        self._write_manifest()

    def _append(self, key, rows):
        if key == "frames":
            row, = rows
            row["citizen_pilot"] = _jsonable(self.observation)
        if key not in {"agents", "events"}:
            super()._append(key, rows)

    def frame(self, flat, applied=()):
        markout = flat["mx"]
        operating = flat.get("operating_economy")
        liquid = int(operating["liquid_operating_buck"]) if operating else 0
        supply, equity = flat["supply"], flat["eq_equity"]
        self.observation = dict(
            markout_buck_usdc_usdc_notional_raw=markout["ub"][1],
            markout_token_buck_buck_notional_raw=sum(pool[1] for pool in markout["pool"]),
            markout_by_actor=markout["cls"], markout_horizons=markout["h"],
            liquid_operating_buck_share_of_supply=liquid / supply if supply else None,
            liquid_operating_buck_share_of_basket_equity=liquid / equity if equity else None,
        )
        super().frame(flat, applied=applied)


def replay(args):
    root = args.output
    manifest = json.loads((root / "manifest.json").read_text())
    arm = manifest["arms"][args.arm]
    cell = manifest["cell"]
    inputs = root / "inputs"
    for name, expected in manifest["input_sha256"].items():
        if digest(inputs / name) != expected:
            raise ValueError(f"frozen input changed: {name}")
    settings = manifest["settings"] + arm["settings"]
    exp = experiment.load(inputs / "experiment.toml", sets=settings)
    exp.scenario["days"] = cell["days"]
    scenario = experiment.build(exp)
    scenario.csv_files = [str(inputs / name) for name in cell["files"]]
    scenario.prices = Prices(scenario.csv_files)
    scenario.days = cell["days"]
    if scenario.day_step != 1 or scenario.rng_mode != "keyed" or scenario.prices.days != scenario.days:
        raise ValueError("the pilot requires the complete keyed daily tape")
    if not scenario.startup_days or exp.cfg.get("machine", {}).get("upkeep", "BasketUpkeepFacet") != "BasketUpkeepFacet":
        raise ValueError("the pilot requires the original aged opening and standard warmup upkeep")
    sleeve = load_script("run-basket-sleeve-pair")
    install = sleeve.installer(manifest["machine"], manifest["sleeve_means"], manifest["contracts"])
    run_id = arm["run_id"]
    recorder = PilotRecorder(root / "runs", f"Citizen capital, {args.arm}", run_id=run_id,
                             pilot=dict(cell=cell["id"], price_digest=cell["price_digest"], arm=args.arm,
                                        pilot_manifest=str(root / "manifest.json")))
    if recorder.dir.exists():
        raise FileExistsError(recorder.dir)

    def opening(d):
        opening.audit = apply_opening_endowment(d, cell["endowment_buck"], cash_buck=cell["opening_cash_buck"])

    def start(day, d, agents, counters):
        if day == 0:
            recorder.manifest["settings"] = dict(**arm, opening_endowment=opening.audit)
            recorder._write_manifest()
        if day == cell["warmup_days"]:
            switch = install(d, "sleeve")
            recorder.manifest["settings"]["switch"] = switch
            recorder.intervene(day, "set_upkeep_facet", switch, source="experiment", replay=False)
            recorder._write_manifest()
        if day == manifest["start_day"]:
            virtual_buck, virtual_usdc = active_reserves(d.chain, d.pool_ub, d.buck, d.usdc)
            pool_usdc = int(d.usdc.functions.balanceOf(d.pool_ub).call())
            calibration = dict(block=d.w3.eth.block_number, virtual_buck_raw=virtual_buck,
                               virtual_usdc_raw=virtual_usdc, actual_usdc_raw=pool_usdc,
                               actual_net_buck_raw=d.buck.functions.netBalanceOf(d.pool_ub).call(),
                               opening_usdc_per_pool_usdc=arm["opening_usdc"] * 10**6 / pool_usdc)
            recorder.manifest["settings"]["calibration"] = calibration
            recorder.intervene(day, "citizen_pilot_start", calibration, source="experiment", replay=False)
            recorder._write_manifest()

    try:
        with TemporaryDirectory(prefix="basket-citizen-identity-") as cache, PyrevmAnvil() as backend:
            identity._CACHE_PATH = Path(cache) / "registry.json"
            run(scenario, backend, on_startup=opening, on_day_start=start, recorder=recorder, record_only=True)
        if recorder.days != cell["days"]:
            raise ValueError("run ended before the full matched horizon")
    except (Exception, KeyboardInterrupt) as error:
        if recorder.manifest:
            recorder.close(status="failed", error=str(error))
        raise
    recorder.close()


def verify_prefix(args):
    manifest = json.loads((args.output / "manifest.json").read_text())
    frames = []
    for arm in manifest["arms"].values():
        path = args.output / "runs" / arm["run_id"] / "frames.jsonl"
        with path.open() as stream:
            frames.append([json.loads(line) for _, line in zip(range(manifest["start_day"]), stream)])
    if not all(len(arm) == manifest["start_day"] for arm in frames):
        raise ValueError("wait for all arms to record their shared prefix")
    if not all(arm == frames[0] for arm in frames[1:]):
        raise ValueError("arms diverged during the shared prefix")
    print(f"Verified identical closes on days 0–{manifest['start_day'] - 1} for all three arms")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=lambda path: Path(path).resolve())
    sub = parser.add_subparsers(required=True)
    setup = sub.add_parser("plan")
    setup.add_argument("--study", type=lambda path: Path(path).resolve(), required=True)
    setup.add_argument("--cell", required=True)
    setup.add_argument("--sleeve-set", action="append", required=True)
    setup.set_defaults(operation=plan)
    arm = sub.add_parser("run")
    arm.add_argument("arm", choices=("zero", "low", "high"))
    arm.set_defaults(operation=replay)
    check = sub.add_parser("verify-prefix")
    check.set_defaults(operation=verify_prefix)
    args = parser.parse_args()
    args.operation(args)


if __name__ == "__main__":
    main()
