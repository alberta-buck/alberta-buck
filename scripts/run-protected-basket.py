"""Qualify or replay protected basket backing on a pinned, funded futures tape."""

import argparse
from collections import Counter
from importlib import metadata
from importlib.util import module_from_spec, spec_from_file_location
import json
import math
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
from types import SimpleNamespace

import pyrevm
from eth_utils import event_abi_to_log_topic
from web3._utils.events import get_event_data
from web3.logs import DISCARD

from alberta_buck.sim import experiment, identity
from alberta_buck.sim.basket_machine import protected_core_frame, sleeve_frame
from alberta_buck.sim.chain import Chain, Expect, load_artifact, repo_root
from alberta_buck.sim.deploy import deploy
from alberta_buck.sim.loop import run
from alberta_buck.sim.prices import Prices
from alberta_buck.sim.pyrevm_backend import PyrevmAnvil
from alberta_buck.sim.router import sqrt_price_x96
from alberta_buck.sim.runrecord import RunRecorder, _jsonable
from buck_core.session import custom_error_name


def load_grid():
    spec = spec_from_file_location("basket_signal_grid", Path(__file__).with_name("run-basket-signal-grid.py"))
    grid = module_from_spec(spec)
    spec.loader.exec_module(grid)
    return grid


GRID = load_grid()
SEEDS = (41404, 41405)
CODE_SIZE_LIMIT = 24_576
OPENING_BUCK = (25_000, 10_000)
RAW = 10**6
ARMS = {"core": 0, "timed": 60, "timed365": 365}
UPKEEP = "BasketProtectedCoreUpkeep"
VENUE = "ProtectedBasketVenueFacet"
TRACKED_EVENTS = {"Deposited", "PositionIncreased", "PositionReduced", "Redeemed", "CreditRetired", "BasketArbitrage",
                  "SleeveTraded", "SleeveRetired", "SleeveStepFailed", "ProtectedCoreFilled",
                  "ProtectedSubscription"}
SETTINGS = ["scenario.prices=history", "scenario.agents.BootstrapDMAgent=0",
            "scenario.agents.AnonymousArbAgent=1", "scenario.agents.TokenAccumulatorAgent=0",
            "scenario.citizens_per_household=10", "scenario.operating_start_day=1",
            "scenario.operating_capital_usd=100000", "scenario.operating_reserve_currency=BUCK",
            "machine.protected_core=true", "machine.arb_flash=false", "machine.sleeve_turn=true",
            "machine.zero_wallet_reserve=false",
            "machine.sleeve_credit=0.05", "machine.sleeve_release=slowing",
            "machine.sleeve_span_days=30", "machine.sleeve_size=16"]


def digest(path):
    return GRID.digest(path.read_bytes())


def engine():
    return {"version": metadata.version("pyrevm"),
            "extensions": {path.name: digest(path) for path in Path(pyrevm.__file__).parent.glob("*.so")}}


def tape_digest(symbols, files):
    return series_digest(symbols, Prices(files).series)


def series_digest(symbols, series):
    data = [symbols, series]
    return GRID.digest(json.dumps(data, separators=(",", ":")).encode())


def plan(args):
    source_path = args.study / "manifest.json"
    source = json.loads(source_path.read_text())
    cells = [next(c for c in source["cells"] if c["regime"] == "history" and c["days"] == 1825
                  and c["endowment_buck"] == 2_000_000 and c["seed"] == seed) for seed in SEEDS]
    cell = cells[0]
    if any(c["price_digest"] != cell["price_digest"] for c in cells):
        raise ValueError("the seeds must share the archived futures price tape")
    exp_path = Path(source["experiment"])
    if not exp_path.is_file():
        exp_path = args.study / exp_path.name
    if digest(exp_path) != source["runtime"]["experiment_sha256"]:
        raise ValueError("archived experiment hash mismatch")
    files = [args.study / "prices" / name for name in cell["files"]]
    if tape_digest(source["tokens"], files) != cell["price_digest"]:
        raise ValueError("archived tape hash mismatch")
    args.output.mkdir(parents=True)
    inputs = args.output / "inputs"
    inputs.mkdir()
    shutil.copyfile(exp_path, inputs / "experiment.toml")
    for path in files:
        shutil.copyfile(path, inputs / path.name)
    manifest = dict(schema=1, source_manifest=str(source_path), source_sha256=digest(source_path),
                    source_cells=[c["id"] for c in cells], source_price_digest=cell["price_digest"],
                    source_commit=subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip(),
                    symbols=source["tokens"], files=cell["files"], settings=SETTINGS,
                    seeds=SEEDS, arms=ARMS, opening_buck=OPENING_BUCK, code_size_limit=CODE_SIZE_LIMIT,
                    input_sha256={path.name: digest(path) for path in inputs.iterdir()})
    GRID.replace_json(args.output / "manifest.json", manifest)


def artifact_runtime(d, name, contract, sol_file=None):
    path = repo_root() / "out" / f"{sol_file or name}.sol" / f"{name}.json"
    art = json.loads(path.read_text())["deployedBytecode"]
    actual = bytes(d.w3.eth.get_code(contract.address))
    expected = art["object"].removeprefix("0x")
    size = len(expected) // 2
    # pyrevm 0.3.7 exposes revm's 33-byte zero padding from analyzed code.
    if actual[size:] == bytes(33):
        actual = actual[:size]
    compare = actual.hex()
    if not actual or len(actual) > CODE_SIZE_LIMIT or len(compare) != len(expected):
        raise ValueError(f"unexpected {name} deployed size: {len(actual)}")
    links = [ref for file in art.get("linkReferences", {}).values() for refs in file.values() for ref in refs]
    immutable = [ref for refs in art.get("immutableReferences", {}).values() for ref in refs]
    for ref in [*links, *immutable]:
        start, end = 2 * ref["start"], 2 * (ref["start"] + ref["length"])
        expected = expected[:start] + compare[start:end] + expected[end:]
    if expected != compare:
        raise ValueError(f"deployed {name} bytecode differs from Foundry artifact")
    return dict(address=contract.address, runtime_bytes=len(actual), archive_sha256=digest(path),
                artifact=str(path.relative_to(repo_root())),
                runtime_keccak=d.w3.keccak(actual).hex())


def exec_at(d, proxy, contract, signature, args, *, expect=Expect.OK):
    data = contract.encode_abi(signature, args=args)
    return d.chain.send(proxy.functions.exec(contract.address, data), expect=expect)


def subscribe(d, proxy, amount):
    basket, buck = d.basket.functions, d.buck.functions
    before = buck.netBalanceOf(proxy.address).call()
    result = exec_at(d, proxy, d.basket, "deposit", [d.buck.address, amount, 1])
    log, = d.basket.events.Deposited().process_receipt(result, errors=DISCARD)
    args = log["args"]
    after = buck.netBalanceOf(proxy.address).call()
    subscription, = d.basket.events.ProtectedSubscription().process_receipt(result, errors=DISCARD)
    fills = d.basket.events.ProtectedCoreFilled().process_receipt(result, errors=DISCARD)
    position_id = int(args["receiptId"])
    if (args["who"] != proxy.address or before - after < amount or not fills
            or subscription["args"]["deposit"] != amount
            or subscription["args"]["principal"] != sum(fill["args"]["principal"] for fill in fills)):
        raise ValueError("protected subscription did not reconcile funded BUCK and fills")
    return dict(holder=proxy.address, receipt_id=position_id, requested_raw=amount,
                holder_cash_spent_raw=before - after, hash=result["transactionHash"].hex(),
                gas=result["gasUsed"], subscription=dict(subscription["args"]))


def qualification_prices(prices, offset):
    """Smooth, reproducible one-constituent drawdown and recovery around the original anchor."""
    def ease(day, start, end):
        phase = max(0, min(1, (day - start) / (end - start)))
        return (1 - math.cos(math.pi * phase)) / 2

    anchor = prices.day0(0)
    prices.series = [[round(anchor * (1 - 0.22 * ease(day - offset, 12, 45) + 0.27 * ease(day - offset, 65, 103)))
                      for day in range(prices.days)],
                     *([series[0]] * prices.days for series in prices.series[1:])]


def qualify(output, input_digest):
    """Require backing and actual fills under both EVM treatments before a long replay."""
    for arm, warmup in ARMS.items():
        path = output / "runs" / f"qualification-{SEEDS[0]}-{arm}" / "manifest.json"
        short = json.loads(path.read_text())
        result = short["settings"]
        if (short["status"] != "complete" or result["tape_sha256"] != input_digest
                or result["counters"]["core_short_closes"] or result["counters"]["clipped_exits"] < 1):
            raise ValueError(f"{arm} did not qualify on protected deposits and exits")
        if arm == "core":
            households = {"CreditHouseholdAgent", "CreditSaverAgent", "HouseholdInvestorAgent"}
            with (output / short["outputs"]["transactions"]).open() as stream:
                ordinary_deposit = any(row["event"] == "Deposited" and row.get("actor") in households
                                       for row in map(json.loads, stream))
            if not ordinary_deposit or not result["counters"]["operating_closes"]:
                raise ValueError("core qualification lacks ordinary household deposits or operating payments")
        if warmup and (f"machine.sleeve_warmup_days={warmup}" not in result["overrides"]
                       or min(result["counters"]["fills_bought"], result["counters"]["fills_sold"]) < 1):
            raise ValueError(f"{arm} sleeve did not qualify on both sides of the funded market")
        if result["overrides"][:len(SETTINGS)] != SETTINGS or result["runtime"] != engine():
            raise ValueError(f"{arm} qualification used different policy settings or EVM build")
        for name, pin in result["opening"]["artifacts"].items():
            if digest(repo_root() / pin["artifact"]) != pin["archive_sha256"]:
                raise ValueError(f"{arm} qualification used a different {name} artifact")


def run_focused(scenario, backend, opening, day_start, frame, recorder):
    """Use the same funded market and response slot without a household cast."""
    chain = Chain(backend.w3, backend.w3.eth.accounts[0])
    d = deploy(chain, backend, scenario, identity.seeded_rng(scenario.seed), verbose=False, basket_impl="equity")
    opening(d)
    recorder.open(scenario=scenario, tokens=[token[0] for token in scenario.tokens])
    pool_abi, _ = load_artifact("UniswapV3Pool")
    pool = d.w3.eth.contract(address=d.pool_buck[0], abi=pool_abi)
    token0, token1 = pool.functions.token0().call(), pool.functions.token1().call()
    # The last slot is ResponseKind's equity response. Its caller remains the actual wheel.
    slot = d.wheel.functions.slotCount().call() - 1
    denominator = 10**d.dec[0]
    first = backend.ts + 86_400
    original = d.buck.functions.netBalanceOf(d.simlp.address).call()
    for day in range(scenario.days):
        day_start(day, d, [], {})
        backend.warp_to(first + day * 86_400)
        target = sqrt_price_x96(d.tokens[0].address, denominator, d.buck.address, scenario.prices.ref(0, day))
        current = pool.functions.slot0().call()[0]
        if target != current:
            chain.send(d.simlp.functions.swap(pool.address, d.simlp.address, target < current,
                       2**127 - 1, target, token0, token1))
        backend.warp_to(backend.ts + 3600)
        chain.send(d.wheel.functions.tickAt(slot))
        sleeve = sleeve_frame(d)
        flat = dict(day=day, protected_core=protected_core_frame(d, sleeve), basket_sleeve=sleeve,
                    eq_lien=d.basket.functions.lien().call(), eq_equity=d.basket.functions.equity().call(),
                    eq_share_price=d.basket.functions.sharePrice().call(), buckK=d.kctrl.functions.buckK().call())
        recorder.frame(flat)
        frame(flat)
    recorder.manifest["settings"]["funded_market"] = dict(
        holder=d.simlp.address, before_raw=original, after_raw=d.buck.functions.netBalanceOf(d.simlp.address).call())


class CompactRecorder(RunRecorder):
    def open(self, **kwargs):
        super().open(**kwargs)
        self.manifest["capabilities"].update(agents=False, events=False)
        self.manifest["files"] = {k: v for k, v in self.manifest["files"].items() if k not in {"agents", "events", "wheel"}}
        self._write_manifest()

    def _append(self, key, rows):
        if key not in {"agents", "events", "wheel"}:
            super()._append(key, rows)


def replay(args):
    protected = json.loads((args.output / "manifest.json").read_text())
    pins = args.output / "inputs"
    for name, expected in protected["input_sha256"].items():
        if digest(pins / name) != expected:
            raise ValueError(f"replay input changed: {name}")
    runtime = engine()
    if args.days == 1825 and "+alberta" not in runtime["version"]:
        raise ValueError("the full campaign needs the bounded-journal pyrevm build")
    if args.days == 1825:
        qualify(args.output, protected["source_price_digest"])
    warmup = protected["arms"][args.arm]
    timed = warmup > 0
    days = args.days
    if args.focused and (not timed or days == 1825):
        raise ValueError("the focused keeper fixture is for timed qualification only")
    if args.compact_households and (args.focused or days == 1825):
        raise ValueError("the compact cast is for the short household qualification only")
    overrides = [*protected["settings"], f"scenario.seed={args.seed}", f"scenario.days={days}",
                 f"machine.protected_sleeve={str(timed).lower()}"]
    if timed:
        overrides.append(f"machine.sleeve_warmup_days={warmup}")
    if args.compact_households:
        household = "agents.HouseholdPopulationAgent"
        overrides += [f"{household}.initial_debtors=2", f"{household}.initial_savers=2",
                      f"{household}.initial_investors=12"]
    exp = experiment.load(pins / "experiment.toml", sets=overrides)
    scenario = experiment.build(exp)
    scenario.csv_files = [str(pins / name) for name in protected["files"]]
    prices = Prices(scenario.csv_files)
    if scenario.day_step != 1 or scenario.rng_mode != "keyed" or prices.days != 1825:
        raise ValueError("the replay requires the complete matched futures tape and keyed daily cadence")
    if days < 1825:
        qualification_prices(prices, offset=max(0, warmup - 60))
    scenario.prices, scenario.days = prices, days
    run_id = f"{'qualification' if days < 1825 else 'futures'}-{args.seed}-{args.arm}"
    recorder = CompactRecorder(args.output / "runs", run_id, run_id=run_id, engine="pyrevm")
    if recorder.dir.exists():
        raise FileExistsError(recorder.dir)
    transaction_dir = args.output / "transactions"
    transaction_dir.mkdir(exist_ok=True)
    transactions = transaction_dir / f"{run_id}.jsonl"
    opening = {"holders": []}
    counts = {"fills_bought": 0, "fills_sold": 0, "keeper_gas": 0, "core_short_closes": 0,
              "clipped_exits": 0, "household_deposits": 0, "household_deposit_max_gas": 0,
              "operating_closes": 0}
    household_errors = Counter()

    with transactions.open("x", buffering=1) as stream, TemporaryDirectory(prefix="protected-basket-") as cache:
        def write(row):
            stream.write(json.dumps(_jsonable(row), separators=(",", ":")) + "\n")

        def start(d):
            vault = d.w3.eth.contract(address=d.basket.functions.protectedCoreVault().call(), abi=[])
            opening["artifacts"] = {
                "basket": artifact_runtime(d, "BuckBasketEquity", d.basket),
                "venue": artifact_runtime(d, VENUE, d.venue),
                "upkeep": artifact_runtime(d, UPKEEP, d.equity_upkeep),
                "vault": artifact_runtime(d, "ProtectedBasketVault", vault),
            }
            watched = {event_abi_to_log_topic(e): e for e in d.basket.abi
                       if e["type"] == "event" and e["name"] in TRACKED_EVENTS}
            from alberta_buck.sim.credit_households import CreditHouseholdAgent
            ticked = event_abi_to_log_topic(d.wheel.events.Ticked().abi)
            raw_send = d.chain.send

            def observe(fn, *pos, **kw):
                receipt = raw_send(fn, *pos, **kw)
                gas = int(receipt["gasUsed"])
                if any(log["address"] == d.wheel.address and log["topics"] and log["topics"][0] == ticked
                       for log in receipt["logs"]):
                    counts["keeper_gas"] += gas
                actor = getattr(d.chain, "actor", None)
                if not receipt["status"] and fn.fn_name == "exec" and fn.args[0] == d.basket.address:
                    operation, values = d.basket.decode_function_input(fn.args[1])
                    reason = custom_error_name(d.basket.abi, SimpleNamespace(data=d.chain.last_revert_data))
                    write(dict(day=getattr(d.chain, "sim_day", None), event="BasketOperationRefused",
                               operation=operation.fn_name, args=values, reason=reason or d.chain.last_revert_reason,
                               member=getattr(actor, "member", None), selector=reason,
                               actor=type(actor).__name__, hash=receipt["transactionHash"].hex(), gas=gas))
                for log in receipt["logs"]:
                    if log["address"] != d.basket.address or not log["topics"] or log["topics"][0] not in watched:
                        continue
                    abi = watched[log["topics"][0]]
                    event = abi["name"]
                    values = dict(get_event_data(d.w3.codec, abi, log)["args"])
                    if event == "SleeveTraded":
                        counts["fills_bought" if values["bought"] else "fills_sold"] += 1
                    if event == "Deposited" and isinstance(actor, CreditHouseholdAgent):
                        counts["household_deposits"] += 1
                        counts["household_deposit_max_gas"] = max(counts["household_deposit_max_gas"], gas)
                    write(dict(day=getattr(d.chain, "sim_day", None), event=event, args=values,
                               actor=type(actor).__name__, hash=receipt["transactionHash"].hex(), gas=gas))
                return receipt

            d.chain.send = observe
            if timed:
                opening["artifacts"]["sleeve"] = artifact_runtime(d, "AccumulationSleeve", d.accumulation_sleeve)
                opening["artifacts"]["sleeve_module"] = artifact_runtime(d, "BasketSleeveModule", d.protected_module)
            for amount in protected["opening_buck"]:
                proxy = d.chain.deploy("SimLP")
                identity.bind_as_operator(d.chain, d.reg, proxy.address, True, False)
                position_cash = amount * RAW
                funding = exec_at(d, d.simlp, d.buck, "transfer", [proxy.address, 2 * position_cash])
                exec_at(d, proxy, d.buck, "approve", [d.basket.address, 2 * position_cash])
                row = subscribe(d, proxy, position_cash)
                row.update(funding_hash=funding["transactionHash"].hex(), funded_raw=2 * position_cash)
                opening["holders"].append(row)
            opening["cash_target_raw"] = d.basket.functions.liquidityTarget().call()
            opening["cash_reserve_params"] = d.basket.functions.eq().call()[:2]
            opening["arb_flash"] = d.wheel.functions.arbFlash().call()
            if (opening["cash_target_raw"] <= 0 or opening["arb_flash"]
                    or (getattr(d, "accumulation_sleeve", None) is not None) != timed):
                raise ValueError("the deployed reserve, funded arbitrage or sleeve differs from the arm")

        def day_start(day, d, agents, ctr):
            d.chain.sim_day = day
            if day == 0:
                recorder.manifest["settings"] = dict(arm=args.arm, runtime=runtime, opening=opening,
                                                     tape_sha256=protected["source_price_digest"], overrides=overrides,
                                                     executed_tape_sha256=series_digest(protected["symbols"], prices.series),
                                                     fixture="focused-market" if args.focused else "household-economy",
                                                     source_commit=subprocess.check_output(
                                                         ["git", "rev-parse", "HEAD"], text=True).strip(),
                                                     driver_sha256=digest(Path(__file__)))
                recorder._write_manifest()
            if days < 1825 and day == 5:
                proxy = d.chain.at("SimLP", opening["holders"][1]["holder"])
                write(dict(day=day, event="laterSubscription", **subscribe(d, proxy, 500 * RAW)))
            if days < 1825 and 10 <= day <= 12 and not counts["clipped_exits"]:
                holder, other = opening["holders"]
                proxy = d.chain.at("SimLP", holder["holder"])
                shares, _ = d.basket.functions.holdings(holder["receipt_id"]).call()
                other_position = d.basket.functions.holdings(other["receipt_id"])
                other_before = other_position.call()
                subscribed_before = d.basket.functions.protectedCoreState(0).call()[0]
                receipt = exec_at(d, proxy, d.basket, "redeemShares", [holder["receipt_id"], shares // 100, 1],
                                  expect=Expect.EITHER)
                subscribed_after = d.basket.functions.protectedCoreState(0).call()[0]
                if not receipt["status"]:
                    if other_position.call() != other_before or subscribed_before != subscribed_after:
                        raise ValueError("a refused redemption changed continuing backing")
                    if day == 12:
                        raise ValueError("the guarded cash redemption was refused on all three days")
                    return
                if other_position.call() != other_before or not 0 < subscribed_after < subscribed_before:
                    raise ValueError("partial exit changed the continuing holder or failed to retire subscribed backing")
                counts["clipped_exits"] += 1
                write(dict(day=day, event="clippedExit", hash=receipt["transactionHash"].hex(),
                           gas=receipt["gasUsed"], subscribed_before=subscribed_before, subscribed_after=subscribed_after))

        def frame(flat):
            rows = flat["protected_core"]["tokens"]
            if not all(0 <= int(row["extra_units"]) <= int(row["extra_physical_units"])
                       and 0 < int(row["expected_units"]) == int(row["required_units"])
                       <= int(row["held_units"]) <= int(row["physical_units"])
                       for row in rows):
                counts["core_short_closes"] += 1
                raise ValueError(f"protected backing failed on close {flat['day']}: {rows}")
            operating = flat.get("operating_economy")
            if operating and int(operating["spending_buck"]) > 0:
                counts["operating_closes"] += 1
            household_errors.update(row["error"] for row in flat.get("octl", ()) if row.get("member") and row.get("error"))
            if flat["day"] % 20 == 0:
                recorder.manifest["settings"]["counters"] = counts
                recorder.manifest["settings"]["household_errors"] = household_errors.most_common(10)
                recorder._write_manifest()

        try:
            identity._CACHE_PATH = Path(cache) / "registry.json"
            with PyrevmAnvil(code_size_limit=CODE_SIZE_LIMIT) as backend:
                if args.focused:
                    run_focused(scenario, backend, start, day_start, frame, recorder)
                else:
                    run(scenario, backend, on_startup=start, on_day_start=day_start, on_frame=frame,
                        recorder=recorder, record_only=True)
            if recorder.days != days:
                raise ValueError(f"{recorder.days} of {days} days completed")
        except (Exception, KeyboardInterrupt) as error:
            if recorder.manifest:
                recorder.close(status="failed", error=str(error))
            else:
                GRID.replace_json(transaction_dir / f"{run_id}-failed.json", dict(error=str(error), opening=opening))
            raise
    recorder.manifest["settings"]["counters"] = counts
    recorder.manifest["settings"]["household_errors"] = household_errors.most_common(10)
    recorder.close(outputs={"transactions": str(transactions.relative_to(args.output))})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=lambda value: Path(value).resolve())
    sub = parser.add_subparsers(required=True)
    setup = sub.add_parser("plan")
    setup.add_argument("--study", type=lambda value: Path(value).resolve(), required=True)
    setup.set_defaults(operation=plan)
    arm = sub.add_parser("run")
    arm.add_argument("arm", choices=ARMS)
    arm.add_argument("--seed", type=int, choices=SEEDS, default=SEEDS[0])
    arm.add_argument("--days", type=int, default=1825, choices=range(13, 1826), metavar="13–1825")
    arm.add_argument("--focused", action="store_true", help="qualify timed fills with one funded price maker")
    arm.add_argument("--compact-households", action="store_true", help="use 16 households in a short qualification")
    arm.set_defaults(operation=replay)
    args = parser.parse_args()
    args.operation(args)


if __name__ == "__main__":
    main()
