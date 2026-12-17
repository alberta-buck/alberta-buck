"""Replacement wiring on the EVM, with the simulator's real agents/pools."""
from contextlib import contextmanager
from dataclasses import replace
import math

import pytest

pytest.importorskip("web3")
pytest.importorskip("pyrevm")

from alberta_buck.sim import basket_machine
from alberta_buck.sim.chain import load_artifact
from alberta_buck.sim import experiment as expmod
from alberta_buck.sim.loop import run
from alberta_buck.sim.pyrevm_backend import PyrevmAnvil
from alberta_buck.sim.scenario import ROUTING, Scenario, keep_tokens


@contextmanager
def simulated(tmp_path, basket_impl, machine=None, days=2):
    scenario = replace(ROUTING, days=days, ticks_per_day=4)
    if machine is not None:
        scenario.experiment = expmod.load(None, sets=[f"machine.{key}={value}" for key, value in machine.items()])
    frames, deployment = [], []
    with PyrevmAnvil() as evm:
        run(scenario, evm, out_path=str(tmp_path / "machine.json"), verbose=False,
            basket_impl=basket_impl, on_frame=frames.append,
            on_day_start=lambda day, d, agents, ctr: deployment.append(d))
        yield deployment[-1], frames


def assert_response_wheel(d):
    """The machine's wheel is BasketMachineWheel: response components only (no responseMode switch)."""
    assert "setResponseMode" not in {item.get("name") for item in d.wheel.abi}
    assert d.wheel.functions.equityBasket().call() == d.basket.address


def test_replacement_publishes_and_runs_through_the_simulator(monkeypatch, tmp_path):
    with simulated(tmp_path, "equity-ops") as (d, frames):
        assert_response_wheel(d)
        assert d.wheel.functions.opsBasket().call() == d.desk.address
        assert d.wheel.functions.sampleSource().call() == d.monetary_policy.address
        assert d.desk.functions.executionGuard().call() == d.monetary_policy.address
        assert d.kctrl.functions.dTMax().call() == 21600           # the world's step: four ticks a day
        assert len(frames) == 2
        assert all(frame["eq_signal_fresh"] for frame in frames)
        assert all(sum(frame["eq_w"]) == 10000 for frame in frames)
        assert frames[-1]["desk_budget"] <= frames[0]["desk_budget"]
        assert frames[-1]["eq_equity"] > 0


def test_an_experiment_selects_and_sizes_the_machine(tmp_path):
    # Four days: on the canonical (net) Buck no TOKEN waits to be placed in this world, so the
    # facet's first booked responses are the leash's sells and buys, from the third day.
    with simulated(tmp_path, "equity-machine", {"tilt": .25, "lean_cap_bp": 1000, "interval": 900},
                   days=4) as (d, frames):
        assert d.equity_machine and d.basket_impl == "equity-ops"
        assert_response_wheel(d)
        assert tuple(d.basket.functions.response().call()) == (3000, 900, 2500, 1000)
        assert d.kctrl.functions.dTMax().call() == 21600
        last = frames[-1]
        assert last["eq_signal_fresh"] and last["desk_side"] in (-1, 0, 1) and last["desk_over_days"] >= 0
        # The targets the frame reports are the facet's: they share the book, within the lean cap.
        assert abs(sum(last["eq_lean"]) - 10000) <= len(last["eq_lean"])
        assert all(abs(lean - declared) <= declared * 1000 // 10000 + 1
                   for lean, declared in zip(last["eq_lean"], last["eq_decl"]))
        assert last["eq_lean"] == basket_machine.targets_bp(d)
        # Each response is booked by what it did, with the BUCKs it moved.
        booked = {k: v for k, v in last.items() if k.startswith("wh_eq_") and "response" not in k}
        names = {name for name, _ in basket_machine.ACTIONS.values()}
        assert any(last.get(f"wh_eq_{name}_n", 0) > 0 for name in names), booked
        assert all(last.get(f"wh_eq_{name}", 0) > 0 for name in names if last.get(f"wh_eq_{name}_n", 0))
        # The credit is marked net: every TOKEN is paired, and the line is still there.
        assert d.basket.functions.netMark().call()
        assert last["eq_lien"] > 0 and last["eq_held_buck"] > 0 and last["eq_liquidity"] > 0
        assert abs(last["eq_lien"] - last["eq_held_buck"]) < last["eq_equity"] // 2


def _twap_tick(pool, window):
    """A V3 pool's mean tick over the window, rounded toward minus infinity (OracleLibrary.consult)."""
    cumulatives = pool.functions.observe([window, 0]).call()[0]
    return (cumulatives[1] - cumulatives[0]) // window


def _quote(tick, amount, base, quote):
    """`amount` of `base` in `quote` at the tick (getQuoteAtTick, in floating point)."""
    price = 1.0001 ** tick                      # token1 per token0
    return amount * price if int(base, 16) < int(quote, 16) else amount / price


def test_the_price_book_takes_each_tokens_best_net_route_and_k_reads_it(tmp_path):
    # Owner, 2026-11-15: a TOKEN is worth what selling it fetches in net BUCK by the best route --
    # into its own pool at that pool's net / gross, or for USDC and the USDC into the dollar pool at
    # the dollar pool's. Recomputed here from the pools, against the book's live reading.
    with simulated(tmp_path, "equity-machine", days=3) as (d, frames):
        book = d.signals
        assert book.functions.markets().call() == d.wheel.address
        assert d.wheel.functions.triangleCount().call() == len(d.tokens), "the routes through USDC"
        window = int(d.basket.functions.twapWindow().call())
        pool_abi, _ = load_artifact("UniswapV3Pool")
        pool = lambda a: d.w3.eth.contract(address=a, abi=pool_abi)
        ratio = lambda a: (lambda g, n: n / g if g else 1.)(*d.buck.functions.accountBalancesScaled(a).call())
        buck, usdc = d.buck.address, d.usdc.address
        dollar = _twap_tick(pool(d.pool_ub), window)
        twap, _spot, value_usdc, bid, ask, bids = book.functions.prices().call()
        routes = []
        for i, token in enumerate(d.tokens):
            unit = 10 ** d.dec[i]
            p_b = _quote(_twap_tick(pool(d.pool_buck[i]), window), unit, token.address, buck)
            p_u = _quote(_twap_tick(pool(d.pool_usdc[i]), window), unit, token.address, usdc)
            direct = p_b * ratio(d.pool_buck[i])
            via = _quote(dollar, p_u, usdc, buck) * ratio(d.pool_ub)
            got_buck, got_usdc, via_usdc, via_buck = bids[i]
            assert got_buck == pytest.approx(max(direct, via), rel=1e-5), d.tokens[i]
            assert via_usdc == (via > direct) or abs(via - direct) < direct * 1e-5
            assert got_usdc == pytest.approx(max(p_u, _quote(dollar, p_b, buck, usdc)), rel=1e-5)
            routes.append(via_usdc)
        assert value_usdc > 0 and bid > 0 and ask >= bid
        assert ask == pytest.approx(bid / ratio(d.pool_ub), rel=1e-5), "a bought BUCK arrives hollow"
        # K reads the book's sample while it is fresh; the frames record it.
        assert book.functions.fresh().call()
        assert d.basket.functions.basketValueInBuck().call() == book.functions.rawValue().call()
        assert frames[-1]["basketVal"] == frames[-1]["eq_signal_raw"]
        assert frames[-1]["eq_book_usdc"] > 0 and len(frames[-1]["eq_book_bids"]) == len(d.tokens)
        # The pair observer's BUCK route is net of each pool's carry (finding 3), and both routes publish
        # within its per-venue read budget.
        assert d.pair_signals.functions.carryMask().call() == 1
        assert d.pair_signals.functions.availableMask().call() == 3


def test_the_book_without_markets_prices_direct_routes_only(tmp_path):
    # The comparison arm (comparisons/book.toml): no routes through USDC, so no USDC value either;
    # K still reads the book's (direct, net) sample.
    with simulated(tmp_path, "equity-machine", {"book_markets": False}, days=2) as (d, frames):
        book = d.signals.functions
        assert int(book.markets().call(), 16) == 0
        assert book.valueUsdc().call() == 0 and book.buckBid().call() == 0
        assert not any(b[2] for b in (book.bids(i).call() for i in range(len(d.tokens))))
        assert book.fresh().call() and d.basket.functions.basketValueInBuck().call() == book.rawValue().call()


def test_machine_settings_are_the_experiments_then_the_environments_then_the_labs(monkeypatch):
    half = round(math.log(2) * 10**18)
    assert basket_machine.sizing(basket_machine.settings()) == (0, 4 * 10**18, 0, half, half, 10**18, 25 * 10**14, 2 * 10**16)
    assert basket_machine.sizing(basket_machine.settings({"half_life_days": .5}))[3] == round(math.log(2) * 2 * 10**18)
    monkeypatch.setenv("SIM_MACHINE_TILT", "1")
    monkeypatch.setenv("SIM_OPS_PERSIST", "7")
    assert basket_machine.settings()["tilt"] == 1 and basket_machine.settings()["desk_persist_days"] == 7
    assert basket_machine.settings({"tilt": .25})["tilt"] == .25
    with pytest.raises(ValueError, match="unknown"):
        basket_machine.settings({"tilte": .25})


def test_protected_machine_cli_booleans_select_the_requested_arm():
    experiment = expmod.load(None, sets=["machine.protected_core=true", "machine.zero_wallet_reserve=false",
                                        "machine.arb_flash=false", "machine.protected_sleeve=false"])
    machine = basket_machine.settings(experiment.cfg["machine"])
    assert machine["protected_core"] is True
    assert machine["upkeep"] == "BasketProtectedCoreUpkeep"
    assert machine["zero_wallet_reserve"] is False
    assert machine["arb_flash"] is False
    assert machine["protected_sleeve"] is False


@pytest.mark.parametrize("value", ["off", "0", "[]"])
def test_protected_machine_cli_rejects_invalid_boolean_values(value):
    experiment = expmod.load(None, sets=["machine.protected_core=true", f"machine.zero_wallet_reserve={value}"])
    with pytest.raises(ValueError, match=r"machine\.zero_wallet_reserve must be true or false"):
        basket_machine.settings(experiment.cfg["machine"])


def test_a_scenario_narrowed_to_fewer_tokens_shares_the_departed_weight():
    files = ["paxg.csv", "cbbtc.csv", "aoil.csv", "paxg.csv", "aoil.csv", "cbbtc.csv"]
    six = Scenario(name="six", csv_files=files, agents={"TokenAccumulatorAgent": 6, "MarketMakerWhale": 1},
                   tokens=[("LABR", "", 18, 2400), ("CNST", "", 18, 2200), ("FOOD", "", 18, 2000),
                           ("NRGC", "", 18, 2000), ("PAXG", "", 18, 800), ("cbBTC", "", 8, 600)])
    five = keep_tokens(six, ["PAXG", "LABR", "CNST", "FOOD", "NRGC"])
    assert [(t[0], t[3]) for t in five.tokens] == [("LABR", 2553), ("CNST", 2340), ("FOOD", 2128), ("NRGC", 2128),
                                                   ("PAXG", 851)]
    assert five.csv_files == files[:5] and five.agents == {"TokenAccumulatorAgent": 5, "MarketMakerWhale": 1}
    with pytest.raises(ValueError, match="scenario.tokens"):
        keep_tokens(five, ["WETH"])


def test_the_accumulation_sleeve_buys_with_issue_and_counts_in_the_basket(tmp_path):
    # A fixed mean and no entry band: from the second plan whichever TOKEN fell against the others
    # is bought with the basket's issue into the sleeve, outside the book. No parity lean, so
    # nothing but the sleeve's netting decides whether the book trades.
    machine = {"upkeep": "BasketUpkeepAccumulation", "sleeve_neutral_days": 0, "sleeve_warmup_days": 1,
               "sleeve_entry": 0., "sleeve_size": 4., "sleeve_credit": .2, "sleeve_release": "never",
               "parity_gain": 0., "parity_gain_dear": 0.}
    with simulated(tmp_path, "equity-machine", machine, days=6) as (d, frames):
        sleeve = d.accumulation_sleeve
        assert d.basket.functions.lendingSleeve().call() == sleeve.address
        assert d.equity_upkeep.functions.sleeveModule().call() != "0x" + "00" * 20
        # A failed step reverts its plan, so the count of observations shows every day's step ran.
        assert frames[-1]["basket_sleeve"]["observed"] >= 4  # responses run from the third day
        held = [int(t["units"]) for t in frames[-1]["basket_sleeve"]["tokens"]]
        assert any(held)
        assert sleeve.functions.value().call() > 0
        # The units are the sleeve's, never the basket's wallet, and the basket counts them.
        for i, token in enumerate(d.tokens):
            assert token.functions.balanceOf(sleeve.address).call() == held[i]
            assert d.basket.functions.constituentInventory(i).call()[1] == held[i]
            stock = frames[-1]["eq_native_inventory"][i]
            assert stock["token"] == token.address and int(stock["sleeve_units"]) == held[i]
            assert int(stock["core_units"]) == int(stock["idle_units"]) + int(stock["lp_units"])
            assert 0 <= int(stock["lp_units"]) <= token.functions.balanceOf(d.pool_buck[i]).call()
        # The sleeve's principal is netted out of the book's issue: the book never sells to pay for it.
        assert not frames[-1].get("wh_eq_sell_n")
        assert frames[-1]["eq_lien"] > frames[1]["eq_lien"]
