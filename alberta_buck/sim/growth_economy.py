"""Where does K settle in economies that grow, stand still or run down?

    python -m alberta_buck.sim.growth_economy [--dials] [--years 30] [--json PATH]

A monthly model of one closed economy, measured in BUCK of constant purchasing
power. Households (by age, 25-89) and firms (by age, 0-39) each keep an asset
book, a BUCK balance, issued principal and an accrued Jubilee claim. Assets
wear out, are renewed from income, and grow from what new BUCK buys. Output
comes from workers and firms' assets, so homes add issuing room and no output.

K is solved each month: the limit at which owners issue exactly the BUCK that
people want to hold. Outside [K_MIN, K_MAX] it is clipped, and `gap` is the
BUCK in excess of what people want, a sign that BUCK would buy less.

Every BUCK issued is held by someone or by the Jubilee fund, and every month's
output is consumed, invested or stored. `step` checks both. Basket savings
store goods and hold no BUCK, because the basket issues what it pairs.

This is a map of directions and sizes, not a forecast. The defaults are round
assumptions. Household stages match household_policy (retire at 65).
"""
from __future__ import annotations

import argparse
import json
from concurrent.futures import ProcessPoolExecutor
from dataclasses import asdict, dataclass, replace

import numpy as np

K_MIN, K_MAX                    = .10, .90
UTILIZATION                     = .95           # owners stop short of the limit, as in the sandbox
RELIEF                          = .02           # yearly claim on principal and yearly demurrage on balances
FIRST_AGE, RETIRE_AGE, LAST_AGE = 25, 65, 89
FIRM_LIFE                       = 40
AGES                            = np.arange(FIRST_AGE, LAST_AGE + 1)
FIRM_AGES                       = np.arange(FIRM_LIFE)
YOUNG, RETIRED                  = AGES < 45, AGES >= RETIRE_AGE
MIDDLE                          = ~YOUNG & ~RETIRED
GROWING, CLOSING                = FIRM_AGES < 10, FIRM_AGES >= 28
MATURE                          = ~GROWING & ~CLOSING


@dataclass(frozen=True)
class Economy:
    name: str                   = "steady"
    # How consumptive or productive. Renewal is spending on assets over their wear.
    home_renewal: float         = 1.            # working households. Retired ones use retired_renewal
    retired_renewal: float      = .3
    firm_renewal: float         = 1.            # growing and mature firms. Closing ones use closing_renewal
    closing_renewal: float      = .2
    invested: float             = .3            # share of new BUCK that buys assets beyond renewal
    to_business: float          = .5            # share of households' invested BUCK that goes to firms
    # Appetite to issue: share of the limit each stage uses. Closing firms never redraw.
    young_use: float            = 1.
    middle_use: float           = .5
    growing_use: float          = 1.
    mature_use: float           = .7
    retired_use: float          = 0.            # above 0, retired owners draw on their homes to live
    middle_repay: float         = .03           # principal middle-aged households repay a year
    firm_repay: float           = 0.            # principal mature firms repay from sales a year
    pledged: float              = 1.            # share of assets insured for BUCK
    # Demand for BUCK.
    reach: float                = 1.            # share of payments and savings made in BUCK
    home_days: float            = 30.
    firm_days: float            = 36.
    buck_savings: float         = .4            # share of savings kept as BUCK. The rest is in the basket
    saving: float               = .10           # workers' income saved
    # The real economy.
    population: float           = .01           # growth a year in new households
    technology: float           = .01
    capital_share: float        = .35
    home_wear: float            = .02
    firm_wear: float            = .075
    homes: float                = 2.            # buildings per person at 45, in years of output per person
    land: float                 = .8
    capital: float              = 1.3           # firms' assets per person, same unit
    home_price_drift: float     = 0.            # homes and land against the basket, a year
    failure: float              = .03           # firms that fail in a year
    recovery: float             = .5            # value recovered from a failed firm's assets
    pension: float              = .35           # of the average wage, paid by workers


ECONOMIES = (
    Economy("retiring", home_renewal=.6, firm_renewal=.6, invested=0., population=-.02),
    Economy("steady"),
    Economy("home-building", home_renewal=1.3, invested=.8, to_business=0.),
    Economy("business-building", firm_renewal=1.3, invested=.8, to_business=1.),
)

REPAY                           = dict(firm_repay=.2, mature_use=0.)
# One change at a time from the steady economy, then combinations that test an explanation.
CHANGES                         = tuple(replace(ECONOMIES[i], name=name, **change) for i, name, change in (
    (1, "steady", {}),
    (1, "homes renewed at 60%", dict(home_renewal=.6)), (1, "homes renewed at 130%", dict(home_renewal=1.3)),
    (1, "firms renewed at 60%", dict(firm_renewal=.6)), (1, "firms renewed at 130%", dict(firm_renewal=1.3)),
    (1, "new BUCK all consumed", dict(invested=0.)), (1, "new BUCK all to homes", dict(invested=1., to_business=0.)),
    (1, "new BUCK all to firms", dict(invested=1., to_business=1.)), (1, "retired draw on homes", dict(retired_use=1.)),
    (1, "firms repay", REPAY), (1, "no technology growth", dict(technology=0.)), (1, "technology 3%", dict(technology=.03)),
    (1, "population -2%", dict(population=-.02)), (1, "population +3%", dict(population=.03)),
    (1, "home prices +2%", dict(home_price_drift=.02)), (1, "half of assets pledged", dict(pledged=.5)),
    (1, "half of payments in BUCK", dict(reach=.5)), (1, "20% of savings in BUCK", dict(buck_savings=.2)),
    (1, "80% of savings in BUCK", dict(buck_savings=.8)),
    (3, "business-building, repay", REPAY), (0, "retiring, steady population", dict(population=.01)),
    (0, "retiring, live off homes", dict(population=.01, retired_use=1.)),
    (0, "retiring, 80% BUCK savings", dict(buck_savings=.8))))


class World:
    def __init__(self, e: Economy):
        self.e, self.month      = e, 0
        self.entrants           = 1.
        self.tfp                = 1.
        self.living             = 1.            # output per person, smoothed: what homes and firms are sized to
        self.price              = 1.            # of homes and land against the basket
        growth                  = 1 + e.population
        self.n                  = growth ** -(AGES - FIRST_AGE).astype(float)
        self.firms              = growth ** -FIRM_AGES.astype(float)
        people                  = self.n.sum()
        workers                 = self.n[~RETIRED].sum()
        size                    = self._firm_size()
        self.kf                 = e.capital * people * size / size.sum()
        self.scale              = people / workers ** (1 - e.capital_share) / self.kf.sum() ** e.capital_share
        self.home               = e.homes * self.n
        self.savings            = np.where(RETIRED, 4. * (LAST_AGE + 1 - AGES) / 25, 4. * (AGES - 25) / 40) * self.n * .5
        self.spent              = np.full(len(AGES), .7 / 12) * self.n
        self.output             = people / 12
        zero                    = lambda like: np.zeros(len(like))      # noqa: E731
        self.mh, self.mf        = self._targets()
        self.dh, self.df        = zero(AGES), zero(FIRM_AGES)
        self.ch, self.cf        = zero(AGES), zero(FIRM_AGES)           # accrued Jubilee claims
        held                    = self.mh.sum() + self.mf.sum()
        # Opening principal sits with those who would have issued it.
        wh                      = np.where(RETIRED, .3, 1.) * self.home
        wf                      = self.kf
        self.dh                 = held * wh / (wh.sum() + wf.sum())
        self.df                 = held * wf / (wh.sum() + wf.sum())
        self.fund               = 0.
        self.stats, self.first  = {}, None

    def _firm_size(self):
        return self.firms * np.where(GROWING, (FIRM_AGES + 1) / 10, np.where(CLOSING, .8 ** (FIRM_AGES - 27.), 1.))

    def _targets(self):
        e                       = self.e
        h                       = e.reach * (e.home_days / 365 * 12 * self.spent + e.buck_savings * self.savings)
        f                       = e.reach * e.firm_days / 365 * 12 * self.output * self.kf / self.kf.sum()
        return h, f

    @property
    def land(self):
        return self.e.land * self.n * self.living

    def value(self):
        """What each group could insure."""
        return self.price * (self.home + self.land), self.kf

    def coverage(self):
        claims                  = self.ch.sum() + self.cf.sum()
        return min(1., self.fund / claims) if claims > 0 else 1.

    def _issue(self, k):
        e                       = self.e
        vh, vf                  = self.value()
        uh                      = np.where(YOUNG, e.young_use, np.where(MIDDLE, e.middle_use, e.retired_use))
        uf                      = np.where(GROWING, e.growing_use, np.where(MATURE, e.mature_use, 0.))
        limit                   = UTILIZATION * k * e.pledged
        return (np.maximum(0, uh * limit * vh - self.dh) / 6, np.maximum(0, uf * limit * vf - self.df) / 6)

    def step(self):
        e, dt                   = self.e, 1 / 12
        workers                 = self.n * ~RETIRED
        self.output             = y = dt * self.scale * self.tfp * workers.sum() ** (1 - e.capital_share) \
            * self.kf.sum() ** e.capital_share
        people                  = self.n.sum()
        self.first              = self.first or 12 * y / people

        # Jubilee: idle BUCK pays the fund, principal accrues a claim, and those who redraw renew first.
        dem_h, dem_f            = self.mh * RELIEF * dt, self.mf * RELIEF * dt
        self.fund              += dem_h.sum() + dem_f.sum()
        self.ch                 = np.minimum(self.dh, self.ch + self.dh * RELIEF * dt)
        self.cf                 = np.minimum(self.df, self.cf + self.df * RELIEF * dt)
        cover                   = self.coverage()
        relief                  = 0.
        for d, c, renews in ((self.dh, self.ch, ~RETIRED | (e.retired_use > 0)), (self.df, self.cf, ~CLOSING)):
            paid                = np.where(renews | (c >= d * (1 - 1e-9)), c * cover, 0)
            d                  -= paid
            c[paid > 0]         = 0.
            relief             += paid.sum()
        self.fund              -= relief

        # Failures: the lien holder sells what is left, and insurers retire the rest of the BUCK.
        gone                    = e.failure * dt
        owed                    = (self.df - cover * self.cf) * gone
        self.fund              -= (cover * self.cf * gone).sum()
        used                    = gone * e.recovery * self.kf.sum()     # second-hand assets for other firms
        lost                    = np.maximum(0, owed - gone * e.recovery * self.kf).sum()
        burn_f                  = owed.sum()
        self.kf, self.df, self.cf = self.kf * (1 - gone), self.df * (1 - gone), self.cf * (1 - gone)
        repay_f                 = np.where(MATURE, e.firm_repay * dt, 0)
        burn_f                 += (repay_f * self.df).sum()
        self.df, self.cf        = self.df * (1 - repay_f), self.cf * (1 - repay_f)
        burn_h                  = np.where(MIDDLE, e.middle_repay * dt, 0) * self.dh
        self.ch                *= 1 - np.where(MIDDLE, e.middle_repay * dt, 0)
        self.dh                -= burn_h

        # K: owners issue what holders want, plus what demurrage and repayment remove.
        want_h, want_f          = self._targets()
        dm_h, dm_f              = (want_h - self.mh) / 3, (want_f - self.mf) / 3
        need                    = dm_h.sum() + dm_f.sum() + dem_h.sum() + dem_f.sum() + burn_f + burn_h.sum()
        low, high               = 0., 4.
        for _ in range(24):
            mid                 = (low + high) / 2
            low, high           = (mid, high) if sum(x.sum() for x in self._issue(mid)) < need else (low, mid)
        wanted_k, k             = high, min(K_MAX, max(K_MIN, high))
        new_h, new_f            = self._issue(k)
        extra                   = new_h.sum() + new_f.sum() - need      # nonzero only at a K rail
        weight                  = want_h.sum() + want_f.sum()
        dm_h, dm_f              = dm_h + extra * want_h / weight, dm_f + extra * want_f / weight

        # Firms renew, grow and buy second-hand first. Owners of the firms receive or put in the rest.
        self.living            += (12 * y / people / self.first - self.living) / 60
        per_person              = self.living
        size                    = self._firm_size()
        full                    = e.capital * people * per_person * size / size.sum()
        rate                    = np.where(CLOSING, e.closing_renewal, e.firm_renewal)
        build_f                 = rate * e.firm_wear * dt * self.kf + e.invested * new_f
        build_f                += np.where(GROWING, np.maximum(0, full - self.kf) / 24, 0)
        from_homes              = e.invested * e.to_business * new_h[~RETIRED].sum()
        build_f                += from_homes * np.where(CLOSING, 0, self.kf) / (self.kf * ~CLOSING).sum()
        paid_f                  = build_f.sum() - min(used, build_f.sum())
        dividends               = e.capital_share * y + new_f.sum() - paid_f - burn_f - dm_f.sum() - dem_f.sum() + from_homes

        # Households: wages, pensions and dividends, less homes, savings and BUCK balances.
        wages                   = (1 - e.capital_share) * y * workers / workers.sum()
        pensions                = e.pension * wages.sum() / workers.sum() * self.n * RETIRED
        owners                  = self.savings + .2 * self.n
        income                  = wages * (1 - pensions.sum() / wages.sum()) + pensions + dividends * owners / owners.sum()
        rate                    = np.where(RETIRED, e.retired_renewal, e.home_renewal)
        full                    = e.homes * per_person * self.n * np.minimum(1, .5 + (AGES - 24) / 40)
        build_h                 = rate * e.home_wear * dt * self.home
        build_h                += np.where(YOUNG, np.maximum(0, full - self.home) / 60, 0)
        build_h                 = np.minimum(build_h, .4 * np.maximum(income, 0))
        build_h                += e.invested * (1 - e.to_business) * new_h * ~RETIRED
        put_in                  = e.invested * e.to_business * new_h * ~RETIRED
        left                    = np.maximum(1, LAST_AGE + 1 - AGES)
        ds                      = np.where(RETIRED, -self.savings * dt / left, e.saving * np.maximum(income, 0))
        stored                  = (1 - e.reach * e.buck_savings) * ds
        spent                   = income + new_h - build_h - put_in - stored - dm_h - dem_h - burn_h

        assert abs(spent.sum() + build_h.sum() + paid_f + stored.sum() - y) < 1e-6 * y, "goods do not balance"
        self.home               = self.home * (1 - e.home_wear * dt) + build_h
        self.kf                 = self.kf * (1 - e.firm_wear * dt) + build_f
        self.savings           += ds
        self.spent              = .9 * self.spent + .1 * np.maximum(spent, 0)
        self.dh, self.df        = self.dh + new_h, self.df + new_f
        self.mh, self.mf        = self.mh + dm_h, self.mf + dm_f
        self.tfp               *= (1 + e.technology) ** dt
        self.price             *= (1 + e.home_price_drift) ** dt
        self.month             += 1
        shortfall               = self._year_end(cover) if self.month % 12 == 0 else 0.
        held, issued            = self.mh.sum() + self.mf.sum() + self.fund, self.dh.sum() + self.df.sum()
        assert abs(held - issued) < 1e-6 * issued, "BUCK held does not equal BUCK issued"

        vh, vf                  = self.value()
        payoff_h, payoff_f      = self.dh - cover * self.ch, self.df - cover * self.cf
        share                   = lambda count, over, who: float(count[who & over].sum() / count[who].sum())  # noqa: E731
        self.stats              = dict(
            k=k, wanted_k=wanted_k, gap=held_gap(self), output=12 * y, per_person=12 * y / people,
            issued=issued / (12 * y), homes=vh.sum() / (12 * y), capital=vf.sum() / (12 * y),
            invested=(build_h.sum() + paid_f) / y, consumed=spent.sum() / y, coverage=cover, least_spent=float((spent / self.n).min() / (y / people)),
            lost=(lost * 12 + shortfall) / issued, retired_over_limit=share(self.n, payoff_h > k * e.pledged * vh, RETIRED),
            closing_over_limit=share(self.firms, payoff_f > k * e.pledged * vf, CLOSING),
            closing_under_water=share(self.firms, payoff_f > vf, CLOSING),
            retired_under_water=share(self.n, payoff_h > vh, RETIRED))
        return self.stats

    def _year_end(self, cover):
        """Everyone is a year older. The oldest homes pass, with their liens, to the
        new households. The oldest firms sell up and settle what they owe."""
        self.entrants          *= 1 + self.e.population
        for name in ("home", "savings", "mh", "dh", "ch", "spent"):
            a                   = getattr(self, name)
            setattr(self, name, np.concatenate(([a[-1]], a[:-1])))
        self.n                  = np.concatenate(([self.entrants], self.n[:-1]))
        # A closing firm's assets and cash go to the firms still growing, which settle its BUCK.
        assets, cash, owed, claim = (x[-1] for x in (self.kf, self.mf, self.df, self.cf))
        relief                  = cover * claim
        for name in ("kf", "mf", "df", "cf"):
            a                   = getattr(self, name)
            setattr(self, name, np.concatenate(([0.], a[:-1])))
        self.firms              = np.concatenate(([self.entrants], self.firms[:-1]))
        self.kf[0]             += assets
        self.mf[0]             += cash
        settled                 = min(owed - relief, self.mf.sum() * .5)
        self.fund              -= relief
        self.mf                -= settled * self.mf / self.mf.sum()
        self.df[0]             += owed - relief - settled
        return max(0., owed - relief - assets)


def held_gap(w):
    want                        = sum(x.sum() for x in w._targets())
    return float((w.mh.sum() + w.mf.sum()) / want - 1)


def run(economy: Economy, years=30, settle=100, base: Economy | None = None):
    """Settle a steady economy with the same demand for BUCK, then switch to `economy`. Yearly rows."""
    start                       = base or replace(economy, **{k: v for k, v in asdict(Economy()).items() if k in DIALS})
    w                           = World(start)
    for _ in range(settle * 12):
        w.step()
    w.e                         = economy
    first                       = w.stats["per_person"]
    rows                        = []
    for year in range(years + 1):
        if year:
            months              = [w.step() for _ in range(12)]
            rows.append({k: float(np.mean([m[k] for m in months])) for k in months[0]} | dict(year=year))
        else:
            rows.append(dict(w.stats, year=0))
        rows[-1]["growth"]      = rows[-1]["per_person"] / first
    return rows


DIALS = ("retired_use", "home_renewal", "retired_renewal", "firm_renewal", "firm_repay", "mature_use", "closing_renewal", "invested", "to_business", "population",
         "land", "home_price_drift", "failure", "technology", "firm_wear")


def savings_for(economy, target=.5, years=30, **run_args):
    """Share of savings that must be kept in BUCK for K to average `target` in the last ten years. None if none does."""
    k                           = lambda s: np.mean([r["wanted_k"] for r in run(replace(economy, buck_savings=s), years, **run_args)[-10:]])  # noqa: E731
    low, high                   = 0., 1.
    if k(high) < target:
        return None
    if k(low) > target:
        return 0.
    for _ in range(12):
        mid                     = (low + high) / 2
        low, high               = (mid, high) if k(mid) < target else (low, mid)
    return high


def main():
    parser                      = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--dials", action="store_true", help="also change one setting at a time")
    parser.add_argument("--years", type=int, default=30)
    parser.add_argument("--json")
    args                        = parser.parse_args()
    economies                   = ECONOMIES + (CHANGES if args.dials else ())
    with ProcessPoolExecutor() as pool:
        runs                    = pool.map(run, economies, [args.years] * len(economies))
        needs                   = pool.map(savings_for, ECONOMIES, [.5] * len(ECONOMIES), [args.years] * len(ECONOMIES))
        out                     = [(e, rows) for e, rows in zip(economies, runs, strict=True)]
        print("| Economy | K at start | Year 10 | End | Output a person | BUCK over output | Homes, firms over output "
              "| Closing firms over limit, under water | Lost a year |")
        for e, rows in out:
            a, m, z             = rows[0], rows[min(10, args.years)], rows[-1]
            print(f"| {e.name} | {a['k']:.3f} | {m['k']:.3f} | {z['k']:.3f} | {z['growth']:.2f} | {z['issued']:.2f} "
                  f"| {z['homes']:.2f}, {z['capital']:.2f} | {z['closing_over_limit']:.0%}, {z['closing_under_water']:.0%} | {z['lost']:.2%} |")
        for e, need in zip(ECONOMIES, needs, strict=True):
            print(f"{e.name}: K 0.5 needs " + ("more than all savings" if need is None else f"{need:.0%} of savings") + " in BUCK")
    if args.json:
        with open(args.json, "w") as f:
            json.dump([dict(settings=asdict(e), years=rows) for e, rows in out], f, indent=1)


if __name__ == "__main__":
    main()
