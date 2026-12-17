"""Configure the existing basket machine after its pools have TWAP history.

An experiment selects it with `[scenario] basket = "equity-machine"` (loop.run), and sizes it in its
`[machine]` table; deploy() installs it on every equity basket (the earlier upkeep is retired,
2026-11-20). Canonical deployment installs one machine wheel directly and
seeds independent liquidity before this setup, then agents deposit into it.
No deployed chain is migrated by this simulation helper.
"""
from __future__ import annotations

import math
import os

from alberta_buck.sim.chain import load_artifact

LOG_TICK = math.log(1.0001)
# The pair observer's timing (seconds) and rate floor, as the control lab (retired 2026-11-15) ran them.
OBSERVER = (43200, 86400, 86400, 172800, round(.0002 / LOG_TICK / 86400 * 1e18))
# The machine's own settings, at the control lab's values. An experiment's [machine] table overrides
# them world by world; the environment fills in for a scenario that carries no experiment.
DEFAULTS = {
    "interval": 1800,               # seconds between responses, and between reference samples
    "max_age": 3600,                # seconds a reference sample stays fresh
    "dt_max": None,                 # K's integration horizon, seconds; None: the world's step, or twice the interval
    "leash_bp": 3000,               # a constituent this far from its declared weight is safeguarded
    "tilt": .5,                     # how far a target leans against price: 0 not at all, 1 the most
    "lean_cap_bp": 1500,            # the most a target may lean, relative to its declared weight
    "half_life_days": 1.,           # the most a gap is released: half of what remains in this long
    "release_rate": 4.,             # a braking release, a day, on the rate's own scale
    "slack": .0025,                 # a gap this small, as a share of the book, builds no urgency
    "patience": .02,                # share of the book times days: the urgency that releases in full
    "upkeep": "BasketUpkeepFacet",  # the facet; a trial names its own (test/harness)
    "protected_core": False,
    "protected_sleeve": False,
    "rebalance_mode": "motion",     # motion, gap, or turn; the same policy and wheel
    "signal_mode": "velocity",      # BasketUpkeepSignalSizing: velocity, excursion, or both
    "signal_rate": None,            # discretionary fraction-rate/day at full strength; None: use maxRate
    "signal_excursion": .02,        # share of the book away from target at full excursion strength
    "signal_velocity": .005,       # closing daily log return at full velocity strength
    "parity_gain": 5.,              # BUCKs the book aims to hold while the BUCK is cheap, per unit of parity error, of equity
    "parity_gain_dear": 5.,         # BUCKs it aims to have let out while the BUCK is dear, likewise
    # The desk beside the basket and its outer-band policy.
    "desk_capital_usd": 400000,     # its founding grant, for each constituent
    "desk_leg_bp": 40,              # one operation's leg, of the pool
    "desk_position_bp": 1000,       # the most it holds open in one constituent
    "desk_outright_bp": 1000,       # the most of that held outright
    "desk_turnover_buck": None,     # a day's turnover budget; None: the founding grant
    "desk_floor_buck": None,        # the capital it stops at; None: a quarter of the founding grant
    "desk_enter_bp": 300,           # the parity error that starts it
    "desk_release_bp": 200,         # and the one that stops it
    "desk_gain_bp": 2500,
    "desk_cap_bp": 40,
    "desk_persist_days": 30,        # days beyond the band before it acts
    # K's reference and the parity reference price each pool in net BUCK (its TWAP price x its
    # net/gross: the Carrying BUCK a TOKEN sold into it fetches); True reads the quoted (nominal)
    # prices, the measure before 2026-11-15, for comparison (BasketVenueFacet.setNominalReference).
    "nominal_reference": False,
    # The price book's routes through USDC (BasketReference.setMarkets: the wheel's triangles). False
    # prices the direct routes only, for comparison; households then read the basket at BVIB x the
    # dollar pool's price (the book publishes no USDC value without every USDC route).
    "book_markets": True,
    # Flash arbitrage (owner, 2026-11-20): the basket borrows each cycle's BUCK leg fresh from its credit
    # line for the cycle's length (Buck.flashIssue; BasketMachineWheel.setArbFlash), not from its wallet.
    # On by default since 2026-11-21 (owner: the basket should not be BUCK-constrained in arbitrage).
    "arb_flash": True,
    "refresh_floor_bp": 9900,
    "refresh_top_bp": 9950,
    "zero_wallet_reserve": True,
    "portfolio_limits": True,
    # Protected lending facility (MiniMorpho + MorphoLendingSleeve + capped AMM sleeve).
    "lending_enabled": False,
    "lend_cap_bp": 1500,
    "idle_floor_bp": 6000,
    "amm_cap_bp": 500,
    "lending_lltv_bp": 8000,
    "lending_base_rate_bp": 200,
    "lending_slope1_bp": 800,
    "lending_slope2_bp": 5000,
    "lending_kink_bp": 8000,
    # The accumulation sleeve (AccumulationSleeve, BasketSleeveModule; upkeep
    # BasketUpkeepAccumulation): TOKEN bought with the basket's issue while it is cheap against the
    # others and sold once its recovery slows (alberta_buck.sim.basket_accumulate).
    "sleeve_neutral_days": 1095,    # EMA span of each TOKEN's mean relative log price; 0 the first price
    "sleeve_span_days": 20,         # EMA span of the gap, its velocity and acceleration
    "sleeve_warmup_days": 30,       # observations before the first trade
    "sleeve_release": "slowing",    # neutral, slowing, overshoot, trail, gradual or never
    "sleeve_turn": False,           # buy only while the decline is slowing
    "sleeve_entry": .05,            # buy while the gap is below -entry
    "sleeve_band": .05,             # the overshoot level, or the trail's distance
    "sleeve_size": 4.,              # units held, as a multiple of the core's deficit
    "sleeve_credit": .5,            # the most of the headroom the sleeve may hold
}
SLEEVE_RELEASES = ("neutral", "slowing", "overshoot", "trail", "gradual", "never")
SLEEVE_FACETS = ("BasketUpkeepAccumulation", "BasketUpkeepSignalTraceAccumulation")
ENVIRONMENT = {"interval": "SIM_MACHINE_INTERVAL", "max_age": "SIM_MACHINE_MAX_AGE", "dt_max": "SIM_MACHINE_DT_MAX",
               "leash_bp": "SIM_MACHINE_LEASH_BP", "tilt": "SIM_MACHINE_TILT", "lean_cap_bp": "SIM_MACHINE_LEAN_CAP_BP",
               "desk_capital_usd": "SIM_OPS_CAPITAL_USD", "desk_leg_bp": "SIM_OPS_LEG_BP",
               "desk_position_bp": "SIM_OPS_POSITION_BP", "desk_outright_bp": "SIM_OPS_OUTRIGHT_BP",
               "desk_turnover_buck": "SIM_OPS_TURNOVER_BUCK", "desk_floor_buck": "SIM_OPS_CAPITAL_FLOOR_BUCK",
               "desk_enter_bp": "SIM_OPS_ENTER_BP", "desk_release_bp": "SIM_OPS_RELEASE_BP",
               "desk_gain_bp": "SIM_OPS_GAIN_BP", "desk_cap_bp": "SIM_OPS_CAP_BP", "desk_persist_days": "SIM_OPS_PERSIST"}
# Responded's action: what a response did, and which of its two amounts measures it. A sale's is the
# TOKEN sold and a purchase's the TOKEN bought, in BUCK; a placement's is the BUCKs paired.
ACTIONS = {1: ("sell", "proceeds"), 2: ("buy", "buySpent"), 4: ("place", "buySpent"), 8: ("refresh", "buySpent")}
REBALANCE_MODES = ("motion", "gap", "turn")


def settings(given=None) -> dict:
    """The machine's settings: the experiment's, else the environment's, else the control lab's."""
    out = dict(DEFAULTS)
    for key, name in ENVIRONMENT.items():
        if os.environ.get(name) is not None:
            out[key] = float(os.environ[name])
    unknown = set(given or {}) - set(DEFAULTS)
    if unknown:
        raise ValueError(f"unknown [machine] settings: {sorted(unknown)}")
    out.update(given or {})
    for name, default in DEFAULTS.items():
        if not isinstance(default, bool):
            continue
        value = out[name]
        if isinstance(value, str) and value in ("true", "false"):
            out[name] = value == "true"
        elif not isinstance(value, bool):
            raise ValueError(f"machine.{name} must be true or false")
    if out["rebalance_mode"] not in REBALANCE_MODES:
        raise ValueError(f"machine.rebalance_mode must be one of {REBALANCE_MODES}")
    if out["sleeve_release"] not in SLEEVE_RELEASES:
        raise ValueError(f"machine.sleeve_release must be one of {SLEEVE_RELEASES}")
    if out["upkeep"] in SLEEVE_FACETS and out["lending_enabled"]:
        raise ValueError("the accumulation sleeve takes the basket's lending-sleeve slot")
    if out["protected_core"]:
        if out["lending_enabled"] or not out["portfolio_limits"] or out["nominal_reference"]:
            raise ValueError("protected backing requires net portfolio marks and reserved custody")
        if out["upkeep"] != DEFAULTS["upkeep"]:
            raise ValueError("protected backing has a dedicated upkeep facet")
        out["upkeep"] = "BasketProtectedCoreUpkeep"
        if "zero_wallet_reserve" not in (given or {}):
            out["zero_wallet_reserve"] = False
    elif out["protected_sleeve"]:
        raise ValueError("machine.protected_sleeve requires protected backing")
    return out


def sleeve_params(s) -> tuple:
    """AccumulationSleeve.Params from the machine settings."""
    return (int(s["sleeve_neutral_days"]), int(s["sleeve_span_days"]), int(s["sleeve_warmup_days"]),
            SLEEVE_RELEASES.index(s["sleeve_release"]), bool(s["sleeve_turn"]), round(s["sleeve_entry"] * 10**18),
            round(s["sleeve_band"] * 10**18), round(s["sleeve_size"] * 10**18), round(s["sleeve_credit"] * 10**18))


def deploy_sleeve_module(d, libraries):
    abi, code = load_artifact("BasketSleeveModule", libraries=libraries)
    return d.chain.deploy("BasketSleeveModule", abi=abi, bytecode=code)


def attach_sleeve(d, s, means=None):
    """Deploy an AccumulationSleeve for the basket's constituents and give it the lending-sleeve
    slot (nothing lent, every waiting TOKEN may still be placed). ``means`` seeds its signals."""
    basket = d.basket
    gov = basket.functions.governance().call()
    held = [basket.functions.constituents(i).call() for i in range(len(d.tokens))]
    sleeve = d.chain.deploy("AccumulationSleeve", basket.address, gov, [t.address for t in d.tokens],
                            [int(c[1]) for c in held], [int(c[9]) for c in held], sleeve_params(s))
    if means is not None:
        d.chain.send(sleeve.functions.seed([round(m * 10**18) for m in means]), sender=gov)
    d.chain.send(basket.functions.setLendingSleeve(sleeve.address, (0, 0, 10000)), sender=gov)
    d.accumulation_sleeve = sleeve
    return sleeve


def sleeve_frame(d):
    """At the daily close: the sleeve's units, value and signals, in base units and 1e18."""
    sleeve = d.accumulation_sleeve.functions
    out = {"value": str(sleeve.value().call()), "observed": sleeve.observed().call(), "tokens": []}
    for i, token in enumerate(d.tokens):
        mean, smooth, vel, acc, gap, peak, state = sleeve.signals(i).call()
        out["tokens"].append(dict(units=str(sleeve.units(token.address).call()), gap=str(gap), acc=str(acc),
                                  mean=str(mean), state=state))
    return out


def core_inventory_frame(d, idle_units, sleeve_frame=None, protected_frame=None):
    """Native TOKEN balances and estimated LP principal at the pool's spot price."""
    from alberta_buck.sim.gauge import pool_state
    from alberta_buck.sim.seeder_agent import position_amounts

    basket = d.basket.functions
    rows = []
    for i, idle in enumerate(idle_units):
        token, decimals, basket_amount, _, _, pool, lo, hi, buck_is_token0, _, _ = basket.constituents(i).call()
        liquidity = basket.liquidityOf(i).call()
        sqrt_price, *_ = pool_state(d.chain, pool)
        amounts = position_amounts(liquidity, sqrt_price, lo, hi)
        lp = amounts[1 if buck_is_token0 else 0]
        sleeve_units = sleeve_frame["tokens"][i]["units"] if sleeve_frame else "0"
        vault_units = int(protected_frame["tokens"][i]["held_units"]) if protected_frame else 0
        rows.append(dict(token=token, decimals=decimals, basket_amount_wad=str(basket_amount),
                         idle_units=str(idle), lp_units=str(lp), core_units=str(idle + lp + vault_units),
                         sleeve_units=sleeve_units))
    return rows


def protected_core_frame(d, sleeve=None):
    """Reconcile stipulated native units against custody, with the basket's actual cash and lien."""
    vault = d.basket.functions.protectedCoreVault().call()
    rows = []
    for i, (token, (decimals, weight, anchor)) in enumerate(zip(d.tokens, d.protected_recipe, strict=True)):
        subscribed, required, held = d.basket.functions.protectedCoreState(i).call()
        recipe = weight * 10**32 // anchor
        expected = (subscribed * recipe * 10**decimals + 10**36 - 1) // 10**36
        physical = token.functions.balanceOf(vault).call()
        extra = sleeve["tokens"][i]["units"] if sleeve else "0"
        extra_physical = token.functions.balanceOf(d.accumulation_sleeve.address).call() if sleeve else 0
        rows.append(dict(subscribed_raw=str(subscribed), required_units=str(required),
                         expected_units=str(expected), held_units=str(held), physical_units=str(physical),
                         extra_units=extra, extra_physical_units=str(extra_physical)))
    core_debt, overlay_debt = d.basket.functions.protectedCoreDebts().call()
    return dict(vault=vault, tokens=rows, cash_raw=str(d.buck.functions.netBalanceOf(d.basket.address).call()),
                cash_target_raw=str(d.basket.functions.liquidityTarget().call()),
                core_debt_raw=str(core_debt), overlay_debt_raw=str(overlay_debt))


def sizing(s) -> tuple:
    """PairRebalancePolicy's Sizing: a braking release on the rate's own scale, the whole capped at
    half the remaining gap each half life, and the urgency's slack and patience."""
    rate = round(math.log(2) / s["half_life_days"] * 10**18)
    return (0, round(s["release_rate"] * 10**18), 0, rate, rate, 10**18,
            round(s["slack"] * 10**18), round(s["patience"] * 10**18))


def targets_bp(d) -> list | None:
    """The weights the upkeep facet steers to (BasketUpkeepFacet._targets), in bp of the book: each
    declared weight leaned against its TOKEN's price over its reference price, shared over the book
    and held within the lean cap. Worked here from the shell's public state; None while a price is
    unavailable."""
    basket, n = d.basket, len(d.tokens)
    _, _, tilt, cap = basket.functions.response().call()
    held = [basket.functions.constituents(i).call() for i in range(n)]
    declared = [int(c[9]) for c in held]
    if not tilt:
        return declared
    leaned = []
    for i in range(n):
        try:
            price = int(basket.functions.marks(i, 0).call()[4])
        except Exception:
            return None
        anchor = int(basket.functions.referencePrice(i).call()) or int(held[i][3])
        leaned.append(declared[i] * (anchor / price) ** (tilt / 10000) if price and anchor else declared[i])
    total = sum(leaned)
    return [round(min(w * (1 + cap / 10000), max(w * (1 - cap / 10000), sum(declared) * x / total)))
            for w, x in zip(declared, leaned)]


def tick_receipts(d, *, rounds=1, max_work=12, max_scan=0, dispatch=None,
                  proxy=None, receipts=None, publications=None):
    """One bounded rotation per round; preserve each actual receipt.

    Active funded arb scans at most four slots and completes at most one
    job per transaction. Cursor progress, rather than a zero-work batch,
    determines whether the whole rotation is idle. Publication after each
    batch keeps the fund's changed single-position key usable by later jobs.
    Supplied lists retain confirmed effects if a later send is uncertain.
    """
    from web3.logs import DISCARD
    receipts = [] if receipts is None else receipts
    publications = [] if publications is None else publications
    d.last_wheel_receipts = receipts
    send = dispatch or (lambda name, args: d.chain.send(getattr(d.wheel.functions, name)(*args)))
    bounded = (getattr(d, "equity_machine", False)
               and int(d.wheel.functions.arbRouteCount().call()) > 0)
    for _ in range(rounds):
        send("rearm", [])
        slots = int(d.wheel.functions.slotCount().call())
        remaining = max(1, slots)
        cursor = int(d.wheel.functions.cursor().call())
        round_work = 0
        while remaining > 0 and round_work < max_work:
            scan = min(remaining, max_scan or 4, 4) if bounded else max_scan
            rc = send("tick", [1 if bounded else max_work - round_work, scan])
            receipts.append(rc)
            w = sum(int(ev["args"]["work"]) for ev in d.wheel.events.Ticked().process_receipt(rc, errors=DISCARD))
            round_work += w
            publication = publish_jubilee_valuation(d, proxy=proxy)
            if publication is not None:
                publications.append(publication)
            if not bounded:
                break
            next_cursor = int(d.wheel.functions.cursor().call())
            examined = (next_cursor - cursor) % slots or (slots if scan >= slots else 0)
            if examined == 0:
                break
            remaining -= min(remaining, examined)
            cursor = next_cursor
        if round_work == 0:
            break
    return receipts, publications


SETTLE_TICKS = 96   # a settle's cap: wheel ticks after one forcing (a run past it is counted)
SETTLE_SCAN = 4     # slots one settling tick may pass (each costs its due view's gas on-chain)


def settle_receipts(d, *, max_ticks=SETTLE_TICKS, dispatch=None, proxy=None, receipts=None,
                    publications=None):
    """Turn the wheel to completion: while its pending() view reads work, run the slot it names
    (the machine's tickAt; an older wheel ticks toward it, tick(1, steps + 1), at most SETTLE_SCAN
    slots a transaction) and publish the valuation after each.

    pending() is an eth_call -- no gas, no transaction -- and exact on the machine's wheel
    (CompletionMemo): a slot that ran without work is not counted again until the wheel works,
    a pool it reads trades, the basket's holdings or Buck's relief budget change, or the hour
    turns. So the wheel stops exactly when a tick would find nothing. Returns (receipts,
    publications, settled); settled is False only when max_ticks ran out first.
    """
    receipts = [] if receipts is None else receipts
    publications = [] if publications is None else publications
    d.last_wheel_receipts = receipts
    send = dispatch or (lambda name, args: d.chain.send(getattr(d.wheel.functions, name)(*args)))
    pending = d.wheel.functions.pending()
    # The machine's tickAt (owner, 2026-11-20) runs the slot pending() names and passes nothing; an
    # older wheel ticks toward it.
    direct = any(f.get("name") == "tickAt" for f in d.wheel.abi)
    count = int(d.wheel.functions.slotCount().call()) if direct else 0
    for _ in range(max_ticks):
        due, steps = pending.call()
        if not due:
            return receipts, publications, True
        if direct:
            slot = (int(d.wheel.functions.cursor().call()) + steps) % count
            receipts.append(send("tickAt", [slot]))
        else:
            # Toward the slot it names, at most SETTLE_SCAN slots a transaction: each slot the tick
            # passes evaluates its view on-chain (an arbitrage route's plan is costly), as the bounded
            # rotation does. Passing them moves the cursor; the slot named runs when it is reached.
            receipts.append(send("tick", [1, min(steps + 1, SETTLE_SCAN)]))
        publication = publish_jubilee_valuation(d, proxy=proxy)
        if publication is not None:
            publications.append(publication)
    return receipts, publications, not pending.call()[0]


def book_settle(d, receipts, settled, ctr) -> None:
    """A settle's counters: how many settles, their ticks, and any that hit the cap."""
    if ctr is None:
        return
    ctr["wh_settles"] = int(ctr.get("wh_settles", 0)) + 1
    ctr["wh_settle_ticks"] = int(ctr.get("wh_settle_ticks", 0)) + len(receipts)
    ctr["wh_settle_max"] = max(int(ctr.get("wh_settle_max", 0)), len(receipts))
    if not settled:
        ctr["wh_settle_capped"] = int(ctr.get("wh_settle_capped", 0)) + 1


def book_receipt(d, receipt, ctr) -> None:
    """Wheel-driven desk actions use the same counters as keeper actions."""
    if not getattr(d, "equity_machine", False):
        return
    from web3.logs import DISCARD
    arbs = list(d.basket.events.BasketArbitrage().process_receipt(receipt, errors=DISCARD))
    if arbs:
        # Once per authenticated receipt, including callers that reconcile a
        # known transaction. Exact signed raw amounts stay decimal strings.
        booked = getattr(d, "_booked_basket_arbs", None)
        if booked is None:
            d._booked_basket_arbs = booked = set()
        key = bytes(arbs[0]["transactionHash"])
        if key not in booked:
            for event in arbs:
                ctr["wh_arb_cycles"] = int(ctr.get("wh_arb_cycles", 0)) + 1
                for field, counter in (("cashReturn", "cash_net_raw"), ("lpReturn", "lp_net_raw"),
                                       ("lpFees", "lp_fees_raw"), ("totalReturn", "gain_net_raw")):
                    name = f"wh_arb_{counter}"
                    ctr[name] = str(int(ctr.get(name, 0)) + int(event["args"][field]))
            booked.add(key)
    if d.desk is not None:
        for event in d.desk.events.MonetaryOperation().process_receipt(receipt, errors=DISCARD):
            quadrant = int(event["args"]["quadrant"])
            ctr["mkOps"] = ctr.get("mkOps", 0) + 1
            key = f"mkQ{quadrant}"
            ctr[key] = ctr.get(key, 0) + 1
            key = f"dk_q{quadrant}"
            ctr[key] = ctr.get(key, 0) + int(event["args"]["buckMoved"])
    for event in d.basket.events.Responded().process_receipt(receipt, errors=DISCARD):
        action = int(event["args"]["action"])
        key = f"wh_eq_response_{action}_n"
        ctr[key] = ctr.get(key, 0) + 1
        if action in ACTIONS:
            name, amount = ACTIONS[action]
            if action == 8:
                pool = int(event["args"]["buy"])
                key = f"wh_eq_refresh_{pool}_n"
                ctr[key] = ctr.get(key, 0) + 1
            ctr[f"wh_eq_{name}"] = ctr.get(f"wh_eq_{name}", 0) + int(event["args"][amount])
            ctr[f"wh_eq_{name}_n"] = ctr.get(f"wh_eq_{name}_n", 0) + 1


def lending_frame(d):
    """At the daily close: native TOKEN amounts and BUCK buffer amounts, in base units."""
    b = d.basket.functions
    inventory = [dict(zip(("idle", "lent", "recoverable", "amm"), map(str, b.constituentInventory(i).call()),
                          strict=True)) for i in range(len(d.tokens))]
    buffer = dict(zip(("cash", "target", "debt", "limit"), map(str, b.creditBuffer().call()), strict=True))
    return {"inventory": inventory, "buffer": buffer}


def _wire_lending(d, s, twap_window: int) -> None:
    """Deploy MiniMorpho, KinkIrm, per-constituent TwapOracleAdapters, and MorphoLendingSleeve,
    register all constituent TOKEN/BUCK markets, and attach the sleeve to the basket."""
    from alberta_buck.sim import identity as idmod

    chain, gov, basket, buck = d.chain, d.gov, d.basket, d.buck
    morpho = chain.deploy("MiniMorpho")
    idmod.bind_as_operator(chain, d.reg, morpho.address, True, True)
    irm = chain.deploy(
        "KinkIrm",
        int(s["lending_base_rate_bp"]) * 10**14,
        int(s["lending_slope1_bp"]) * 10**14,
        int(s["lending_slope2_bp"]) * 10**14,
        int(s["lending_kink_bp"]) * 10**14,
    )
    sleeve = chain.deploy("MorphoLendingSleeve", morpho.address, basket.address, gov)
    lltv = int(s["lending_lltv_bp"]) * 10**14
    oracles, markets = [], []
    for i, token in enumerate(d.tokens):
        pool_addr = d.pool_buck[i]
        buck_is_token0 = int(buck.address, 16) < int(token.address, 16)
        oracle = chain.deploy("TwapOracleAdapter", pool_addr, buck_is_token0, int(twap_window))
        mp = (token.address, buck.address, oracle.address, irm.address, lltv)
        chain.send(morpho.functions.createMarket(mp))
        chain.send(sleeve.functions.registerMarket(mp), sender=gov)
        oracles.append(oracle)
        markets.append(mp)
    chain.send(
        basket.functions.setLendingSleeve(
            sleeve.address,
            (int(s["lend_cap_bp"]), int(s["idle_floor_bp"]), int(s["amm_cap_bp"])),
        ),
        sender=gov,
    )
    d.lending_morpho = morpho
    d.lending_irm = irm
    d.lending_sleeve = sleeve
    d.lending_oracles = oracles
    d.lending_markets = markets


def activate(d, given=None, turn_seconds=0) -> None:
    """Put the machine in place. `turn_seconds` is the world's own step: the time between two
    turns of its wheel, which K must be able to integrate over."""
    if not d.equity_machine:
        return
    if d.pair_policy is not None:
        raise ValueError("basket machine is already configured")
    s = settings(given)
    chain, gov, basket, wheel = d.chain, d.gov, d.basket, d.wheel
    pool_abi, _ = load_artifact("UniswapV3Pool")
    for pool in d.pool_buck:
        pc = d.w3.eth.contract(address=pool, abi=pool_abi)
        if pc.functions.liquidity().call() == 0:
            raise ValueError("basket machine requires seeded TOKEN/BUCK pools before activation")
    # The shared bootstrap uses initialized prices to create the first LPs.
    # User trading starts only after the full observation window exists.
    window = int(basket.functions.twapWindow().call())
    d.anvil.warp_to(d.w3.eth.get_block("latest")["timestamp"] + window + 1)
    # The price book first: the venue hands K its sample while it is fresh. It prices the routes
    # through USDC from the wheel's arbitrage triangles (widened again once they are set,
    # deploy.equity_arb_on).
    interval = int(s["interval"])
    signals = chain.deploy("BasketReference", basket.address, interval, int(s["max_age"]), 500)
    if s.get("book_markets", True):
        chain.send(signals.functions.setMarkets(wheel.address), sender=gov)
    if s.get("arb_flash"):
        chain.send(wheel.functions.setArbFlash(True), sender=gov)
    venue_name = "ProtectedBasketVenueFacet" if s["protected_core"] else "BasketVenueFacet"
    links = d.net_basket.libraries if getattr(d, "net_basket", None) is not None else {}
    if s["protected_core"]:
        venue_abi, venue_code = load_artifact(venue_name, libraries=links)
        venue = chain.deploy(venue_name, signals.address, abi=venue_abi, bytecode=venue_code)
    else:
        venue = chain.deploy(venue_name, signals.address)
    # Both quote routes inform the pair observer. The policy's reference is each
    # constituent's declared price, never a live one.
    observer = chain.deploy("PairSignals", [t.address for t in d.tokens], [d.buck.address, d.usdc.address],
                            [*d.pool_buck, *d.pool_usdc], *OBSERVER)
    reference = [round(math.log(int(basket.functions.constituents(i).call()[3]) / 10**6) / LOG_TICK * 10**18)
                 for i in range(len(d.tokens))]
    policy_sizing = sizing(s)
    policy = chain.deploy("PairRebalancePolicy", observer.address, basket.address, reference, policy_sizing)
    chain.send(policy.functions.setSignalMode(REBALANCE_MODES.index(s["rebalance_mode"])), sender=gov)
    # A facet's constructor names what it needs; a trial may need more than the policy.
    wanted = next((e["inputs"] for e in load_artifact(s["upkeep"])[0] if e.get("type") == "constructor"), [])
    given_to = {"policy": policy.address, "parity_": signals.address, "parityGain_": round(s["parity_gain"] * 10**18),
                "parityGainDear_": round(s["parity_gain_dear"] * 10**18)}
    sleeved = s["upkeep"] in SLEEVE_FACETS or s["protected_sleeve"]
    if s["upkeep"] == "BasketUpkeepSignalSizing":
        modes = ("velocity", "excursion", "both")
        if s["signal_mode"] not in modes:
            raise ValueError(f"machine.signal_mode must be one of {modes}")
        rate = policy_sizing[4] if s["signal_rate"] is None else round(s["signal_rate"] * 10**18)
        if not 0 <= rate <= policy_sizing[4]:
            raise ValueError("machine.signal_rate must be between zero and the rate set by machine.half_life_days")
        excursion = round(s["signal_excursion"] * 10**18)
        velocity = round(s["signal_velocity"] * 10**18)
        if excursion <= 0 or velocity <= 0:
            raise ValueError("machine.signal_excursion and machine.signal_velocity must be positive")
        given_to.update(signalMode_=modes.index(s["signal_mode"]), signalRate_=rate,
                        signalExcursion_=excursion, signalVelocity_=velocity)
    # Study treatments replace the upkeep facet after warmup. Keep the
    # activated world's link addresses available for those deployments too.
    rebalance_math = chain.deploy("BasketRebalanceMath")
    links["src/basket/BasketRebalanceMath.sol:BasketRebalanceMath"] = rebalance_math.address
    d.upkeep_libraries = links
    module = deploy_sleeve_module(d, links) if sleeved else None
    if sleeved or s["protected_core"]:
        given_to["module_"] = module.address if module else "0x" + "0" * 40
    abi, bytecode = load_artifact(s["upkeep"], libraries=links)
    response = chain.deploy(s["upkeep"], *(given_to[i["name"]] for i in wanted), abi=abi, bytecode=bytecode)
    # Preserve an explicitly configured integration horizon. The otherwise
    # unlimited default must not integrate a recovered observation over an
    # arbitrarily long outage; but it must cover the time between two turns,
    # or K integrates only a part of every step.
    dt_max = s["dt_max"]
    if dt_max is not None or int(d.kctrl.functions.dTMax().call()) == 2**256 - 1:
        horizon = (int(dt_max) if dt_max is not None
                   else max(2 * interval, int(d.kctrl.functions.dT().call()), int(turn_seconds)))
        chain.send(d.kctrl.functions.setDTMax(horizon), sender=gov)
    chain.send(basket.functions.setVenue(venue.address), sender=gov)
    if s.get("nominal_reference"):
        shell_venue = d.w3.eth.contract(address=basket.address, abi=venue.abi)    # through the shell's fallback
        chain.send(shell_venue.functions.setNominalReference(True), sender=gov)
    chain.send(basket.functions.setEquityWheel(response.address), sender=gov)
    if getattr(d, "net_stack", None) is not None:
        from alberta_buck.sim import identity as idmod
        operator = chain.deployer
        chain.send(basket.functions.authorizeIdentityBinding(
            d.reg.address, operator, d.reg.functions.pkOf(operator).call(),
            d.reg.functions.ciphertextOf(operator).call()), sender=gov)
        idmod.bind_as_operator(chain, d.reg, basket.address, True, True)
        chain.send(d.buck.functions.setApprovedCarryingIssuer(basket.address, True), sender=gov)
    # The upkeep facet is written for a credit marked net: K bounds the BUCKs let out, not those held.
    chain.send(basket.functions.setNetMark(True), sender=gov)
    if getattr(d, "net_stack", None) is not None:
        chain.send(basket.functions.openCredit(d.credit.address, 10**23), sender=gov)
    chain.send(basket.functions.setResponse((int(s["leash_bp"]), interval, round(s["tilt"] * 10000),
                                             int(s["lean_cap_bp"]))), sender=gov)
    if (s["refresh_floor_bp"], s["refresh_top_bp"]) != (9900, 9950):
        chain.send(basket.functions.setRefreshBand(s["refresh_floor_bp"], s["refresh_top_bp"]), sender=gov)
    if s["portfolio_limits"]:
        chain.send(basket.functions.setPortfolioLimits(True), sender=gov)
    if s["zero_wallet_reserve"]:
        params = list(basket.functions.eq().call())
        params[:2] = [0, 0]  # floorBp and flowZx100 together determine the reserve
        chain.send(basket.functions.setEquityParams(tuple(params)), sender=gov)
    if s["protected_core"]:
        core_abi, _ = load_artifact("BasketProtectedCoreFacet")
        shell_venue = d.w3.eth.contract(address=basket.address, abi=core_abi)
        chain.send(shell_venue.functions.enableProtectedCore(), sender=gov)
        d.protected_core = True
        constituents = [basket.functions.constituents(i).call() for i in range(len(d.tokens))]
        d.protected_recipe = [(c[1], c[9], c[3]) for c in constituents]
        d.protected_module = module
    if s.get("lending_enabled"):
        _wire_lending(d, s, window)
    if sleeved:
        attach_sleeve(d, s)
    chain.send(wheel.functions.setController(d.kctrl.address), sender=gov)
    d.venue, d.signals, d.pair_signals, d.pair_policy = venue, signals, observer, policy
    d.equity_upkeep = response
    source = signals
    if d.desk is not None:
        # Configuration of the replacement is independent of which legacy
        # advisory director was selected for the comparison bootstrap.
        desk = d.desk
        chain.send(desk.functions.mirrorConstituents(), sender=gov)
        capital = int(s["desk_capital_usd"])
        if d.desk_grant is None:
            d.desk_grant = []
            for i, token in enumerate(d.tokens):
                initial_price = int(basket.functions.constituents(i).call()[3])
                amount = capital * 10**6 * 10**d.dec[i] // initial_price
                if amount:
                    chain.send(token.functions.mint(gov, amount))
                    chain.send(token.functions.approve(desk.address, amount), sender=gov)
                    chain.send(desk.functions.capitalizeMonetary(i, amount), sender=gov)
                d.desk_grant.append(amount)
        chain.send(desk.functions.setOpsParams((int(s["desk_leg_bp"]), int(s["desk_position_bp"]),
                                                int(s["desk_outright_bp"]), True)), sender=gov)
        initial_capital = capital * len(d.tokens)
        turnover = initial_capital if s["desk_turnover_buck"] is None else int(s["desk_turnover_buck"])
        floor = initial_capital // 4 if s["desk_floor_buck"] is None else int(s["desk_floor_buck"])
        chain.send(desk.functions.setRiskBudget(turnover * 10**6, floor * 10**6, 500), sender=gov)
        desk_policy = chain.deploy("OuterBandDeskPolicy", signals.address, int(s["desk_enter_bp"]),
                                   int(s["desk_release_bp"]), int(s["desk_gain_bp"]), int(s["desk_cap_bp"]),
                                   int(s["desk_persist_days"]))
        chain.send(d.desk.functions.setVenue(venue.address), sender=gov)
        chain.send(d.desk.functions.setMonetaryDirector(desk_policy.address), sender=gov)
        chain.send(d.desk.functions.setExecutionGuard(desk_policy.address), sender=gov)
        chain.send(wheel.functions.setOps(d.desk.address, desk_policy.address), sender=gov)
        d.monetary_policy = source = desk_policy
    chain.send(wheel.functions.setSample(source.address), sender=gov)
    chain.send(source.functions.observe())
    if not signals.functions.fresh().call():
        raise ValueError("basket machine could not publish a valid initial observation")
    # Include the new event ABI; the shell still wins duplicate selectors.
    abi, _ = load_artifact("BasketUpkeepFacet")
    if s["protected_core"]:
        abi = [*abi, *venue.abi, *response.abi, *core_abi, *(module.abi if module else [])]
    union = list(basket.abi)
    keys = {(e.get("type"), e.get("name"), tuple(i.get("type") for i in e.get("inputs", []))) for e in union}
    for entry in abi:
        key = (entry.get("type"), entry.get("name"), tuple(i.get("type") for i in entry.get("inputs", [])))
        if key not in keys:
            union.append(entry)
            keys.add(key)
    d.basket = d.w3.eth.contract(address=basket.address, abi=union)
    chain.clear_balance_cache()


def publish_jubilee_valuation(d, proxy=None):
    """Publish the existing fund source after normal keeper work.

    Pre: canonical wheel/fund wiring. Post: only valuation metadata changes;
    no work/reward or monetary action is added. Guarded price refusal leaves
    the prior publication in place and remains observable through fund quotes.
    Reporting itself never calls this mutating entry point.
    """
    if getattr(d, "buck_accounting", "") != "net" or d.wheel is None:
        return None
    from alberta_buck.sim.chain import Expect
    fn = d.wheel.functions.refreshValuation()
    if proxy is not None:
        fn = proxy.functions.exec(d.wheel.address, d.wheel.encode_abi("refreshValuation", args=[]))
    return d.chain.send(fn, expect=Expect.EITHER)
