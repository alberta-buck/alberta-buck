"""Portable household policy. Whole currency units; mirrored by core/js/src/agents/household-policy.js."""

from dataclasses import replace
import math
import re

from alberta_buck.sim import carry

DEFAULTS                        = dict(
    # Home value, income (a share of the home's value) and savings are normal about the middle of their
    # former uniform ranges, a quarter of the range a standard deviation, held within them (owner,
    # 2026-11-20); about 2.3% of households sit at each bound. A [lo, hi] setting is still uniform.
    home_k=dict(mean=850., sd=325., lo=200., hi=1500.), ltv=[.05, .85],
    income_frac=dict(mean=.275, sd=.0375, lo=.20, hi=.35), living_frac=[.55, .70],
    cash_k=dict(mean=40., sd=10., lo=20., hi=60.), apr=[.045, .075], premium_bp=[25., 100.], theta=[.5, 3.],
    # A fixed yearly cost per insured asset, in dollars, on top of the premium rate: the premium of a
    # small loan (a car) is proportionally higher than a home's. One straight line in 1 / insured value:
    # premium_bp + premium_fixed_usd / value. 0 keeps the rate alone.
    premium_fixed_usd=0.,
    # Remaining amortization at entry, independent of the interest-rate renewal term.
    mortgage_payments=300,
    risk=[0., .01], switch_k=[1., 3.], penalty_months=3., term_months=60., renew_frac=[0., 1.],
    retire_disc=[.005, .03], issue_premium=[.005, .025], utilization=[.65, .85],
    buffer_k=10., max_impact_bp=[25., 100.], decision_days=[5., 20.], surplus_policy="adaptive",
    role="debtor", credit_invest=True, asset_count=1,
    # Each household is paid on its own fixed day of the 30-day month, counted from the simulation's
    # day 0: by default a keyed random one, so wages, bills, instalments and working money do not
    # fall on the same day for a whole cohort. A whole number 0..29 pins it.
    pay_day=[0., 30.],
    # Share of the K-scaled limit a household with no mortgage keeps drawn and invested while the BUCK
    # is not cheap (0: it borrows only at a premium).
    carry_utilization=0.,
    # The investor: opening savings and yearly saving ($k), and the years before it withdraws.
    invest_cash_k=dict(mean=55., sd=22.5, lo=10., hi=100.), invest_income_k=dict(mean=11., sd=4.5, lo=2., hi=20.),
    hold_years=[3., 15.],
    # How far the basket's price in BUCK may stand above 1 (BVIB above equilibrium) while an investor
    # still puts its BUCK into the basket. Above it, K is expected to fall and the BUCK to regain value,
    # so it holds BUCK instead -- but holding forgoes the basket's return, so it will bear some.
    # Normal about 1%, bounded to 0..2%.
    bvib_tolerance=dict(mean=.01, sd=.005, lo=0., hi=.02),
    # A debtor or saver sells its insured asset at this hazard a year, buying back its whole lien
    # first (0: never).
    divest_rate=.1,
    # While the BUCK trades at a discount d to the basket, a household with a lien pays down
    # paydown_share x (2^(d / paydown_double) - 1) of it each decision: an urgency that compounds with
    # the discount (0: no paydown). Its basket shares go first, then its spare dollars. Otherwise it
    # saves its spare dollars in BUCK deposits, the share halving each paydown_double of premium: no
    # household pays more for a BUCK than the basket it buys, and its dollars wait for the discount.
    paydown_share=.01, paydown_double=.005,
    # Money: a household paying a share s of its spending in BUCKs keeps s x money_months of that
    # spending in a wallet apart from its lien, topped up each payday. s ramps from adopt_start to 1
    # over adopt_years from its arrival. While the BUCK is cheap it holds more, by
    # 1 + money_gain x discount (at most money_cap); above its target it sells the excess.
    money_months=1., adopt_start=.1, adopt_years=1., money_gain=200., money_cap=8.,
    # The lifecycle (the owner's direction, 2026-11-14): a household of this age (years, at arrival) works
    # and saves until retire_age, then draws its savings down as income over drawdown_years, then leaves.
    # 0 (the default) keeps the household outside the lifecycle, as before. A share usd_fund_share of
    # what it saves goes to an external USD fund returning usd_fund_return a year, the rest to the basket.
    age=0., retire_age=65., drawdown_years=25., usd_fund_share=0., usd_fund_return=.08,
    # A retired household's income: this share of its former wages (a public pension such as Social
    # Security or the CPP); its living costs stay, and its savings make up the difference.
    pension_frac=.2,
    # A debtor's mortgage at most this ($k; 0: no cap): its insured home is scaled down to fit at its own
    # loan-to-value, so a young economy's families arrive with smaller debts (HouseholdPopulationAgent).
    mortgage_cap_k=0.)
POLICIES                        = ("adaptive", "basket", "retire", "discount")
ROLES                           = ("debtor", "saver", "investor")
SUPPLY                          = ("debtor", "saver")   # drawn while the BUCK is dear; investors while it is cheap
GROWTH                          = ("steady", "rising", "falling")
POPULATION                      = dict(
    opening_members=[], arrival_days=None, initial_debtors=5, initial_savers=5, initial_investors=0,
    debtor_rate=3., saver_rate=3., investor_rate=0.,
    growth="steady", gain=50., gain_cap=4., signal_halflife_days=30., settle_days=7, max_members=2000,
    # Issuers arrive faster as K rises, by (1 - k_ref) / (1 - K): the BUCKs an insured dollar yields
    # grow without bound as K nears 1, so no rational household stays away.
    k_ref=.75, k_pace=True,
    # The lifecycle (2026-11-14). With it on, members get an age by stage: debtors are young families
    # (young_age), savers and investors middle-aged (middle_age), and initial_retirees arrive retired
    # (retired_age) with retiree_cash_k of savings. Young families also arrive at young_rate a year per
    # member present. A new debtor's mortgage is capped at mortgage_supply_share of the BUCK supply (at
    # least mortgage_floor_k), so the incoming debt load grows with the economy (0: no cap).
    lifecycle=False, young_age=[25., 40.], middle_age=[40., 64.], retired_age=[65., 85.], initial_retirees=0,
    retiree_cash_k=[100., 500.], young_rate=0., mortgage_supply_share=0., mortgage_floor_k=10.)
# Older settings, still accepted when no role is named: a total split between savers and debtors.
LEGACY_POPULATION               = dict(initial=10, arrival_rate=6., saver_share=.5)


def first_payday(arrive_day, pay_day):
    """The first day strictly after arrival that is the household's day of the 30-day month.

    Months are counted from the shared simulation day 0, not from each arrival, so a household keeps
    one payday for the whole run and later paydays follow every 30 days. The first comes 1 to 30
    days after arrival: the household was already earning before it arrived."""
    if type(arrive_day) is not int or arrive_day < 0 or type(pay_day) is not int or not 0 <= pay_day < 30:
        raise ValueError("invalid arrival day or pay day")
    return arrive_day + (pay_day - arrive_day - 1) % 30 + 1


def uniform(seed, member, key):
    """Stateless 32-bit keyed draw; adding a knob cannot move any other draw."""
    h                           = 2166136261
    for byte in f"{seed}:{member}:{key}".encode("utf-8"):
        h                       = ((h ^ byte) * 16777619) & 0xffffffff
    h                          ^= h >> 16
    h                           = (h * 0x85ebca6b) & 0xffffffff
    h                          ^= h >> 13
    h                           = (h * 0xc2b2ae35) & 0xffffffff
    h                          ^= h >> 16
    return (h + .5) / 4294967296


def normal(seed, member, key, mean, sd, lo, hi):
    """A keyed draw, normal about mean with standard deviation sd, held within lo..hi.

    The sum of twelve keyed uniforms less six (Irwin-Hall): unit variance, bounded at six sd, and
    pure addition, so Python and JavaScript produce the same double. Values beyond the bounds are
    held at them (at the default two sd, about 2.3% of members sit at each bound)."""
    if (not all(type(v) in (int, float) and math.isfinite(v) for v in (mean, sd, lo, hi)) or
            sd < 0 or hi < lo):
        raise ValueError(f"invalid household normal: {key}")
    z                           = 0.
    for i in range(12):
        z                      += uniform(seed, member, f"{key}#{i}")
    return min(hi, max(lo, mean + sd * (z - 6.)))


def mortgage_payments(value):
    if type(value) not in (int, float) or not 1 <= value <= 1200 or int(value) != value:
        raise ValueError("mortgage_payments must be a whole number from 1 to 1200")
    return int(value)


def profile(seed, member, overrides=None, *, represented=1):
    settings                    = DEFAULTS | (overrides or {})
    result                      = {}
    for key, value in settings.items():
        if isinstance(value, dict):
            if set(value) != {"mean", "sd", "lo", "hi"}:
                raise ValueError(f"invalid household normal: {key}")
            value               = normal(seed, member, key, value["mean"], value["sd"], value["lo"], value["hi"])
        elif isinstance(value, (tuple, list)):
            if len(value) != 2 or not all(math.isfinite(v) for v in value) or value[1] < value[0]:
                raise ValueError(f"invalid household range: {key}")
            lo, hi              = value
            if key == "home_k" and lo <= 0:
                raise ValueError("home_k must be positive")
            u                   = uniform(seed, member, key)
            value               = lo * (hi / lo) ** u if key == "home_k" else lo + (hi - lo) * u
        result[key]             = value
    for key in ("home_k", "ltv", "income_frac", "cash_k", "apr", "premium_bp", "theta", "risk", "switch_k",
                "penalty_months", "term_months", "renew_frac", "buffer_k", "max_impact_bp", "decision_days",
                "invest_cash_k", "invest_income_k", "hold_years", "divest_rate", "paydown_share", "paydown_double",
                "money_months", "adopt_start", "adopt_years", "money_gain", "money_cap", "premium_fixed_usd",
                "age", "retire_age", "drawdown_years", "usd_fund_share", "mortgage_cap_k", "pension_frac"):
        if not math.isfinite(result[key]) or result[key] < 0:
            raise ValueError(f"invalid household parameter: {key}")
    if result["home_k"] <= 0 or result["max_impact_bp"] > 10000 or result["renew_frac"] > 1:
        raise ValueError("invalid household size, impact or renewal fraction")
    if result["hold_years"] <= 0:
        raise ValueError("an investor's hold_years must be positive")
    if result["retire_age"] <= 0 or result["drawdown_years"] <= 0 or result["usd_fund_share"] > 1 or result["pension_frac"] > 1:
        raise ValueError("invalid lifecycle: retire_age and drawdown_years positive, usd_fund_share at most 1")
    if not math.isfinite(result["usd_fund_return"]) or result["usd_fund_return"] <= -1:
        raise ValueError("invalid lifecycle: usd_fund_return must exceed -1")
    if result["paydown_double"] <= 0:
        raise ValueError("paydown_double must be positive")
    if result["adopt_start"] > 1 or result["adopt_years"] <= 0 or result["money_cap"] < 1:
        raise ValueError("invalid money settings: adopt_start <= 1, adopt_years > 0, money_cap >= 1")
    if result["surplus_policy"] not in POLICIES:
        raise ValueError("unknown household surplus_policy")
    if result["role"] not in ROLES:
        raise ValueError("unknown household role")
    count = result["asset_count"]
    if (type(count) not in (int, float) or not math.isfinite(count) or count != int(count)
            or not 0 <= count <= 32 or result["role"] != "investor" and count == 0):
        raise ValueError("asset_count must be a whole number from 1 to 32 for insured households")
    result["asset_count"] = 0 if result["role"] == "investor" else int(count)
    if (not 0 <= result["retire_disc"] < 1 or result["issue_premium"] < 0 or
            type(result["bvib_tolerance"]) not in (int, float) or not 0 <= result["bvib_tolerance"] < 1):
        raise ValueError("invalid household price thresholds")
    if (not 0 < result["utilization"] <= 1 or not 0 <= result["living_frac"] <= 1
            or not 0 <= result["carry_utilization"] <= 1):
        raise ValueError("invalid household budget fractions")
    if type(result["pay_day"]) not in (int, float) or not math.isfinite(result["pay_day"]) or not 0 <= result["pay_day"] < 30:
        raise ValueError("pay_day must be a day of the 30-day month, 0 to 29")
    result["mortgage_payments"] = mortgage_payments(result["mortgage_payments"])
    result["pay_day"]            = int(result["pay_day"])
    result["decision_days"]      = max(1, int(result["decision_days"]))
    result["phase"]              = int(uniform(seed, member, "phase") * result["decision_days"])
    result["term_months"]        = max(1, int(result["term_months"]))
    result["renew_in"]           = int(result["renew_frac"] * result["term_months"])
    if result["mortgage_cap_k"] > 0 and result["role"] == "debtor" and result["ltv"] > 0:
        result["home_k"]         = min(result["home_k"], result["mortgage_cap_k"] / result["ltv"])
    result["premium_bp"]         = int(result["premium_bp"] + result["premium_fixed_usd"] * 10000 / (result["home_k"] * 1000))
    if represented != 1:
        # Scale resolved money once. Folding the premium first preserves the per-household rate,
        # including its rounding at a whole basis point.
        for key in ("home_k", "cash_k", "invest_cash_k", "invest_income_k", "buffer_k", "switch_k",
                    "premium_fixed_usd"):
            result[key] *= represented
            if not math.isfinite(result[key]):
                raise ValueError(f"invalid represented household amount: {key}")
    return result


def _count(value, key):
    if not math.isfinite(value) or value != int(value) or value < 0:
        raise ValueError(f"{key} must be a whole number of households")
    return int(value)


def opening_members(rows):
    """Validate and normalize explicit opening cohorts in their configured order."""
    if not isinstance(rows, list):
        raise ValueError("opening_members must be a list")
    members = []
    ids = set()
    for index, row in enumerate(rows):
        field = f"opening_members[{index}]"
        if not isinstance(row, dict):
            raise ValueError(f"{field} must be an object")
        unknown = row.keys() - {"id", "label", "role", "represented", "sale_day", "settings"}
        if unknown:
            raise ValueError(f"{field} has unknown fields: {sorted(unknown)}")
        member_id = row.get("id")
        if not isinstance(member_id, str) or not re.fullmatch(r"[a-z][a-z0-9-]{0,39}", member_id):
            raise ValueError(f"{field}.id must match [a-z][a-z0-9-]{{0,39}}")
        if member_id in ids:
            raise ValueError(f"duplicate opening_members id: {member_id}")
        ids.add(member_id)
        label = row.get("label")
        if not isinstance(label, str) or not label.strip():
            raise ValueError(f"{field}.label must be a nonempty string")
        role = row.get("role")
        if role not in ROLES:
            raise ValueError(f"{field}.role must be one of {ROLES}")
        represented = row.get("represented", 1)
        if (type(represented) not in (int, float) or not 1 <= represented <= 10_000
                or represented != int(represented)):
            raise ValueError(f"{field}.represented must be a whole number from 1 to 10000")
        settings = row.get("settings", {})
        if not isinstance(settings, dict):
            raise ValueError(f"{field}.settings must be an object")
        unknown = settings.keys() - (DEFAULTS.keys() - {"role"})
        if unknown:
            raise ValueError(f"{field} has unknown household settings: {sorted(unknown)}")
        member = dict(id=member_id, label=label, role=role, represented=int(represented), settings=dict(settings))
        if "sale_day" in row:
            day = row["sale_day"]
            if role == "investor":
                raise ValueError(f"{field}.sale_day is only available to debtors and savers")
            if type(day) not in (int, float) or not 1 <= day < 2**53 or day != int(day):
                raise ValueError(f"{field}.sale_day must be a positive safe integer")
            member["sale_day"] = int(day)
        members.append(member)
    return members


def population(given):
    """The population's settings: those a world names, defaults for the rest.

    The older keys (initial, arrival_rate, saver_share) are read first when any is named: savers take
    saver_share of the total and debtors the rest. Keys naming a role then override them. Each named
    opening member adds one agent to that roster, regardless of its represented household count.
    """
    members                     = opening_members(given.get("opening_members", []))
    given                       = {k: v for k, v in given.items() if v is not None}
    result                      = dict(POPULATION)
    if any(k in given for k in LEGACY_POPULATION):
        old                     = LEGACY_POPULATION | {k: given[k] for k in LEGACY_POPULATION if k in given}
        share                   = float(old["saver_share"])
        if not 0 <= share <= 1:
            raise ValueError("saver_share must be between zero and one")
        initial                 = _count(float(old["initial"]), "initial")
        rate                    = float(old["arrival_rate"])
        savers                  = math.floor(initial * share + .5)
        result.update(initial_savers=savers, initial_debtors=initial - savers, saver_rate=rate * share,
                      debtor_rate=rate * (1 - share))
    result.update({k: given[k] for k in POPULATION if k in given})
    result["opening_members"]   = members
    if result["arrival_days"] is not None:
        result["arrival_days"] = _count(float(result["arrival_days"]), "arrival_days")
    for role in ROLES:
        result[f"initial_{role}s"] = _count(float(result[f"initial_{role}s"]), f"initial_{role}s")
        result[f"{role}_rate"]  = float(result[f"{role}_rate"])
    for key in ("gain", "gain_cap", "signal_halflife_days", "k_ref"):
        result[key]             = float(result[key])
    if not 0 <= result["k_ref"] < 1:
        raise ValueError("k_ref must be in [0, 1)")
    result["k_pace"]            = result["k_pace"] in (True, 1, "true", "True")
    result["lifecycle"]         = result["lifecycle"] in (True, 1, "true", "True")
    result["initial_retirees"]  = _count(float(result["initial_retirees"]), "initial_retirees")
    for key in ("young_rate", "mortgage_supply_share", "mortgage_floor_k"):
        result[key]             = float(result[key])
        if not math.isfinite(result[key]) or result[key] < 0:
            raise ValueError(f"{key} must be a non-negative number")
    for key in ("young_age", "middle_age", "retired_age", "retiree_cash_k"):
        lo, hi                  = (float(v) for v in result[key])
        if not 0 <= lo <= hi:
            raise ValueError(f"{key} must be a range [lo, hi] with 0 <= lo <= hi")
        result[key]             = [lo, hi]
    result["settle_days"]       = _count(float(result["settle_days"]), "settle_days")
    result["max_members"]       = _count(float(result["max_members"]), "max_members")
    if result["growth"] not in GROWTH:
        raise ValueError(f"growth must be one of {GROWTH}")
    if (not all(math.isfinite(result[f"{r}_rate"]) and result[f"{r}_rate"] >= 0 for r in ROLES)
            or not math.isfinite(result["gain"]) or result["gain"] < 0
            or not math.isfinite(result["gain_cap"]) or result["gain_cap"] < 1
            or not math.isfinite(result["signal_halflife_days"]) or result["signal_halflife_days"] <= 0):
        raise ValueError("invalid household population rates, gain or averaging")
    if result["max_members"] < len(members) + result["initial_retirees"] + sum(result[f"initial_{r}s"] for r in ROLES):
        raise ValueError("max_members is smaller than the opening population")
    return result


def growth_factor(growth, day, days):
    """The base pace over the horizon: straight lines that each average one."""
    t                           = day / days if days > 0 else 0.
    return 1. if growth == "steady" else .25 + 1.5 * t if growth == "rising" else 1.75 - 1.5 * t


def _exponential(seed, population, role, k):
    return -math.log(1 - uniform(seed, population, f"{role}/arrival/{k}"))


def arrival_state(seed, population):
    """Before day 0: the averaged basket price at parity, and each role's first arrival threshold."""
    return dict(average=1., gap=0., k_factor=1., intensity={r: 0. for r in ROLES}, arrived={r: 0 for r in ROLES},
                multiplier={r: 1. for r in ROLES}, due={r: _exponential(seed, population, r, 0) for r in ROLES})


def k_factor(k, p):
    """How much faster issuers arrive at this K than at k_ref: (1 - k_ref) / (1 - K); 1 with k_pace off."""
    if not p["k_pace"] or k is None or not math.isfinite(k):
        return 1.
    return (1 - p["k_ref"]) / max(1e-6, 1 - k)


def arrivals_step(state, seed, population, day, days, bvib, k, p):
    """One day of arrivals, updating `state` in place; returns [(role, k), ...] for today's arrivals.

    The gap is 1 - (the averaged basket price in BUCKs): positive while the BUCK is dear. Debtors and
    savers arrive faster while it is dear, by 1 + gain x gap (at most gain_cap), and faster as K
    rises, by (1 - k_ref) / (1 - K); investors arrive faster while it is cheap, by 1 + gain x -gap.
    A role's k-th arrival (from 0) comes when its cumulative intensity reaches the sum of k + 1 unit
    exponentials, so a world with gain 0 at K = k_ref has the same arrivals at the base pace.
    """
    settled                     = day >= p["settle_days"]
    if settled and bvib is not None and math.isfinite(bvib):
        state["average"]       += (1 - .5 ** (1 / p["signal_halflife_days"])) * (bvib - state["average"])
    gap                         = 1 - state["average"] if settled else 0.
    state["gap"]                = gap
    state["k_factor"]           = k_factor(k, p)
    pace                        = growth_factor(p["growth"], day, days)
    arrived                     = []
    for role in ROLES:
        side                    = gap if role in SUPPLY else -gap
        m                       = min(p["gain_cap"], 1 + p["gain"] * max(0., side))
        if role in SUPPLY:
            m                  *= state["k_factor"]
        state["multiplier"][role] = m
        if p.get("arrival_days") is not None and day >= p["arrival_days"]:
            continue
        state["intensity"][role] += p[f"{role}_rate"] * pace * m / 365.25
        while state["intensity"][role] >= state["due"][role]:
            arrived.append((role, state["arrived"][role]))
            state["arrived"][role] += 1
            state["due"][role] += _exponential(seed, population, role, state["arrived"][role])
    return arrived


def external_premium_due(full_premium, face, activated):
    """Raw external premium for coverage not activated through BuckCredit.

    Pre: one premium period, aggregate face/activation in matching nominal
    units, a common external insurance rate. Post: no activation means the
    full cost; full activation means zero. Round the remaining cost up so
    tiny coverage never earns an extra raw unit of savings. No debt, wallet
    cash, Jubilee relief or historical 'joined' flag enters this calculation.
    """
    if (any(type(v) is not int or not 0 <= v < 2**256 for v in (full_premium, face, activated)) or
            activated > face or face == 0 and full_premium != 0):
        raise ValueError("invalid external insurance coverage")
    return (full_premium * (face - activated) + face - 1) // face if face else 0


def discount(spot, basket_usd, fee):
    """How far below the basket's value a BUCK can be bought, after the fee (0 when it cannot)."""
    if spot <= 0 or basket_usd <= 0:
        return 0.
    return max(0., 1 - spot / ((1 - fee) * basket_usd))


def paydown(d, p):
    """The share of its lien a household pays down this decision at discount d: compounding urgency."""
    if d <= 0 or p["paydown_share"] <= 0:
        return 0.
    return min(1., p["paydown_share"] * (2 ** (d / p["paydown_double"]) - 1))


def premium(spot, basket_usd, fee):
    """How far above the basket's value a BUCK costs, after the fee (0 when it does not)."""
    if spot <= 0 or basket_usd <= 0:
        return 0.
    return max(0., spot / ((1 - fee) * basket_usd) - 1)


def saving(q, p):
    """The share of its spare dollars a household saves in BUCK deposits this decision at premium q:
    the paydown's mirror, halving each paydown_double of premium."""
    return 2 ** (-q / p["paydown_double"])


def net_surplus_purchase(market, cash, issued, fair_num, fair_den, cash_floor, p, *, slippage_bp=50):
    """Raw-unit saving/buyback choice from a pinned net market observation.

    PRE: an Ordinary household; caller has retained cash_floor for bills and
    current credit funding. fair_num/fair_den is USD per full-value BUCK.
    POST: budget never consumes that floor or the impact cap; discount-only
    retirement has an integer minimum-net guard including carried fees,
    trading fee and impact. Target principal is an intention, never a burn.
    A zero purchase budget can still leave a retirement target for funded
    basket redemption. This helper neither changes cash nor calculates decay.
    """
    if (any(type(v) is not int or not 0 <= v < 2**256 for v in (cash, issued, cash_floor)) or
            any(type(v) is not int or v <= 0 for v in (fair_num, fair_den)) or
            type(slippage_bp) is not int or not 0 <= slippage_bp <= 1000 or
            p["surplus_policy"] not in POLICIES):
        raise ValueError("invalid net surplus inputs")
    wad, ppb = 10**18, 10**9
    spare = max(0, cash - cash_floor)
    cap = min(spare, market.reserve_usdc * int(p["max_impact_bp"] * 50) // 10**6)
    out = dict(action="hold", spend_usdc=0, minimum_net=0, expected_net=0, target_principal=0,
               cash_floor=cash_floor, reason="no-net-delivery", marginal_ratio_wad=None)
    if not market.net_scaled:
        return out
    ratio = (market.price_num * market.gross_scaled * 10**6 * fair_den * wad //
             (market.price_den * market.net_scaled * (10**6 - market.fee_ppm) * fair_num))
    d = max(0, wad - ratio) / wad
    threshold = math.ceil(p["retire_disc"] * ppb)
    mode = p["surplus_policy"]
    share = (1. if mode == "retire" or mode == "discount" and d > p["retire_disc"] else
             paydown(max(0., d - p["retire_disc"]), p) if mode == "adaptive" else 0.)
    target = issued * int(share * ppb) // ppb
    action = "retire" if target else "save" if mode in ("adaptive", "basket") else "hold"
    out.update(action=action, target_principal=target, marginal_ratio_wad=ratio, reason="no-spare-cash")
    if action == "hold":
        out["reason"] = "no-retirement-opportunity"
        return out
    if action == "save" and mode == "adaptive" and cap:
        expected = market.buy_expected(cap)
        average_ratio = cap * fair_den * wad // (expected * fair_num) if expected else wad * 10**6
        q = min(10**6, max(0, average_ratio - wad) / wad)
        cap = cap * int(saving(q, p) * ppb) // ppb
    if action == "retire" and cap:
        cost = market.buy_cost(target)
        if cost is not None:
            cap = min(cap, cost)
    for spend in sorted({cap * f // 20 for f in (20, 15, 10, 5, 2)}, reverse=True):
        if not spend:
            continue
        expected = market.buy_expected(spend)
        minimum = expected * (10_000 - slippage_bp) // 10_000
        if action == "retire" and mode != "retire":
            if threshold >= ppb:
                continue
            minimum = max(minimum, spend * fair_den * ppb // (fair_num * (ppb - threshold)) + 1)
        if minimum < 10**6 or minimum > expected:
            continue
        out.update(spend_usdc=spend, minimum_net=minimum, expected_net=expected, reason="ready")
        break
    return out


def net_wallet_adjustment(market, cash, held, target, cash_floor, p, *, slippage_bp=50):
    """Raw-unit working-balance choice from a pinned net market observation.

    PRE: the wallet is an Ordinary account in its own custody; target is the
    net BUCK balance wanted there, held its actual net balance; the caller
    retained cash_floor for bills and current credit funding.
    POST: one capped bite toward the target: buy below 95% of it, sell the
    excess above 110%, otherwise hold. Bounds are integer minimums after
    carried fees, trading fee and impact; nothing under one whole unit
    trades. Neither side issues or retires principal. No cash moves here.
    """
    if (any(type(v) is not int or not 0 <= v < 2**256 for v in (cash, held, target, cash_floor)) or
            type(slippage_bp) is not int or not 0 <= slippage_bp <= 1000):
        raise ValueError("invalid net wallet inputs")
    grain, impact = 10**6, int(p["max_impact_bp"] * 50)
    out = dict(action="hold", spend_usdc=0, minimum_net=0, expected_net=0, sell_buck=0, minimum_usdc=0,
               expected_usdc=0, target=target, reason="within-band")
    if held * 100 < target * 95:
        if not market.net_scaled:
            out["reason"] = "no-net-delivery"
            return out
        cap = min(max(0, cash - cash_floor), market.reserve_usdc * impact // 10**6)
        cost = market.buy_cost(target - held)
        spend = cap if cost is None else min(cap, cost)
        expected = market.buy_expected(spend)
        minimum = expected * (10_000 - slippage_bp) // 10_000
        if spend < grain or minimum < grain:
            out["reason"] = "no-spare-cash" if cap < grain else "below-grain"
            return out
        out.update(action="buy", spend_usdc=spend, minimum_net=minimum, expected_net=expected, reason="ready")
    elif held * 100 > target * 110:
        bite = min(held - target, market.reserve_buck * impact // 10**6)
        expected = market.sell_expected(bite)
        minimum = expected * (10_000 - slippage_bp) // 10_000
        if bite < grain or minimum < grain:
            out["reason"] = "below-grain"
            return out
        out.update(action="sell", sell_buck=bite, minimum_usdc=minimum, expected_usdc=expected, reason="ready")
    return out


def money_target(days_in, annual_spending, d, p):
    """The BUCK working balance a household wants: the share of its spending it pays in BUCKs (ramping
    from adopt_start to 1 over adopt_years since it arrived) times money_months of that spending, more
    while the BUCK is cheap by d. Whole currency units."""
    share                       = min(1., p["adopt_start"] + (1 - p["adopt_start"]) * days_in / (365.25 * p["adopt_years"]))
    held                        = share * annual_spending * p["money_months"] / 12
    return held * min(p["money_cap"], 1 + p["money_gain"] * max(0., d))


def net_wallet_target(ratio_wad, days_in, annual_spending, p):
    """Raw net BUCK working balance wanted at a marginal cost/fair ratio (1e18 is parity; None, no quote).

    The discount is taken in parts per billion before any float arithmetic,
    so every runtime sizes the same target from the same observation."""
    if ratio_wad is not None and (type(ratio_wad) is not int or ratio_wad < 0):
        raise ValueError("invalid cost/fair ratio")
    discount                    = max(0, 10**18 - ratio_wad) // 10**9 / 10**9 if ratio_wad is not None else 0.
    return int(money_target(days_in, annual_spending, discount, p) * 10**6)


def divest_day(seed, member, arrive_day, rate):
    """The day a debtor or saver sells its insured asset: an exponential wait at `rate` a year, keyed
    by the member alone. None when it never does."""
    if rate <= 0:
        return None
    return arrive_day + int(-math.log(1 - uniform(seed, member, "divest")) * 365.25 / rate)


YEAR_DAYS                       = 365.25
MONTH_DAYS                      = 30


def age_on(p, arrive_day, day):
    """A lifecycle household's age in years on a simulated day; None outside the lifecycle (age 0)."""
    if p["age"] <= 0:
        return None
    return p["age"] + (day - arrive_day) / YEAR_DAYS


def stage(p, arrive_day, day):
    """"working" before retire_age, "retired" while drawing down, "done" after drawdown_years; None
    outside the lifecycle."""
    a                           = age_on(p, arrive_day, day)
    if a is None:
        return None
    if a < p["retire_age"]:
        return "working"
    return "retired" if a < p["retire_age"] + p["drawdown_years"] else "done"


def drawdown_share(p, arrive_day, day):
    """The share of its remaining savings a retired household draws on a payday: one month of the time
    it has left (a level income in real terms of its savings), all of it in its last month; 0 while it
    works or outside the lifecycle."""
    a                           = age_on(p, arrive_day, day)
    if a is None or a < p["retire_age"]:
        return 0.
    days_left                   = (p["retire_age"] + p["drawdown_years"] - a) * YEAR_DAYS
    return 1. if days_left <= MONTH_DAYS else MONTH_DAYS / days_left


def fund_growth(rate, days):
    """What a dollar in the external USD fund is worth after `days` at `rate` a year, compounded."""
    if not math.isfinite(rate) or rate <= -1 or days < 0:
        raise ValueError("invalid fund growth")
    return (1 + rate) ** (days / YEAR_DAYS)


def investor_action(spot, basket_usd, fee, premium):
    """An investor holds BUCKs as its money: it buys them, unless they are dear by more than its
    premium after the fee; then it converts what it holds into basket shares instead. (A BUCK
    deposited in the basket is spent by the basket on commodities, so only BUCKs held are demand.)"""
    return "convert" if spot * (1 - fee) > basket_usd * (1 + premium) else "buy"


def net_investor_action(bvib_wad, tolerance):
    """A cash investor's choice on canonical money, in integers: "invest" its BUCK in the basket while
    the basket's price in BUCK (BVIB, 1e18 = 1) is at most 1 + tolerance; otherwise "wait", holding
    BUCK, because K is then expected to fall and the BUCK to regain value. The tolerance is the basket
    return it forgoes while waiting, taken in parts per billion."""
    if (type(bvib_wad) is not int or bvib_wad < 0 or type(tolerance) not in (int, float) or
            not math.isfinite(tolerance) or not 0 <= tolerance < 1):
        raise ValueError("invalid investor market inputs")
    return "invest" if bvib_wad * 10**9 <= (10**9 + int(tolerance * 10**9)) * 10**18 else "wait"


def surplus_action(policy, spot, basket_usd, fee, discount, premium):
    if policy == "adaptive":
        return "retire" if spot / (1 - fee) < basket_usd else "invest"
    if policy == "basket":
        return "invest"
    if policy == "retire":
        return "retire"
    cheap                       = spot / (1 - fee) < basket_usd * (1 - discount)
    if cheap:
        return "retire"
    return "hold"


def premium_sale(capacity, ru, rb, fee, basket_usd, premium, impact_bp):
    """Cap even the last BUCK sold to the requested net premium."""
    if min(capacity, ru, rb, basket_usd) <= 0:
        return 0.
    net                         = 1 - fee
    floor                       = basket_usd * (1 + premium)
    budget                      = rb * (math.sqrt(ru / rb * net / floor) - 1) / net
    return max(0., min(capacity, budget, rb * impact_bp / 20_000) * .999)


def terms(state, p, investment=False):
    net                         = state.get("accounting") == "net"
    forecasts                   = ("expected_relief_rate", "premium_refund_fraction", "expected_refund_growth",
                                   "expected_wallet_growth", "activated_capacity", "issuance_limit")
    if net and any(state.get(key) is None for key in forecasts):
        raise ValueError("net household needs explicit forecasts, activated credit capacity and issuance limit")
    return carry.RefiTerms(
        debt=state["mortgage"], rate=0. if investment else p["apr"], face=state["face"],
        premium_bp=p["premium_bp"], joined=state["joined"], payback_y=p["theta"], k=state["k"],
        headroom=state["spendable"], unactivated=state["unactivated"],
        fixed_cost=0. if state.get("closing_paid", state["joined"]) else p["switch_k"] * 1000,
        penalty_months=0. if investment or state["at_renewal"] else p["penalty_months"],
        risk=p["risk"], opp_rate=p["apr"], buck_value=state["basket_usd"],
        expected_relief_rate=state.get("expected_relief_rate"),
        premium_refund_fraction=state.get("premium_refund_fraction", 1.),
        expected_refund_growth=state.get("expected_refund_growth"), wallet_already_issued=net,
        expected_wallet_growth=state.get("expected_wallet_growth", 0.),
        activated_capacity=state["activated_capacity"] if net else 0.,
        issuance_limit=state["issuance_limit"] if net else None)


def investment_want(state, p):
    """The BUCK a mortgage-free household would issue to invest now, in whole units, and why.

    Room that could be sold while the BUCK keeps a net premium of issue_premium over basket value
    ("premium"); otherwise the carry line ("carry"): the share carry_utilization of its K-scaled
    limit kept drawn and invested while the BUCK trades at no discount -- the same line where paying
    down begins, so the two never alternate. Zero with "hold" when neither applies or the policy
    does not invest credit. Exact feasibility belongs to the caller's quotes."""
    if not p["credit_invest"] or p["surplus_policy"] in ("retire", "discount"):
        return 0., "hold"
    ru, rb, fee                 = state["ru"], state["rb"], state["fee"]
    t                           = terms(state, p, investment=True)
    limit                       = state["face"] * state["k"] * p["utilization"] - state["drawn"]
    buck                        = premium_sale(min(t.capacity, max(0., limit)), ru, rb, fee,
                                               state["basket_usd"], p["issue_premium"], p["max_impact_bp"])
    if buck > 0:
        return buck, "premium"
    keep                        = state["face"] * state["k"] * p["carry_utilization"] - state["drawn"]
    if keep > 0 and discount(ru / rb, state["basket_usd"], fee) <= 0:
        return max(0., min(t.capacity, keep, rb * p["max_impact_bp"] / 20_000) * .999), "carry"
    return 0., "hold"


def investment_programme(state, p):
    """The whole line a mortgage-free household means to keep invested, in whole units.

    investment_want is one decision's bounded bite of it. On the carry line the programme is all the
    remaining room up to carry_utilization at today's K; a premium is a passing market state, so its
    programme is only the bite itself. Used to allocate the one-time closing cost across the bites."""
    buck, why                   = investment_want(state, p)
    if why != "carry":
        return buck
    keep                        = state["face"] * state["k"] * p["carry_utilization"] - state["drawn"]
    return max(buck, min(terms(state, p, investment=True).capacity, keep) * .999)


def issuance(state, p):
    """Choose mortgage refinancing first; otherwise a bounded premium-funded investment."""
    ru, rb, fee                 = state["ru"], state["rb"], state["fee"]
    t                           = terms(state, p)
    if state["mortgage"] > 1:
        # One decision cannot exceed the member's impact allowance.
        t                       = replace(t, debt=min(t.debt, carry.usdc_out(rb * p["max_impact_bp"] / 20_000,
                                                                           ru, rb, fee)))
        return "refinance", carry.best_refinance(t, ru, rb, fee)
    if not p["credit_invest"] or p["surplus_policy"] in ("retire", "discount"):
        return "hold", carry.NO
    buck, _                     = investment_want(state, p)
    v                           = carry.refinance(terms(state, p, investment=True), carry.usdc_out(buck, ru, rb, fee), buck)
    return "invest", v
