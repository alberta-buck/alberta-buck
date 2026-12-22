"""Timeline orchestration: deploy, register agents, run days x ticks."""

from __future__ import annotations

import random

from alberta_buck.sim import identity as idmod
from alberta_buck.sim import acts as acts_mod
from alberta_buck.sim import rng as _rng_mod
from alberta_buck.sim.agents import REGISTRY, AnonymousArbAgent, MarketMakerWhale, TokenAccumulatorAgent
from alberta_buck.sim.chain import Chain
from alberta_buck.sim.deploy import deploy, REDEEMED_TOPIC
import alberta_buck.sim.rebalancer  # noqa: F401  triggers @_register
import alberta_buck.sim.direct_mint  # noqa: F401  triggers @_register
import alberta_buck.sim.director_agent  # noqa: F401  triggers @_register
# The discount-BUCK time arbs and the honest credit debtors live here.
# Registering them unconditionally lets any scenario name them: the
# module only imports repo-local helpers, so this costs nothing.
import alberta_buck.sim.equilibrium_agents as eqm  # noqa: F401  @_register
from alberta_buck.sim.direct_mint import (
    BootstrapDMAgent, DirectMintAgent, DirectMintBuckAgent,
)
from alberta_buck.sim.snapshot import Snapshotter
from alberta_buck.sim.operating_economy import OperatingEconomy, operating_settings, validate_operating_opening
from alberta_buck.sim.timeline import DAY_SECONDS, tick_timestamp
from alberta_buck.sim.wheel_revenue import WheelRevenue
from alberta_buck.sim.markout import MarkoutLedger, PoolProbe, actor_tag  # WP-1
import alberta_buck.sim.undertaking_agents  # noqa: F401  WP-2
import alberta_buck.sim.facility_agent  # noqa: F401  triggers @_register  WP-6
import alberta_buck.sim.seeder_agent  # noqa: F401  WP-8  triggers @_register
import alberta_buck.sim.pusher_agent  # noqa: F401  WP-15  @_register PusherAgent, LpExitAgent
import alberta_buck.sim.bookloader  # noqa: F401  WP-15  @_register BookLoaderAgent
import alberta_buck.sim.household_agents as households  # T15  @_register ExternalDebtRetireeAgent
from alberta_buck.sim.credit_households import HouseholdPopulationAgent
import alberta_buck.sim.basket_wheel_agent  # noqa: F401  BASKET-WHEEL  @_register BasketWheelAgent
import alberta_buck.sim.shock_agent  # noqa: F401  CONVERGENCE 7a  @_register ShockAgent

E6 = 10 ** 6


def turn_wheel(d, rounds: int = 1, max_work: int = 12, ctr=None) -> int:
    """Tick the equity basket's work wheel as the deployer, up to `rounds`
    times or until a tick finds nothing to do; return the work done."""
    from web3.logs import DISCARD
    from alberta_buck.sim.basket_machine import book_receipt, tick_receipts
    receipts = []
    try:
        tick_receipts(d, rounds=rounds, max_work=max_work, receipts=receipts)
    finally:
        if ctr is not None:
            for rc in receipts:
                book_receipt(d, rc, ctr)
    return sum(int(ev["args"]["work"]) for rc in receipts
               for ev in d.wheel.events.Ticked().process_receipt(rc, errors=DISCARD))


def settle_wheel(d, ctr=None) -> bool:
    """Tick the equity basket's work wheel as the deployer until its pending() view reads no work
    (basket_machine.settle_receipts); True when it settled within the cap."""
    from alberta_buck.sim.basket_machine import book_receipt, book_settle, settle_receipts
    receipts, settled = [], False
    try:
        _, _, settled = settle_receipts(d, receipts=receipts)
    finally:
        if ctr is not None:
            for rc in receipts:
                book_receipt(d, rc, ctr)
            book_settle(d, receipts, settled, ctr)
    return settled


def warm_start(d, anvil, scenario, whales, agents, days):
    """Age the funded economy, then allow arbitrage and scheduled reserve work at the opening prices."""
    if d.wheel is None or not whales or not d.basket.functions.totalShares().call():
        raise ValueError("startup warmup requires a funded basket, work wheel and MarketMakerWhale")
    from alberta_buck.sim.gauge import pool_state
    pools = [*d.pool_usdc, *d.pool_buck, d.pool_ub]
    if any(not pool or pool_state(d.chain, pool)[2] == 0 for pool in pools):
        raise ValueError("startup warmup requires funded TOKEN/USDC, TOKEN/BUCK and BUCK/USDC pools")

    b, buck = d.basket.functions, d.buck.functions
    fund = d.net_stack.fund.functions

    def fund_receipt_shares():
        receipt = fund.positionId().call()
        return int(b.holdings(receipt).call()[0]) if receipt else 0

    def advance(seconds):
        anvil.warp_to(d.w3.eth.get_block("latest")["timestamp"] + seconds)
        d.chain.clear_balance_cache()

    opening = d.w3.eth.get_block("latest")
    cash_before = buck.fundBalancesScaled().call()[1]
    fund_shares_before = fund_receipt_shares()
    advance(days * DAY_SECONDS)
    cash_accrued = buck.fundBalancesScaled().call()[1]
    prices = [scenario.prices.ref(i, 0) for i in range(len(d.tokens))]
    counts = {"cycleTrades": 0, "directTrades": 0, "ubTrades": 0, "day": 0, "refUsd": prices}
    commodity_arbs = (AnonymousArbAgent, TokenAccumulatorAgent)
    arbs = [agent for agent in agents if isinstance(agent, commodity_arbs)]
    work = []
    for round_index in range(3):
        for whale in whales:
            for i in range(len(d.tokens)):
                whale.snap(d, scenario, 0, i, counts)
        for agent in arbs:
            agent.act(d, scenario, 0, round_index, counts)
        work.append(turn_wheel(d, rounds=2))
        if round_index < 2:
            # Jubilee's first pass observes excess. Each later pass gets a
            # full one-day reserve half-life and fresh oracle observations.
            advance(DAY_SECONDS)
    advance(int(b.twapWindow().call()))
    closing = d.w3.eth.get_block("latest")
    return dict(days=days, start_block=opening["number"], end_block=closing["number"],
                elapsed_seconds=closing["timestamp"] - opening["timestamp"], reference_usd=prices,
                fund_cash_before_scaled=str(cash_before), fund_cash_accrued_scaled=str(cash_accrued),
                fund_cash_after_scaled=str(buck.fundBalancesScaled().call()[1]),
                fund_shares_before=str(fund_shares_before), fund_shares_after=str(fund_receipt_shares()),
                work=work, cycle_trades=counts["cycleTrades"], direct_trades=counts["directTrades"],
                share_price=int(b.sharePrice().call()))


def run(scenario, anvil, out_path=None, verbose=True, basket_impl="equity-machine",
        on_day_start=None, on_frame=None,
        controller_impl="direct", recorder=None, on_boot=None, journal=None, on_bootstrap=None,
        on_startup=None, *, record_only=False) -> dict:
    """on_boot(d): read the bootstrapped world before any daily activity.
    on_day_start(day, d, agents, ctr): a mutation window before the
    day's ticks (the sim server applies population/knob controls here).
    on_frame(frame): called with each just-captured snapshot frame (the
    sim server streams these to its clients).
    recorder: a runrecord.RunRecorder, opened here and fed every captured
    day; the caller closes it (complete or failed).
    journal: optional chain transaction journal, owned by the caller.
    on_bootstrap(d): called after agent setup, before the opening deposits.
    on_startup(d): called after seed liquidity is placed, before demurrage accrual.
    record_only: skip vector and PDF output while keeping callbacks and run records."""
    exp = getattr(scenario, "experiment", None)
    if exp is not None:
        validate_operating_opening(exp.scenario)
    from alberta_buck.sim import report
    out_path = None if record_only else report.output_path(out_path, scenario.days)
    if out_path and scenario.days >= report.FIVE_YEARS:
        report.preflight()
    w3 = anvil.w3
    chain = Chain(w3, w3.eth.accounts[0], journal=journal)
    rng = idmod.seeded_rng(scenario.seed)
    prng = random.Random(scenario.seed)
    # Agent RNG mode for this run ("" = historical Mersenne; "keyed" = the
    # language-neutral KeyedRandom streams for the JS port).  Set before any
    # agent setup; reset explicitly each run since the flag is
    # process-global (back-to-back runs in one process).
    _rng_mod.set_mode(getattr(scenario, "rng_mode", ""))

    if verbose:
        print(f"[sim] deploying '{scenario.name}' with {basket_impl} basket "
              f"({scenario.days}d x {scenario.ticks_per_day} ticks)...",
              flush=True)
    # "equity-machine" (the default) is the equity basket and its desk ("equity-ops"); every equity
    # basket runs on the basket machine (deploy activates it once the pools are seeded).
    machine = basket_impl == "equity-machine"
    d = deploy(chain, anvil, scenario, rng, basket_impl="equity-ops" if machine else basket_impl,
               controller_impl=controller_impl)

    # --- build + register the agent population ----------------------- #
    # Reset per-class counters defensively so back-to-back sim runs in
    # the same process don't accumulate stale seq numbers (the
    # bootstrap-token assignment depends on `seq < N`).
    BootstrapDMAgent._counter = 0
    DirectMintAgent._counter = 0
    DirectMintBuckAgent._counter = 0
    # Same defensiveness for the equilibrium agents, now that non-equilibrium
    # scenarios name them too (build_equilibrium resets these itself).
    eqm.FatCreditBorrowerAgent._regime_counter = 0
    eqm.SaverAgent._regime_counter = 0
    eqm.BuckCreditDebtorAgent._arrival_seq = 0
    households.ExternalDebtRetireeAgent._arrival_seq = 0
    agents, idx = [], 0
    for cls_name, n in scenario.agents.items():
        cls = REGISTRY[cls_name]
        for _ in range(n):
            a = cls(idx); idx += 1
            agents.append(a)
    for a in agents:
        a.setup(d, scenario, rng)
    whales = [a for a in agents if isinstance(a, MarketMakerWhale)]
    arbs = [a for a in agents if a not in whales]
    if verbose:
        eoa_count = sum(1 for a in agents if getattr(a, "is_eoa", True))
        public_agents = len(agents) - eoa_count
        print(f"[sim] registered {eoa_count} EOA identities "
              f"+ {public_agents} public agent contracts "
              f"({len(arbs)} arb, {len(whales)} whale); deploy done.")

    # --- pre-tick bootstrap phase ----------------------------------- #
    # Agents that need to seed on-chain state before any market activity
    # (DM agents seeding empty BuckBasket pools) run their bootstrap()
    # here, so every pool has live liquidity by tick 0.
    ctr = {"directTrades": 0, "cycleTrades": 0, "ubTrades": 0}
    if on_bootstrap is not None:
        on_bootstrap(d)
    for a in agents:
        a.bootstrap(d, scenario, ctr)
    # The equity basket places nothing itself: its wheel does, and the pools
    # are empty until it has made their first pairings.  Before tick 0 only
    # those: a pairing into an empty pool needs no market, but the rest of a
    # deposit is SOLD in capped steps, and those assume the arbitrageurs
    # re-pin the pool between them -- which they do only once the day's
    # ticks run.  (Run to rest here, the wheel sold into its own pools with
    # nobody re-pinning them, and the basket opened at half its value.)
    # Afterwards the loop turns it every tick unless a BasketWheelAgent is
    # cast to call it (and to be paid for it).
    wheel_agents = [a for a in agents if type(a).__name__ == "BasketWheelAgent"]
    builtin_wheel = d.wheel is not None and not wheel_agents
    if d.wheel is not None:
        from alberta_buck.sim.deploy import equity_arb_on
        placed = turn_wheel(d, rounds=2)
        from alberta_buck.sim.basket_machine import activate
        chosen = getattr(scenario, "experiment", None)
        if d.equity_machine and d.pair_policy is None:
            activate(d, chosen.cfg.get("machine") if chosen is not None else None,
                     turn_seconds=86_400 * max(1, getattr(scenario, "day_step", 1)) // scenario.ticks_per_day)
        equity_arb_on(d)
        if verbose:
            print(f"[sim] equity basket: the wheel made the pools' first "
                  f"pairings ({placed} steps)", flush=True)
    if verbose and ctr.get("dmEntries", 0) > 0:
        print(f"[sim] bootstrap: {ctr['dmEntries']} DM deposits seeded "
              f"basket pools before tick 0", flush=True)

    if on_startup is not None:
        on_startup(d)
    startup_days = getattr(scenario, "startup_days", 0)
    startup = warm_start(d, anvil, scenario, whales, agents, startup_days) if startup_days else None
    if startup is not None and verbose:
        print(f"[sim] startup: aged {startup_days} days, then opened at fixed commodity prices"
              f" with wheel work {startup['work']}", flush=True)

    # --- experiment: price overlay + scripted interventions ---------- #
    # When an Experiment is attached, wrap the price source so price_shock
    # interventions can overlay multipliers (the whale then re-pins pools to
    # the shocked reference), and stand up the Interventions engine over the
    # LIVE agent/arb lists (population changes mutate them in place).
    iv = None
    operating = None
    if exp is not None:
        from alberta_buck.sim.experiment import Interventions, PriceOverlay
        d.senior_liens = exp.scenario.get("senior_liens", False) in (True, "true")
        settings = operating_settings(exp.scenario,
                                      [a.pop for a in agents if isinstance(a, HouseholdPopulationAgent)])
        if settings is not None:
            operating = OperatingEconomy(settings)
        if not isinstance(scenario.prices, PriceOverlay):
            scenario.prices = PriceOverlay(scenario.prices)
        iv = Interventions(exp, d, scenario, agents, arbs, ctr, rng)
    d.interventions = iv            # a live session's operator applies its actions through it

    snap = Snapshotter(d, scenario)
    snap.meta["run"]             = {"completed": False, "days": scenario.days,
                                   "day_step": max(1, getattr(scenario, "day_step", 1)),
                                   "scenario": scenario.name, "seed": scenario.seed,
                                   "basket": basket_impl, "agents": dict(scenario.agents)}
    if exp is not None:
        # Live references: iv.applied keeps growing; every checkpoint write
        # (and the final one) embeds the up-to-date log + resolved config.
        snap.meta["experiment"] = exp.resolved()
        if iv is not None:
            snap.meta["interventions_applied"] = iv.applied
    if recorder is not None:
        recorder.open(scenario=scenario, meta=snap.meta, tokens=snap.tokens)
    # Capital baselines: computed AFTER bootstrap so the dm baseline
    # includes the bootstrap deposits (otherwise day-0 P&L would jump
    # by the bootstrap principal).
    init_val = snap.agg_value(agents, 0)
    reb_init = snap._agent_value(agents, 0, "BuckBasketRebalancerAgent")
    dm_init = snap._agent_value(
        agents, 0, ("DirectMintAgent", "DirectMintBuckAgent"))

    ts = w3.eth.get_block("latest")["timestamp"] + 10
    # `day_step` advances the calendar (and on-chain clock) more than one day
    # per iteration -- a coarse macro mode so multi-year horizons fit a bounded
    # run.  Default 1 == unchanged.  Each iteration still advances a full
    # `day_step` days of wall-clock time across its inner ticks.
    step = max(1, getattr(scenario, "day_step", 1))
    tick_secs = max(60, (86_400 * step) // scenario.ticks_per_day)
    timeline_epoch = ts + tick_secs
    tick_timestamp(timeline_epoch, 0, 0, scenario.ticks_per_day, step)
    d.household_epoch = timeline_epoch
    if on_boot is not None:
        on_boot(d)

    n_tok = len(d.tokens)
    # WP-1: the markout ledger (alberta_buck/sim/markout.py).  Every act
    # that sends a transaction is followed by a reserve diff of the basket
    # pools (+ BUCK/USDC); the deltas are booked as trades against the LP,
    # tagged by the acting agent's class, and marked out at each frame.
    # The send counter is what keeps this cheap: most acts send nothing.
    ledger = MarkoutLedger(n_pools=n_tok)
    probe = PoolProbe(d)
    sent = [0]
    # Telemetry v2 (alberta_buck/sim/acts.py): the recorder wraps the raw
    # send so every send is attributed to d.chain.actor; the counting
    # wrapper below sits on top of it.
    acts_mod.install(d.chain)
    _send = d.chain.send
    revenue = WheelRevenue(d) if d.wheel is not None and getattr(d, "buck_accounting", "") == "net" else None

    def _counting_send(*args, **kw):
        sent[0] += 1
        receipt = _send(*args, **kw)
        if revenue is not None:
            revenue.book(receipt)
        return receipt
    d.chain.send = _counting_send
    chain.send = _counting_send
    for day in range(0, scenario.days, step):
        # Scripted interventions fire first, so a price shock scheduled for
        # this day is already visible in refUsd / the whale's snap below.
        if iv is not None:
            iv.apply_due(day)
        # A population decides each morning who arrives, and adds them to these live lists.
        for a in list(agents):
            hook = getattr(a, "day_start", None)
            if hook is not None:
                hook(d, scenario, day, ctr, agents, arbs, rng)
        if iv is not None:
            iv.apply_due(day, operator=True)    # a live session's exported actions, where it took them
        if on_day_start is not None:
            on_day_start(day, d, agents, ctr)
        # Current day + reference USD prices, for the agents' realized-return
        # accounting (deposit/redeem valuation) and the throughput meter.
        ctr["day"] = day
        ctr["refUsd"] = [scenario.prices.ref(i, day) for i in range(n_tok)]
        # One market-maker intervention per day, but it updates every
        # TOKEN/USDC truth pool.  Updating only one random token let the
        # floating BUCK/USDC gauge be dominated by whichever asset was most
        # recently snapped, making TOKEN/BUCK->USD plots look cross-wired.
        # Keyed mode: the loop's own draws come from keyed hashes instead of
        # the shared Mersenne stream, so whale timing and the agents' act
        # order do not depend on how many agents exist -- cells that differ
        # only by an (inert) agent population share an identical history.
        # Historical (default) mode is untouched.
        keyed = _rng_mod.mode() == "keyed"
        if keyed:
            whale_tick = int(_rng_mod.keyed_u(scenario.seed, "whale", day)
                             * scenario.ticks_per_day)
            whale_order = sorted(range(n_tok), key=lambda i: _rng_mod.keyed_u(
                scenario.seed, "whale-order", day, i))
        else:
            whale_tick = prng.randrange(scenario.ticks_per_day)
            whale_order = list(range(n_tok))
            prng.shuffle(whale_order)
        for tick in range(scenario.ticks_per_day):
            ts = tick_timestamp(timeline_epoch, day, tick, scenario.ticks_per_day, step)
            anvil.warp_to(ts)
            d.chain.clear_balance_cache()
            d.chain.sim_day = day
            d.chain.sim_tick = tick
            if tick == whale_tick:
                for wagent in whales:
                    for whale_tok in whale_order:
                        d.chain.actor = wagent
                        try:
                            wagent.snap(d, scenario, day, whale_tok, ctr)
                        finally:
                            d.chain.actor = None
                # The forcing: the whales pinned the TOKEN/USDC pools to the external prices. The
                # wheel reaps what that opened -- its arbitrage, the basket's responses -- to
                # completion at once, before anyone else trades.
                if whales and d.wheel is not None:
                    if builtin_wheel:
                        settle_wheel(d, ctr=ctr)
                    for wa in wheel_agents:
                        d.chain.actor = wa
                        try:
                            wa.act(d, scenario, day, tick, ctr)
                        finally:
                            d.chain.actor = None
            if keyed:
                order = sorted(arbs, key=lambda a: _rng_mod.keyed_u(
                    scenario.seed, "order", day, tick, type(a).__name__,
                    a.idx))
            else:
                order = arbs[:]
                prng.shuffle(order)
            if operating is not None and tick == 0 and day >= operating.settings.start_day:
                order.append(operating)
            reserves = probe.read()
            for a in order:
                s0 = sent[0]
                d.chain.actor = a
                try:
                    if a is operating and day == operating.settings.start_day:
                        operating.setup(d, scenario, rng)
                    a.act(d, scenario, day, tick, ctr)
                finally:
                    d.chain.actor = None
                if sent[0] != s0:
                    after = probe.read()
                    tag = actor_tag(a)
                    bvib_now = None
                    for pool, db, dq, dec, fee in probe.diff(reserves, after):
                        if bvib_now is None:
                            bvib_now = probe.bvib()
                        ledger.record(day, tick, tag, pool, db, dq, dec, fee,
                                      bvib_now)
                    reserves = after
            if builtin_wheel:
                settle_wheel(d, ctr=ctr)
        try:
            chain.send(d.kctrl.functions.compute())
        except Exception:
            pass
        snap.capture(day, ctr, agents, init_val, reb_init, dm_init,
                     ledger=ledger)
        if operating is not None and day >= operating.settings.start_day:
            snap.frames[-1]["operating_economy"] = operating.frame(d, day)
            acts_mod.drain(operating)
        if revenue is not None:
            snap.frames[-1]["wheel_revenue"], snap.frames[-1]["wheel_operations"] = revenue.close_day()
        if day == 0 and startup is not None:
            snap.frames[-1]["startup"] = startup
        if recorder is not None:
            recorder.frame(snap.frames[-1], applied=iv.applied if iv is not None else ())
        if on_frame is not None:
            on_frame(snap.frames[-1])
        if revenue is not None:
            del snap.frames[-1]["wheel_operations"]
        # Incremental checkpoint: flush the vector periodically so a long run
        # killed mid-flight still yields usable partial data (and can be
        # plotted); the final write below still produces the complete vector.
        # Each write serializes every earlier frame, so the period doubles
        # (days 25, 50, 100, 200, ...): the checkpoints of a five-year run cost
        # about two final vectors in all, where every 25 days cost about 37.
        # The run record (runrecord.py) is appended daily and survives a kill.
        if out_path and day > 0 and day % 25 == 0 and (day // 25) & (day // 25 - 1) == 0:
            snap.write(out_path)
        if verbose and (day % 20 == 0 or day == scenario.days - 1):
            f = snap.frames[-1]
            errs = [abs(f["spotUsdc"][i] - f["refUsd"][i]) / max(1, f["refUsd"][i])
                    for i in range(len(d.tokens))]
            print(f"[sim] day {day:4d}  meanTrackErr={100*sum(errs)/len(errs):.2f}%"
                  f"  cycle={ctr['cycleTrades']} direct={ctr['directTrades']}",
                  flush=True)

    # The vector is written AFTER the teardown, below.  Writing it here left
    # every run's books open: the last frame carried whatever positions the
    # Bernoulli exit never happened to close -- 91 of them, 9.5M BUCK, in the
    # 730-day reverting run -- and their profit was never booked into
    # dmProfitUsd.  The teardown then force-redeemed them and released a
    # further 79k BUCK to treasury that no reader of the vector could see.
    #
    # The per-day frames stay exactly as they were, because they record
    # VOLUNTARY behaviour and a forced liquidation is a different kind of
    # event.  The teardown result goes into the vector's metadata instead, so
    # a run closes its own books without a synthetic jump in the time series.

    # --- teardown: force-redeem active DM positions, then report ----- #
    if verbose:
        print("\n[teardown] ======== Force-Redeem Active DM Positions ========")

        # Capture LP group state BEFORE the teardown redemptions
        # (each redeem collects fees and reshuffles the buck group).
        lg_pre = snap._lp_groups()
        cap_pre = dict(snap._lp_cap) if snap._lp_cap else {}

        # Pre-teardown state.  All three quantities are 6-decimal BUCK wei
        # (BUCK uses USDC-compatible decimals); divide by E6 to get whole
        # BUCK for the display.
        outstanding_pre = ctr.get("dmOutstandingBuck", 0)
        treasury_pre = ctr.get("treasuryBuck", 0)
        nav_pre = snap._basket_nav()
        print(f"[teardown] pre-state:  outstanding {outstanding_pre/E6:,.2f}  "
              f"treasury {treasury_pre/E6:,.2f}  "
              f"nav {nav_pre/E6:,.2f} BUCK")

        # Force-redeem every DM agent that entered but never exited.
        # The agent's own _exit() updates ctr (dmExits, dmOutstandingBuck,
        # treasuryBuck) by decoding the new Redeemed event shape.
        active_dm = [a for a in agents
                     if type(a).__name__ == "DirectMintAgent"
                     and getattr(a, "_entered", False)
                     and not getattr(a, "_exited", True)
                     and getattr(a, "_receipt_id", None) is not None]
        print(f"[teardown] forcing redemption of {len(active_dm)} active "
              f"DM positions...")
        forced_ok = 0
        for a in active_dm:
            try:
                a._exit(d, ctr)
                forced_ok += 1
            except Exception as e:
                print(f"  [teardown] dm-{a.idx} exit failed: {e!r}")
        print(f"[teardown] {forced_ok}/{len(active_dm)} forced "
              f"redemptions succeeded")

        # Post-teardown state.
        outstanding_post = ctr.get("dmOutstandingBuck", 0)
        treasury_post = ctr.get("treasuryBuck", 0)
        nav_post = snap._basket_nav()
        print(f"\n[teardown] post-state: outstanding {outstanding_post/E6:,.2f}  "
              f"treasury {treasury_post/E6:,.2f}  "
              f"nav {nav_post/E6:,.2f} BUCK")
        treasury_delta = treasury_post - treasury_pre
        if treasury_delta != 0:
            print(f"[teardown] teardown released "
                  f"{treasury_delta/E6:,.2f} BUCK to treasury")

        # Closed books, for readers of the vector.  `outstandingPost` is what
        # remains after every voluntary position is forced shut: it is the
        # pinned BootstrapDMAgent capital, which deposits once and never
        # exits, and it is why a run does not return to its starting state.
        snap.meta["teardown"] = {
            "forcedExits": forced_ok,
            "outstandingPre": outstanding_pre,
            "outstandingPost": outstanding_post,
            "treasuryPre": treasury_pre,
            "treasuryPost": treasury_post,
            "treasuryReleased": treasury_delta,
            "navPost": nav_post,
        }

        # End-of-sim summary: entries, exits, treasury share of NAV.
        #
        # "treasury share" = treasuryBuck / NAV.  treasuryBuck is the
        # cumulative profit BUCK retained by the basket on redemptions
        # (the "sell-high, recycle to buy-low" treasury leg).  NAV is
        # the total LP value of all basket pools, which already includes
        # the TOKEN side that the active LPs still own -- so the prior
        # formula (NAV - outstanding) / NAV was wrong: it counted every
        # active deposit's TOKEN-side principal as "treasury" simply
        # because LP value is ~2x the BUCK obligation, not because the
        # basket actually retained any profit.
        print(f"\n[teardown] Lifetime DM activity:")
        print(f"  entries:           {ctr.get('dmEntries', 0)}")
        print(f"  exits:             {ctr.get('dmExits', 0)}")
        print(f"  exit failures:     {ctr.get('dmExitFails', 0)}")
        print(f"  outstanding BUCK:  {outstanding_post/E6:,.2f}")
        print(f"  treasury BUCK:     {treasury_post/E6:,.2f}  (cumulative)")
        if nav_post > 0:
            ts_pct = 100 * treasury_post / nav_post
            print(f"  treasury share:    {ts_pct:.4f}% of NAV "
                  f"({nav_post/E6:,.2f} BUCK)")
        else:
            print(f"  treasury share:    NAV is 0 (all positions cleared)")

        # -- TOKEN/USDC pools + BUCK/USDC pool: LP group summary ----- #
        print(f"\n[teardown] LP group summary (cumulative fees / day-0 capital):")
        for g, cap0 in cap_pre.items():
            fee, _cap = lg_pre.get(g, (0, 0))
            roi = 100 * fee / cap0 if cap0 else 0
            print(f"  {g:5s}  capital ${cap0/E6:,.0f}  "
                  f"fees ${fee/E6:,.0f}  ROI {roi:+.3f}%")

    # Final write, with the teardown recorded: the run's books are closed.
    path, pdf                   = report.finish(snap, out_path)

    # --- summary ----------------------------------------------------- #
    tail = snap.frames[-30:] if len(snap.frames) >= 30 else snap.frames
    track = []
    for i in range(len(d.tokens)):
        e = sum(abs(fr["spotUsdc"][i] - fr["refUsd"][i]) / max(1, fr["refUsd"][i])
                for fr in tail) / len(tail)
        track.append(e)
    # Agents with neither an account nor a proxy (a household population's coordinator) hold no identity.
    verified = all(d.reg.functions.isVerified(a.address).call() for a in agents
                   if getattr(a, "account", None) is not None or getattr(a, "proxy", None) is not None)
    # Arb throughput vs basket fee income: validate that the DM return scale
    # is consistent with actual BUCK volume crossing the pools, not a trade
    # count.  Each routed cycle crosses ~2 TOKEN/BUCK pool hops at fee_buck,
    # so the basket's gross fee take ~ volume * 2 * fee_buck.
    cycle_vol = ctr.get("cycleVolumeUsdc", 0)
    fee_take = cycle_vol * 2 * d.fee_buck // 1_000_000   # fee_buck is in pip (1e6)
    dm_invested = ctr.get("dmTotalInvested", 0)
    # Realized return: dollar-day-weighted APR over completed deposit->redeem
    # round-trips -- profit per dollar per day, annualised.  This is the honest
    # holder ROI (USD redeemed vs USD deposited), flow-adjusted so new deposits
    # are never mistaken for gains.
    profit_usd = ctr.get("dmProfitUsd", 0)
    dollar_days = ctr.get("dmDollarDays", 0)
    realized_apr = (365.0 * profit_usd / dollar_days) if dollar_days else None
    open_basket = snap.frames[-1].get("households", {})
    summary = {
        "json": str(path),
        "pdf": str(pdf) if pdf else None,
        "days": len(snap.frames),
        "tokens": [t[0] for t in scenario.tokens],
        "track_err": track,
        "cycle_trades": ctr["cycleTrades"],
        "ub_trades": ctr["ubTrades"],
        "direct_trades": ctr["directTrades"],
        "cycle_volume_usdc": cycle_vol,
        "basket_fee_estimate": fee_take,
        "dm_total_invested": dm_invested,
        "dm_realized_apr": realized_apr,
        "dm_round_trips": ctr.get("dmRoundTrips", 0),
        "dm_profit_usd": profit_usd,
        "household_basket_at_risk": open_basket.get("basket_at_risk"),
        "household_basket_mark": open_basket.get("basket_mtm"),
        "household_basket_roi": open_basket.get("basket_roi"),
        "all_eoa_verified": verified,
        "n_agents": len(agents),
    }
    if verbose:
        print(f"\n[sim] wrote {path}")
        if pdf:
            print(f"[sim] wrote {pdf}")
        for i, t in enumerate(summary["tokens"]):
            print(f"[sim]   {t:5s} TOKEN/USDC tail tracking err {100*track[i]:.2f}%")
        print(f"[sim] BUCK-routed trades: {ctr['cycleTrades']}  "
              f"(via BUCK/USDC pool: {ctr['ubTrades']}; "
              f"attempts: {ctr.get('cycle_attempt', 0)})  "
              f"whale snaps: {ctr['directTrades']}  "
              f"all EOAs verified: {verified}")
        # Honest holder return: realized dollar-day-weighted APR over completed
        # round-trips, plus the arb throughput + implied basket fee that bounds
        # it (gross BUCK volume crossing the pools, USD-valued).
        rt = ctr.get("dmRoundTrips", 0)
        rate = f"{100*realized_apr:+.2f}% APR" if realized_apr is not None else "n/a"
        print(f"[sim] DM realized return: {rate}  "
              f"({rt} round-trips, ${profit_usd/E6:,.0f} profit on "
              f"${ctr.get('dmDollarDays',0)/E6:,.0f} dollar-days)")
        if open_basket.get("basket_at_risk"):
            roi = open_basket.get("basket_roi")
            mark = open_basket.get("basket_mtm")
            print(f"[sim] household basket: {open_basket['basket_at_risk']/E6:,.2f} BUCK at risk, "
                  f"mark {mark/E6 if mark is not None else 'n/a'}, "
                  f"return {f'{100*roi:+.2f}%' if roi is not None else 'n/a'} (open positions)")
        print(f"[sim] arb throughput: ${cycle_vol/E6:,.0f} routed  "
              f"=> basket fee ~${fee_take/E6:,.0f}")
        if ctr.get("cycle_err"):
            print(f"[sim] last cycle exec error: {ctr['cycle_err']}")
    return summary
