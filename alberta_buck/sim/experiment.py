"""Experiment harness -- declarative initial conditions + scripted mid-run
interventions for the equilibrium simulation.

An experiment is a TOML file with four sections (all optional -- defaults
reproduce the standard macro run):

    name = "baseline-5yr"
    notes = "free text, recorded into the vector"

    [scenario]            # window + cadence + population
    years = 5.0           # or start = "2020-07-01" / end = "2025-06-30"
    ticks_per_day = 1
    day_step = 10
    startup_days = 7      # optional pre-measurement demurrage accrual, with opening prices held fixed
    seed = 0xA1BC
    [scenario.agents]     # count overrides, merged over the defaults
    FatCreditBorrowerAgent = 5

    [deploy]              # controller + pool-depth initial conditions
    k0 = 0.75             # the target K the integrator leaks back to
    leak_days = 365.0     # the integrator's leak time constant (0 = none)
    kmax = 0.9            # rails [0.1, 0.9] (owner, 2026-11-21); 1/(1-KMAX) = 10x at most
    tau_i_days = 90.0     # integral time (with dk_rail/e_max -> Ki)

    [agents.SaverAgent]   # per-class knob overrides for agent setup():
    base_rate_k = [300, 700]   # [lo, hi] -> seeded draw; scalar -> constant

    [[interventions]]     # day-indexed scripted actions (see Interventions)
    day = 600
    action = "retune"
    tau_i_days = 45.0

The RESOLVED experiment (defaults <- file <- --set overrides) plus the
applied-intervention log are embedded in the output vector, so every run is
self-describing and reproducible.

Intervention actions (the four surfaces):

  controller/governance:
    retune      {kp,ki,kd real-gain floats | dk_rail,e_max,tau_i_days,kp_frac}
                bumpless gain change (integrator re-derived, no output step)
    set_gains   same params, RAW setGains (output may step)  -- contrast case
    set_rails   {kmin,kmax}      floats; live K clamped into the new rails
    set_k0      {k0}             bumpless feed-forward move
    set_dt      {seconds}        PID pacing
    set_dtmax   {days}           integration-step clamp

  agent knobs:
    set_knob    {cls, idx="all"|int|list, knob, value|scale}
                per-class ordinal idx (0-based creation order)
    fund        {cls, idx, usdc_m}    mint USDC to proxies (+bump budget)

  exogenous shocks:
    price_shock  {token, mult[, from_day, until_day]}
                 multiplies the CSV reference from from_day (default: the
                 scheduled day) on; until_day (exclusive) lifts it again,
                 absent = permanent (whale re-pins pools to the shocked ref)
    uptake_shock {idx="all"|..., mag}        borrowers: +mag adoption step

  population:
    add_agents    {cls, n}                   construct + setup mid-run
    remove_agents {cls, idx, mode="wind_down"|"hard"}
                  wind_down: util_target -> 0 (retires via the normal loop)
                  hard: stops acting (positions freeze where they stand)

  the household economy (doc/review/household-economy-plan.org):
    arm_shock      {side="buy"|"sell", usd, days}   a ShockAgent's one-leg pressure
    set_population {debtor_rate|saver_rate|investor_rate|rate_scale, gain,
                    apr_shift, income_scale[, days], exit_now}
                   rates from today; external mortgage rates move for arrivals and
                   present debtors; incomes scale (for `days`, else for good); a
                   fraction of present investors withdraw now
    add_household  {role="debtor"|"saver"|"investor", settings={...}}
                   one household arrives now with these settings over the population's
                   (a scalar pins a setting, [lo, hi] or {mean, sd, lo, hi} draws it);
                   named <population>/<role>/op<k>
    household_settings {member, settings={...}}
                   change one present household's decision settings
                   (credit_households.LIVE_SETTINGS); its home, mortgage, income and
                   role are fixed at arrival
    set_count      {cls, count}   the first `count` agents of a class are present
                   from today, the rest leave (the session server's population op)
    set_chain      {name="l1"|"l2"}   the work wheel's caller gas profile

Operator actions in a live session (alberta_buck.sim.dashboard, server.py) are applied
through apply_now on the day they are given, recorded with source "operator", and so
replay from an exported experiment as scheduled interventions on the same day.
"""

from __future__ import annotations

import ast
import copy
import json
import os
import tomllib
from pathlib import Path
from types import SimpleNamespace

E6 = 10 ** 6
E18 = 10 ** 18
M6 = 1_000_000 * 10 ** 6          # $1M in 6-dec token units

# ---------------------------------------------------------------------------
# Defaults -- reproduce the standard macro run (EQUILIBRIUM.md) except K's
# rails, [0.1, 0.9] since 2026-11-21 (owner): K = 1 is the infinite-leverage
# boundary (1/(1-K)), and a K that wants beyond the rails is an unrealistic
# economy, which reasonable actors' monetary responses should correct.
# ---------------------------------------------------------------------------

DEFAULTS: dict = {
    "name": "unnamed",
    "notes": "",
    "scenario": {
        "family": "equilibrium",   # scenario builder: "equilibrium" |
                                   # "rebalancing-eq" (same financial
                                   # structure + the rebalance director)
        "rng": "",                 # "" = historical Mersenne agent RNG;
                                   # "keyed" = language-neutral KeyedRandom
                                   # streams (the JS-port contract; rng.py)
        "years": 5.0,
        "start": "",
        "end": "",
        "feed": "bridged",         # historical prices: "bridged" (the hist- tapes, monthly values
                                   # bridged by a pinned walk) | "point" | "proxy" (quotes.feed:
                                   # published point prices, never interpolated)
        "days": 0,                 # 0 => full window
        "ticks_per_day": 1,
        "day_step": 10,
        "seed": 0xA1BC,
        "basket": "equity-machine",    # the equity basket on the basket machine
                                   # (doc/BASKET-MACHINE.org), with its desk; the
                                   # pro-rata basket the older record ran on is
                                   # retired (2026-11-20)
        "tokens": ["LABR", "CNST", "FOOD", "NRGC", "PAXG"],
                                   # the symbols to keep of the builder's
                                   # constituents, the rest's weight shared
                                   # over these (scenario.keep_tokens): the
                                   # five commodities, without bitcoin.
                                   # [] => the builder's own six, as the
                                   # older record ran
        "agents": {},              # count overrides
        # prices = "three-phase" (the control lab's cycle, gen_prices.gen_three_phase): each
        # constituent swings by cycle_amplitude over cycle_period_days, evenly out of phase, with
        # a log walk of walk x walk_daily_sigma a day on top (its steps keyed by the seed alone).
        "cycle_amplitude": 0.12,
        "cycle_period_days": 30.0,
        "walk": 0.0,
        "walk_daily_sigma": 0.01,
    },
    "deploy": {
        "k0": 0.75,                # the target K the integrator leaks back to (the owner suspects it is
                                   # near the natural equilibrium, 2026-11-14)
        # K's rails (owner, 2026-11-21): a K that wants beyond [0.1, 0.9] is an unrealistic
        # economy, to be fixed by the monetary responses of reasonable actors (retiring BUCK
        # liability at a steep discount when K is low, issuing at a steep premium when it is high).
        "kmin": 0.1,
        "kmax": 0.9,
        # Gains: raw real-gain overrides (kp/ki/kd) win when present;
        # otherwise derived: Ki = dk_rail/(e_max*tau_I), Kp = kp_frac*dk_rail/e_max.
        "kp": None,
        "ki": None,
        "kd": 0.0,
        "dk_rail": 0.5,
        "e_max": 0.10,
        "tau_i_days": 90.0,
        "kp_frac": 0.02,
        "dt": 1800,
        "dtmax_days": 0.0,         # 0 => unclamped (uint256.max)
        # The integrator's leak time constant (BuckKControllerDirect.setLeak): the integral of a
        # sustained error settles at error x leak, so K settles at k0 + Ki x error x leak instead of
        # winding to a rail, and returns to k0 at parity. 0 = no leak (as deployed before 2026-11-14);
        # the owner's default is at least a year.
        "leak_days": 365.0,
        "target_buck_m": 10.0,     # $M common TOKEN/BUCK pool depth
        "target_buck_lp_m": 10.0,  # $M BUCK/USDC seed
        # The wheel's job retiring the basket's own principal from cash above its liquidity
        # target (JubileeKind, retireCredit through the fund's relief): $M of principal a job,
        # 0 disables it. On by default since 2026-11-21 (owner: burn the basket's idle BUCK).
        "basket_retirement_cap_m": 1.0,
    },
    "agents": {},                  # {cls: {knob: [lo,hi] | scalar}}
    "interventions": [],
}


def derive_gains(dk_rail=0.5, e_max=0.10, tau_i_days=90.0, kp_frac=0.02,
                 kd=0.0, kp=None, ki=None):
    """(KP, KI, KD) scaled real*1e12 for the ppm controller.  Raw real-gain
    kp/ki win over the derived (rail-authority / integral-time) form."""
    kp_real = kp if kp is not None else kp_frac * dk_rail / e_max
    ki_real = ki if ki is not None else dk_rail / (e_max * tau_i_days * 86400.0)
    return (int(round(kp_real * 1e12)), int(round(ki_real * 1e12)),
            int(round((kd or 0.0) * 1e12)))


def deploy_params(exp) -> SimpleNamespace:
    """Deploy-time knobs (controller init + pool depths), defaulted or from
    the experiment's [deploy] section.  Everything deploy.py needs."""
    dep = dict(DEFAULTS["deploy"])
    if exp is not None:
        dep.update(exp.deploy)
    # Env overrides, for the scenarios that carry no experiment TOML.
    #
    # k0 is the neutral feed-forward LTV the controller starts from, and it
    # decides how much BUCK a unit of collateral can issue before the PID has
    # said anything.  At 0.75 a holder of insured collateral can refinance
    # most of a mortgage straight away; at 0.50 only the least-encumbered
    # can, so refinancing arrives gradually as K drifts rather than all at
    # once.  The onset is a different shape, and that is the thing worth
    # bracketing.  SIM_K0=0.50 make nix-sim-rebalancing-revert
    # target_buck_lp_m is the BUCK/USDC seed, and it is the throughput limit
    # on refinancing: entries are impact-capped at ~0.5% of the reserve per
    # trade at 100bp, so a $10M route passes ~$50k per debtor per month.  At
    # 24 debtors wanting ~$24M through it, that paced them to 13% of their
    # mortgages in 200 days -- the route, not the collateral, was binding.
    for key, env in (("k0", "SIM_K0"), ("kmin", "SIM_KMIN"),
                     ("kmax", "SIM_KMAX"),
                     ("target_buck_m", "SIM_POOL_M"),
                     ("target_buck_lp_m", "SIM_BUCK_LP_M")):
        val = os.environ.get(env)
        if val:
            dep[key] = float(val)
    kp, ki, kd = derive_gains(
        dk_rail=dep["dk_rail"], e_max=dep["e_max"],
        tau_i_days=dep["tau_i_days"], kp_frac=dep["kp_frac"],
        kd=dep["kd"], kp=dep.get("kp"), ki=dep.get("ki"))
    return SimpleNamespace(
        k0_wei=int(dep["k0"] * E18),
        kmin_wei=int(dep["kmin"] * E18),
        kmax_wei=int(dep["kmax"] * E18),
        kp_scaled=kp, ki_scaled=ki, kd_scaled=kd,
        dt=int(dep["dt"]),
        dtmax_secs=int(dep["dtmax_days"] * 86400),
        leak_secs=int(dep.get("leak_days", 0.0) * 86400),
        target_buck=int(dep["target_buck_m"] * M6),
        target_buck_lp=int(dep["target_buck_lp_m"] * M6),
        basket_retirement_cap=int(dep.get("basket_retirement_cap_m", 0.0) * M6),
    )


# ---------------------------------------------------------------------------
# Loading + merging
# ---------------------------------------------------------------------------

def _deep_merge(base: dict, over: dict) -> dict:
    out = copy.deepcopy(base)
    for k, v in over.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge(out[k], v)
        else:
            out[k] = copy.deepcopy(v)
    return out


def _apply_set(cfg: dict, expr: str) -> None:
    """Apply one --set 'a.b.c=value' override; value parsed as a Python
    literal (list/number/bool/string) with bare-word fallback to str."""
    path, _, raw = expr.partition("=")
    if not _:
        raise ValueError(f"--set needs key=value, got {expr!r}")
    try:
        val = ast.literal_eval(raw)
    except (ValueError, SyntaxError):
        val = raw
    node = cfg
    keys = path.strip().split(".")
    for k in keys[:-1]:
        node = node.setdefault(k, {})
    node[keys[-1]] = val


class Experiment:
    """Resolved experiment config: DEFAULTS <- TOML file <- --set overrides."""

    def __init__(self, cfg: dict, source: str = ""):
        self.cfg = cfg
        self.source = source
        self.name = cfg.get("name", "unnamed")
        self.notes = cfg.get("notes", "")
        self.scenario = cfg["scenario"]
        self.deploy = cfg["deploy"]
        self.agents = cfg.get("agents", {})
        self.interventions = cfg.get("interventions", [])

    def knob(self, cls_name: str, name: str, default):
        """The knob spec for an agent class: [lo, hi] range or scalar."""
        spec = self.agents.get(cls_name, {}).get(name)
        return default if spec is None else spec

    def resolved(self) -> dict:
        """JSON-safe resolved config for embedding in the vector."""
        return json.loads(json.dumps(
            {"source": self.source, **self.cfg}, default=str))


def _toml_key(k) -> str:
    k = str(k)
    return k if k and all(c.isalnum() or c in "_-" for c in k) else json.dumps(k)


def _toml_value(v) -> str:
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        if v != v or v in (float("inf"), float("-inf")):
            raise ValueError("TOML has no finite form for this float")
        return repr(v)
    if isinstance(v, str):
        return json.dumps(v)
    if isinstance(v, (list, tuple)):
        return "[" + ", ".join(_toml_value(x) for x in v if x is not None) + "]"
    if isinstance(v, dict):
        return "{" + ", ".join(f"{_toml_key(k)} = {_toml_value(x)}" for k, x in v.items() if x is not None) + "}"
    raise TypeError(f"no TOML form for {type(v).__name__}")


def to_toml(cfg: dict, prefix: tuple = ()) -> str:
    """A resolved experiment as TOML that =load= reads back to the same config (None values,
    which TOML cannot hold, are left out: =load= restores them from DEFAULTS)."""
    is_array = lambda v: isinstance(v, list) and v and all(isinstance(x, dict) for x in v)
    lines = [f"{_toml_key(k)} = {_toml_value(v)}" for k, v in cfg.items()
             if v is not None and not isinstance(v, dict) and not is_array(v)]
    for k, v in cfg.items():
        if isinstance(v, dict):
            body = to_toml(v, prefix + (k,))
            lines += ["", "[" + ".".join(_toml_key(x) for x in prefix + (k,)) + "]"] + ([body] if body else [])
    for k, v in cfg.items():
        if is_array(v):
            for item in v:
                lines += ["", "[[" + ".".join(_toml_key(x) for x in prefix + (k,)) + "]]"]
                lines += [f"{_toml_key(a)} = {_toml_value(b)}" for a, b in item.items() if b is not None]
    return "\n".join(lines).strip("\n")


def load(path: str | Path | None = None, sets: list[str] | None = None
         ) -> Experiment:
    cfg = {}
    src = ""
    if path:
        p = Path(path)
        cfg = tomllib.loads(p.read_text())
        src = str(p)
    merged = _deep_merge(DEFAULTS, cfg)
    for expr in (sets or []):
        _apply_set(merged, expr)
    # Expand once so the archive contains the actual roster. Replaying its
    # resolved TOML must not depend on a later revision of the preset.
    community = merged["scenario"].pop("community", None)
    if community is not None:
        if community != "mature":
            raise ValueError("unknown scenario.community (expected mature)")
        preset = Path(__file__).with_name("experiments") / "mature-community.json"
        merged = _deep_merge(merged, json.loads(preset.read_text()))
        for expr in (sets or []):
            _apply_set(merged, expr)
        merged["scenario"].pop("community", None)
    borrowers = merged["scenario"].pop("business_borrowers", 0)
    if type(borrowers) is not int or not 0 <= borrowers <= 10000:
        raise ValueError("scenario.business_borrowers must be an integer from 0 to 10000")
    if borrowers:
        if community != "mature":
            raise ValueError("business borrowers require the mature community")
        business = Path(__file__).with_name("experiments") / "secured-business.json"
        merged["agents"]["HouseholdPopulationAgent"]["opening_members"].append(
            dict(json.loads(business.read_text()), represented=borrowers))
    circulation = merged["scenario"].pop("circulation", None)
    if circulation is not None:
        if circulation != "v1":
            raise ValueError("unknown scenario.circulation (expected v1)")
        preset = Path(__file__).with_name("experiments") / "circulation-v1.json"
        merged["scenario"] = json.loads(preset.read_text()) | merged["scenario"]
    if not path and not merged.get("name"):
        merged["name"] = "cli"
    return Experiment(merged, source=src)


def build(exp: Experiment):
    """Scenario for this experiment, with the experiment attached so
    deploy/loop/agents see the overrides.  `[scenario] family` selects the
    builder: "equilibrium" (default) or "rebalancing-eq" (the identical
    financial structure plus the rebalance-director keeper)."""
    from alberta_buck.sim.scenario import (build_equilibrium,
                                           build_rebalancing_eq)
    s = exp.scenario
    builder = {"equilibrium": build_equilibrium,
               "rebalancing-eq": build_rebalancing_eq,
               }[s.get("family", "equilibrium")]
    sc = builder(
        start=s["start"] or None, end=s["end"] or None,
        years=s["years"] or None,
        ticks_per_day=int(s["ticks_per_day"]),
        seed=int(s["seed"]),
        feed=str(s.get("feed") or "bridged"))
    if s.get("tokens"):
        from alberta_buck.sim.scenario import keep_tokens
        keep_tokens(sc, list(s["tokens"]))
    # prices = "three-phase": the control lab's cycle about each first price (gen_prices.three_phase_like).
    # prices = "revert": the window's reverting twin (gen_prices.revert_like)
    # -- the same commodities cycling about their first price, trend
    # removed; the savings demonstration's toggle.  Absent or "history": the
    # history itself.
    mode = str(s.get("prices", "history") or "history")
    if mode == "revert":
        from alberta_buck.sim.gen_prices import revert_like
        from alberta_buck.sim.prices import Prices
        sc.csv_files = revert_like(sc.csv_files)
        sc.prices = Prices(sc.csv_files)
    elif mode == "three-phase":
        from alberta_buck.sim.gen_prices import three_phase_like
        from alberta_buck.sim.prices import Prices
        sc.csv_files = three_phase_like(
            sc.csv_files, amplitude=float(s["cycle_amplitude"]), period_days=float(s["cycle_period_days"]),
            walk=float(s["walk"]), walk_sigma=float(s["walk_daily_sigma"]), seed=int(s["seed"]))
        sc.prices = Prices(sc.csv_files)
    elif mode != "history":
        raise ValueError(f"scenario.prices must be 'history', 'revert' or 'three-phase', not {mode!r}")
    if s["agents"]:
        sc.agents = {**sc.agents, **{k: int(v) for k, v in s["agents"].items()}}
    if s["days"]:
        sc.days = min(int(s["days"]), sc.prices.days)
    sc.day_step = int(s["day_step"])
    sc.startup_days = s.get("startup_days", 0)
    if type(sc.startup_days) is not int or sc.startup_days < 0:
        raise ValueError("scenario.startup_days must be a nonnegative integer")
    sc.rng_mode = s.get("rng", "")
    sc.experiment = exp
    return sc


# ---------------------------------------------------------------------------
# Agent knob draws
# ---------------------------------------------------------------------------

def spec(scenario, cls_name: str, name: str, default):
    """Resolve a knob spec ([lo,hi] or scalar) from the scenario's attached
    experiment, falling back to `default`."""
    exp = getattr(scenario, "experiment", None)
    if exp is None:
        return default
    return exp.knob(cls_name, name, default)


def sample(sp, rng):
    """Sample a knob spec: [lo,hi] of ints -> randint, of floats -> uniform;
    scalar -> the constant."""
    if isinstance(sp, (list, tuple)):
        lo, hi = sp
        if isinstance(lo, int) and isinstance(hi, int):
            return rng.randint(lo, hi)
        return rng.uniform(float(lo), float(hi))
    return sp


def draw(scenario, cls_name: str, name: str, rng, default):
    """Resolve (experiment [agents.<cls>] overrides the coded default) and
    sample a knob in one step."""
    return sample(spec(scenario, cls_name, name, default), rng)


# ---------------------------------------------------------------------------
# Price overlay (exogenous price shocks)
# ---------------------------------------------------------------------------

class PriceOverlay:
    """Wraps Prices; multiplies token references from a given day on
    (optionally only until an `until_day`, exclusive -- a temporary
    excursion rather than a permanent step).  The whale re-pins TOKEN/USDC
    to the shocked reference, so a shock propagates through the same market
    plumbing as any real price move.  Keyed off the `day` argument, so
    day-0 baselines read through unshocked."""

    def __init__(self, base):
        self._base = base
        # (tok, from_day, mult, until_day-or-None)
        self._shocks: list[tuple[int, int, float, int | None]] = []

    @property
    def days(self) -> int:
        return self._base.days

    def shock(self, token_idx: int, from_day: int, mult: float,
              until_day: int | None = None) -> None:
        """Multiply token_idx's reference by `mult` while
        from_day <= day < until_day (until_day None = forever)."""
        self._shocks.append((int(token_idx), int(from_day), float(mult),
                             None if until_day is None else int(until_day)))

    def ref(self, token_idx: int, day: int) -> int:
        p = self._base.ref(token_idx, day)
        for tok, fd, m, ud in self._shocks:
            if tok == token_idx and day >= fd and (ud is None or day < ud):
                p = int(p * m)
        return max(1, p)

    def day0(self, token_idx: int) -> int:
        return self.ref(token_idx, 0)


# ---------------------------------------------------------------------------
# Interventions engine
# ---------------------------------------------------------------------------

class Interventions:
    """Applies the experiment's day-indexed intervention schedule.  Owned by
    the run loop; `apply_due(day)` fires everything scheduled at or before
    `day` (once), in file order.  Every application (or failure) is recorded
    in `self.applied`, which the loop embeds in the vector."""

    def __init__(self, exp: Experiment, d, scenario, agents: list,
                 arbs: list, ctr: dict, rng):
        self.exp = exp
        self.d = d
        self.scenario = scenario
        self.agents = agents          # full population (loop's list object)
        self.arbs = arbs              # acting order pool (loop's list object)
        self.ctr = ctr
        self.rng = rng
        self.pending = sorted(
            (dict(iv) for iv in exp.interventions),
            key=lambda iv: int(iv.get("day", 0)))
        self.applied: list[dict] = []

    # -- helpers ---------------------------------------------------------- #

    def _gov(self, fn):
        return self.d.chain.send(fn, sender=self.d.gov)

    def _of_class(self, cls: str) -> list:
        return [a for a in self.agents if type(a).__name__ == cls]

    def _select(self, iv) -> list:
        """Agents matched by cls + per-class ordinal idx ('all'|int|list)."""
        pool = self._of_class(iv["cls"])
        idx = iv.get("idx", "all")
        if idx == "all":
            return pool
        if isinstance(idx, int):
            idx = [idx]
        return [pool[i] for i in idx if 0 <= i < len(pool)]

    def _token_index(self, sym: str) -> int:
        for i, t in enumerate(self.scenario.tokens):
            if t[0] == sym:
                return i
        raise ValueError(f"unknown token {sym!r}")

    # -- application ------------------------------------------------------ #

    def apply_due(self, day: int, operator: bool = False) -> None:
        """Fire what is due by =day=, in file order. The loop calls this twice a day: first for the
        scenario's interventions (before the morning's arrivals), then with operator=True for those
        exported from a live session (source "operator"), at the point of the day where the live
        operator acted (after the arrivals, before any agent trades), so a replay matches it."""
        due = [iv for iv in self.pending if int(iv.get("day", 0)) <= day
               and (iv.get("source") == "operator") == operator]
        for iv in due:
            self.pending.remove(iv)
            self._run(iv, day)

    def apply_now(self, iv: dict, day: int, source: str = "operator") -> dict:
        """Apply one intervention at once (a live session's operator, between days) and record it
        like a scheduled one, with its source and today's day, so an export replays it."""
        return self._run({**iv, "day": day, "source": source}, day)

    def _run(self, iv: dict, day: int) -> dict:
        try:
            note = self._apply(iv, day)
            ok = True
        except Exception as e:
            note = f"FAILED: {e!r}"[:300]
            ok = False
        row = {**iv, "applied_day": day, "ok": ok, "note": note}
        self.applied.append(row)
        self.ctr["ivEvents"] = self.ctr.get("ivEvents", 0) + 1
        self.ctr["ivNote"] = note
        print(f"[iv] day {day}: {iv.get('action')} -> {note}", flush=True)
        return row

    def _apply(self, iv: dict, day: int) -> str:
        act = iv["action"]
        d = self.d

        # ---- controller / governance ---------------------------------- #
        if act in ("retune", "set_gains"):
            dep = self.exp.deploy
            kp, ki, kd = derive_gains(
                dk_rail=iv.get("dk_rail", dep["dk_rail"]),
                e_max=iv.get("e_max", dep["e_max"]),
                tau_i_days=iv.get("tau_i_days", dep["tau_i_days"]),
                kp_frac=iv.get("kp_frac", dep["kp_frac"]),
                kd=iv.get("kd", dep["kd"]),
                kp=iv.get("kp"), ki=iv.get("ki"))
            fn = (d.kctrl.functions.retune if act == "retune"
                  else d.kctrl.functions.setGains)
            self._gov(fn(kp, ki, kd))
            return f"gains KP={kp} KI={ki} KD={kd} ({act})"
        if act == "set_rails":
            kmin = int(iv["kmin"] * E18)
            kmax = int(iv["kmax"] * E18)
            self._gov(d.kctrl.functions.setRails(kmin, kmax))
            return f"rails [{iv['kmin']}, {iv['kmax']}]"
        if act == "set_k0":
            self._gov(d.kctrl.functions.setBuckK0(int(iv["k0"] * E18)))
            return f"buckK0 {iv['k0']}"
        if act == "set_dt":
            self._gov(d.kctrl.functions.setDT(int(iv["seconds"])))
            return f"dT {iv['seconds']}s"
        if act == "set_dtmax":
            self._gov(d.kctrl.functions.setDTMax(int(iv["days"] * 86400)))
            return f"dTMax {iv['days']}d"

        # ---- agent knobs ------------------------------------------------ #
        if act == "set_knob":
            sel = self._select(iv)
            knob = iv["knob"]
            hit = 0
            for a in sel:
                if not hasattr(a, knob):
                    continue
                old = getattr(a, knob)
                new = iv["value"] if "value" in iv else old * iv["scale"]
                if isinstance(old, int) and not isinstance(new, int):
                    new = int(new)
                setattr(a, knob, new)
                hit += 1
            return f"{iv['cls']}.{knob} set on {hit}/{len(sel)} agents"
        if act == "fund":
            sel = self._select(iv)
            amt = int(iv["usdc_m"] * M6)
            hit = 0
            for a in sel:
                proxy = getattr(a, "proxy", None)
                if proxy is None:
                    continue
                d.chain.send(d.usdc.functions.mint(proxy.address, amt))
                for battr in ("budget", "fund_budget"):
                    if hasattr(a, battr):
                        setattr(a, battr, getattr(a, battr) + amt)
                hit += 1
            return f"funded {hit} {iv['cls']} with ${iv['usdc_m']}M each"

        # ---- exogenous shocks ------------------------------------------- #
        if act == "price_shock":
            ti = self._token_index(iv["token"])
            from_day = int(iv.get("from_day", day))
            until_day = iv.get("until_day")
            until_day = None if until_day is None else int(until_day)
            self.scenario.prices.shock(ti, from_day, float(iv["mult"]),
                                       until_day=until_day)
            return (f"{iv['token']} x{iv['mult']} from day {from_day}"
                    + (f" until day {until_day}" if until_day is not None
                       else ""))
        if act == "uptake_shock":
            sel = self._select({**iv, "cls":
                                iv.get("cls", "FatCreditBorrowerAgent")})
            mag = float(iv["mag"])
            for a in sel:
                a.extra_cap = getattr(a, "extra_cap", 0.0) + mag
            return f"uptake +{mag} on {len(sel)} borrowers"

        # ---- population -------------------------------------------------- #
        if act == "add_agents":
            from alberta_buck.sim.agents import REGISTRY
            cls = REGISTRY[iv["cls"]]
            n = int(iv.get("n", 1))
            nxt = max((a.idx for a in self.agents), default=-1) + 1
            added = []
            for k in range(n):
                a = cls(nxt + k)
                a.setup(self.d, self.scenario, self.rng)
                self.agents.append(a)
                self.arbs.append(a)
                added.append(a.idx)
            return f"added {n} {iv['cls']} (idx {added})"
        # ---- the household economy's disturbances --------------------- #
        if act == "arm_shock":
            shock = self._of_class("ShockAgent")
            if not shock:
                raise ValueError("arm_shock needs a ShockAgent in the cast")
            days = int(iv.get("days", 1))
            shock[0].arm(iv["side"], float(iv["usd"]), days)
            return f"{iv['side']} shock of ${float(iv['usd']):,.0f} over {days} days"
        if act == "set_population":
            pops = self._of_class("HouseholdPopulationAgent")
            if not pops:
                raise ValueError("set_population needs a HouseholdPopulationAgent in the cast")
            return "; ".join(p.disturb(iv, day) for p in pops)
        if act == "add_household":
            pops = self._of_class("HouseholdPopulationAgent")
            if not pops:
                raise ValueError("add_household needs a HouseholdPopulationAgent in the cast")
            member = pops[0].add_member(d, self.scenario, self.rng, self.agents, self.arbs,
                                        str(iv.get("role", "debtor")), day, dict(iv.get("settings") or {}))
            return f"{member} arrived"
        if act == "household_settings":
            from alberta_buck.sim.credit_households import apply_live_settings
            member = str(iv["member"])
            found = [a for a in self.agents if getattr(a, "member", None) == member]
            if not found:
                raise ValueError(f"no household {member!r}")
            return f"{member}: " + apply_live_settings(found[0], dict(iv.get("settings") or {}))
        if act == "set_count":
            pool = self._of_class(iv["cls"])
            want = int(iv["count"])
            for i, a in enumerate(pool):
                if i < want:
                    if not getattr(a, "_growth_arrived", False):
                        a.arrive_day = day
                    a.depart_day = None
                else:
                    a.depart_day = day
            return f"{iv['cls']}: {min(want, len(pool))} of {len(pool)} present"
        if act == "set_chain":
            hit = [a for a in self.agents if hasattr(a, "set_chain")]
            for a in hit:
                a.set_chain(str(iv.get("name", "l2")))
            return f"chain {iv.get('name', 'l2')} on {len(hit)} agents"
        if act == "remove_agents":
            sel = self._select(iv)
            mode = iv.get("mode", "wind_down")
            for a in sel:
                if mode == "hard":
                    if a in self.arbs:
                        self.arbs.remove(a)
                    a.removed = True
                else:
                    if hasattr(a, "util_target"):
                        a.util_target = 0.0
                    if hasattr(a, "base_rate"):
                        a.base_rate = 0
            return f"{mode} {len(sel)} {iv['cls']}"

        raise ValueError(f"unknown intervention action {act!r}")
