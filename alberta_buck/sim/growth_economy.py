"""Which behaviours decide where K settles, and what do they do to BVIB on the way?

    python -m alberta_buck.sim.growth_economy [--years 30] [--json PATH]

A monthly model of one closed economy, measured in BUCKs of constant purchasing
power. Households (by age, 25-89) and firms (by age, 0-39) each keep an asset
book, a BUCK balance, issued principal and an accrued Jubilee claim. Assets
wear out, are renewed from income, and grow from what new BUCKs and new shares
buy. Output comes from workers and firms' assets. Homes add none.

Households keep `cash_months` of spending in BUCKs and `basket_months` in the
BuckBasket. The basket stores goods and holds no BUCKs, because it issues what
it pairs. Everything else they save buys shares of the firms.

`neutral()` settles one economy at K 0.5 and BVIB 1. `run(**changes)` copies it,
changes some settings and continues, so one lever moves at a time. K follows
the limit at which owners would issue exactly the BUCKs people want to hold,
closing 1 / K_MONTHS of the gap a month within [K_MIN, K_MAX]. BVIB is read off
the difference: 1% more BUCKs than people want makes the basket cost 1% more.

Every BUCK issued is held by someone or by the Jubilee fund, and every month's
output is consumed, invested or stored. `step` checks both.

This is a map of directions and sizes, not a forecast. The settings are round
assumptions, and `pledged` is chosen to make K 0.5. Household stages match
household_policy (retire at 65).
"""
from __future__ import annotations

import argparse
import copy
import functools
import json
from concurrent.futures import ProcessPoolExecutor
from dataclasses import asdict, dataclass, replace

import numpy as np

K_MIN, K_MAX                    = .10, .90
UTILIZATION                     = .95           # owners stop short of the limit, as in the sandbox
RELIEF                          = .02           # yearly claim on principal and yearly demurrage on balances
K_MONTHS                        = 6             # K closes a sixth of its gap a month
FIRST_AGE, RETIRE_AGE, LAST_AGE = 25, 65, 89
FIRM_LIFE                       = 40
USUAL_YIELD                     = .03
LAND_COST                       = .04           # yearly, besides the yield: property tax and risk
PREMIUM                         = .0025         # yearly insurance on what is accepted
PUBLIC, PUBLIC_WEAR             = .7, .03       # public works there already, in years of output, and yearly wear
BUILD_YEARS                     = 2             # firms close the gap to the assets they want over this long
AGES                            = np.arange(FIRST_AGE, LAST_AGE + 1)
FIRM_AGES                       = np.arange(FIRM_LIFE)
YOUNG, RETIRED                  = AGES < 45, AGES >= RETIRE_AGE
MIDDLE                          = ~YOUNG & ~RETIRED
GROWING, CLOSING                = FIRM_AGES < 10, FIRM_AGES >= 28
MATURE                          = ~GROWING & ~CLOSING


@dataclass(frozen=True)
class Economy:
    # What new BUCKs buy. The rest is consumed.
    to_firms: float             = .15           # share that adds to firms' assets
    to_homes: float             = .15           # share of households' that adds to their homes
    # Renewal is spending on assets over their wear. Below 1 they run down.
    home_renewal: float         = 1.            # working households
    retired_renewal: float      = .3
    firm_renewal: float         = 1.            # growing and mature firms
    closing_renewal: float      = .2
    # Appetite to issue: the share of the limit each stage uses. Closing firms never redraw.
    pledged: float              = .193          # share of assets insured for BUCKs, besides what BUCKs bought. Sets K 0.5
    reluctance: float           = 0.            # above 0, owners insure when it pays: the yearly gain, as a share of an asset, that wins them all
    insurance: float            = PREMIUM       # yearly cost, as a share of the asset
    borrowing: float            = .03           # yearly cost, after inflation, of the loans that BUCKs replace
    borrowers: float            = 0.            # above 0, the share of assets with a loan against them. Owners insure once K covers
                                                # their whole loan, and issue that much. Loans run evenly from nothing to `most_owed`
    firms_borrow: float         = 0.            # the same share for firms, if not `borrowers`
    most_owed: float            = .8            # of an asset's value
    young_use: float            = 1.
    middle_use: float           = .5
    retired_use: float          = 0.            # above 0, retired owners draw on their homes to live
    growing_use: float          = 1.
    mature_use: float           = .7            # of the mature firms that redraw
    repaying: float             = 0.            # share of mature firms that repay 20% a year and never redraw
    middle_repay: float         = .03           # principal middle-aged households repay a year
    bargain: float              = 5.            # extra yearly repayment for each 100% that the BUCK is cheap
    # Demand for BUCKs.
    reach: float                = 1.            # share of payments made in BUCKs
    cash_months: float          = 2.            # months of spending households keep in BUCKs
    basket_months: float        = 6.            # and in the basket
    firm_days: float            = 36.
    # The real economy.
    saving: float               = .10           # workers' income put into shares
    population: float           = .01           # growth a year in new households
    technology: float           = .01
    capital_share: float        = .30
    home_wear: float            = .02
    firm_wear: float            = .075
    homes: float                = 2.            # buildings per person at 45, in years of output per person
    land: float                 = .8
    capital: float              = 1.5           # assets a growing firm builds towards, same unit
    home_price_drift: float     = 0.            # homes and land against the basket, a year
    failure: float              = .03           # firms that fail in a year
    recovery: float             = .5            # value recovered from a failed firm's assets
    owner_return: float         = 0.            # what firms' owners need on their own money. Above 0, firms buy what earns it
    repay_rate: float           = .2            # principal a firm that repays retires a year
    pension: float              = .35           # of the average wage, paid by workers
    # The price of time: a yearly yield, after inflation and default insurance, that rises while
    # projects and firms want more than savers offer. Off at 0. The responses are for each 1% it moves.
    yield_speed: float          = 0.            # how far it moves in a year when the two differ by 1% of output, in %
    risk_premium: float         = .09           # what firms need above it on a whole project. 3% and 9% make Poterba & Summers' 12%
    pass_through: float         = 1.            # how much of a change in it firms act on. Surveys say little
    saving_response: float      = .05           # more saved
    money_elasticity: float     = .45           # money held falls with its cost, 2% demurrage plus the yield. Benati et al. find 0.3 to 0.6
    launch_response: float      = .2            # fewer projects
    land_response: float        = 1.            # 1 if land is worth its future rents, 0 if its price ignores the yield
    # Expectation, memory and chance.
    expecting: float            = 0.            # money people shed for each 1% they expect the BUCK to cheapen in a year, in %. An
                                                # elasticity of 0.45 at a cost of 5% a year makes 9
    anchored: float             = 1.            # share who expect it back at one basket in a year. The rest expect the last trend to go on
    trust: float                = 0.            # how fast payments in BUCKs spread, a year, while the price is steady. Lost faster when it is not
    unsteady_output: float      = 0.            # spread of yearly luck in output, and in money wanted, each lasting about two years
    unsteady_money: float       = 0.
    hours: float                = 1.            # worked, against today's
    idle: float                 = 0.            # share of output that people without work could add, if projects employ them
    # Projects: BUCK bonds raise the whole cost at launch, the money is spent as work is done, and
    # the finished homes and businesses are sold to citizens. Yields are net of default insurance.
    launch: float               = 0.            # new projects a year, as a share of output
    launch_timing: float        = 0.            # how much faster they launch for each 1% that the BUCK is cheap
    build_time: float           = 3.
    public: float               = .3            # share that builds roads and hospitals, repaid from taxes over `maturity`
    business: float             = .4            # share that builds businesses. The rest builds homes
    creates: float              = 1.            # share of the money that builds anything. The rest is consumed, and taxes repay it
    maturity: float             = 10.
    crowding: float             = .5            # share of the money that would otherwise have bought firms' shares
    dealers: float              = 0.            # share of bonds held by owners who issue BUCKs to buy them. Savers hold the rest


@dataclass(frozen=True)
class Lever:
    field: str
    title: str
    doses: tuple
    unit: str                   = ""
    percent: bool               = False

    def label(self, dose):
        return f"{dose:.1%}".replace(".0%", "%") if self.percent else f"{dose:g}"

    @property
    def name(self):
        return self.title + (f" ({self.unit})" if self.unit else "")


NEUTRAL                         = Economy()
# Every element on. Money, homes, loans, investment and the yield are near Canada's in 2025.
CANADA                          = replace(NEUTRAL, cash_months=5., saving=.13, land=1.6, borrowers=.71, firms_borrow=.95, middle_use=1., mature_use=1.,
                                          owner_return=.28, repay_rate=.075, yield_speed=1., expecting=9.)
LEVERS                          = {lever.field: lever for lever in (
    Lever("cash_months", "BUCKs kept as cash", (.5, 1., 2., 4., 8.), "months"),
    Lever("pledged", "Assets insured for BUCKs", (.1, .15, .193, .3, .4), percent=True),
    Lever("repaying", "Mature firms that repay", (0., .25, .5, .75, 1.), percent=True),
    Lever("to_firms", "New BUCKs put into firms", (0., .15, .35, .6, .85), percent=True),
    Lever("to_homes", "New BUCKs put into homes", (0., .15, .35, .6, .85), percent=True),
    Lever("retired_use", "Limit drawn by the retired", (0., .25, .5, .75, 1.), percent=True),
    Lever("home_price_drift", "Home prices against the basket", (-.01, 0., .01, .02, .03), "a year", percent=True),
    Lever("technology", "Technology growth", (0., .005, .01, .02, .03), "a year", percent=True),
    Lever("firm_renewal", "Firms' renewal over wear", (.4, .7, 1., 1.3, 1.6)),
    Lever("reach", "Payments made in BUCKs", (.25, .5, 1.), percent=True),
)}
# Whole economies that move several levers.
MIXES                           = {
    "retiring": dict(home_renewal=.6, firm_renewal=.6, to_firms=0., to_homes=0., retired_use=.5, population=-.01),
    "home-building": dict(home_renewal=1.3, to_homes=.8, to_firms=0.),
    "business-building": dict(firm_renewal=1.3, to_firms=.8, to_homes=0.),
    "business-building, repaying": dict(firm_renewal=1.3, to_firms=.8, to_homes=0., repaying=1.),
}


class World:
    def __init__(self, e: Economy):
        self.e, self.month      = e, 0
        self.time_price         = USUAL_YIELD
        self.seen               = 0.            # yearly change in BVIB that people expect
        self.drift              = 0.            # and have seen lately
        self.last_bvib          = 1.
        self.reach              = e.reach
        self.luck               = np.zeros(2)   # of output and of money wanted
        self.rng                = np.random.default_rng(7)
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
        self.shares             = np.where(RETIRED, (LAST_AGE + 1 - AGES) / 25, (AGES - 25) / 40) * self.n
        self.shares            /= self.shares.sum()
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
        self.bh, self.bf        = zero(AGES), zero(FIRM_AGES)           # assets that BUCKs bought, all insured
        self.basket             = e.basket_months * self.spent
        self.income             = .8 / 12 * self.n
        self.closed             = [0., 0.]      # principal of firms that closed, and its monthly settlement
        self.under_way          = []            # projects: [cost, months done, months needed]
        self.mb = self.dd       = 0.            # BUCKs raised for work not yet done, and BUCKs issued to buy bonds
        self.public_owed        = 0.            # bonds that taxes repay
        self.public_built       = 0.            # beyond the public works there already
        self.k, self.trend      = .5, 0.
        self.pledged            = e.pledged
        self.firms_pledged      = e.pledged
        self.stats, self.first  = {}, None

    def _firm_size(self):
        return self.firms * np.where(GROWING, (FIRM_AGES + 1) / 10, np.where(CLOSING, .8 ** (FIRM_AGES - 27.), 1.))

    def _targets(self):
        e                       = self.e
        reach                   = (self.reach if e.trust else e.reach) * np.exp(self.luck[1]) * np.exp(-min(1.5, max(-1.5, e.expecting * self.seen)))
        if e.yield_speed:
            reach              *= ((RELIEF + USUAL_YIELD) / max(.005, RELIEF + self.time_price)) ** e.money_elasticity
        h                       = reach * e.cash_months * self.spent
        f                       = reach * e.firm_days / 365 * 12 * self.output * self.kf / self.kf.sum()
        return h, f

    @property
    def land(self):
        worth                   = ((USUAL_YIELD + LAND_COST) / (max(-.02, self.time_price) + LAND_COST)) ** self.e.land_response if self.e.yield_speed else 1.
        return self.e.land * self.n * self.living * worth

    def value(self):
        """What each group owns."""
        return self.price * (self.home + self.land), self.kf

    def insured(self):
        """What each group has insured for BUCKs."""
        (vh, vf), p, q          = self.value(), self.pledged, self.firms_pledged
        return p * vh + (1 - p) * np.minimum(vh, self.price * self.bh), q * vf + (1 - q) * np.minimum(vf, self.bf)

    def coverage(self):
        claims                  = self.ch.sum() + self.cf.sum()
        return min(1., self.fund / claims) if claims > 0 else 1.

    def _issue(self, k):
        e                       = self.e
        vh, vf                  = self.insured()
        if e.borrowers:
            # Assets that BUCKs bought are issued against in full, and the rest only for the loans they replace.
            (ah, af), p, q      = self.value(), self.pledged, self.firms_pledged
            spare               = 1 - min(.5, e.most_owed / (2 * max(1e-9, UTILIZATION * k)))
            vh, vf              = vh - spare * p * np.maximum(0, ah - self.price * self.bh), vf - spare * q * np.maximum(0, af - self.bf)
        uh                      = np.where(YOUNG, e.young_use, np.where(MIDDLE, e.middle_use, e.retired_use))
        uf                      = np.where(GROWING, e.growing_use, np.where(MATURE, e.mature_use * (1 - e.repaying), 0.))
        limit                   = UTILIZATION * k
        return (np.maximum(0, uh * limit * vh - self.dh) / 6, np.maximum(0, uf * limit * vf - self.df) / 6)

    def _lent_share(self, k):
        """The part of firms' new assets that new BUCKs pay for. Shares pay for the rest."""
        e, limit                = self.e, min(1., UTILIZATION * k)
        if not (e.yield_speed and e.borrowers):
            return limit
        covered                 = min(1., limit / e.most_owed)          # as for the assets they have: only loans that K covers whole
        return (e.firms_borrow or e.borrowers) * covered * min(limit, e.most_owed) / 2

    def _worthwhile(self, k):
        """Assets firms add this month because they pay at this K, or let go because they
        do not. New BUCKs fund the share K allows, and owners need `owner_return` on the rest."""
        e                       = self.e
        if not e.owner_return:
            return np.zeros(FIRM_LIFE)
        issued                  = min(1., UTILIZATION * k)
        cost                    = e.firm_wear + (1 - issued) * e.owner_return + issued * e.insurance
        if e.yield_speed:
            # A project must earn the yield and its risk. BUCKs save the yield on what they fund, and earn relief.
            needs               = USUAL_YIELD + e.pass_through * (self.time_price - USUAL_YIELD)
            issued              = self._lent_share(k)
            cost                = e.firm_wear + max(.02, needs + e.risk_premium - issued * (needs + RELIEF - e.insurance))
        earns                   = e.capital_share * 12 * self.output / self.kf.sum()
        gap                     = (earns / cost) ** (1 / (1 - e.capital_share)) - 1
        return np.where(CLOSING, 0, self.kf) * max(gap / BUILD_YEARS, -e.firm_renewal * e.firm_wear) / 12

    def _projects(self, y):
        """Launch, work and finish. Returns this month's launches, work done and completions, at cost."""
        e                       = self.e
        cheap                   = 100 * held_gap(self)
        dear                    = np.exp(-e.launch_response * 100 * (self.time_price - USUAL_YIELD)) if e.yield_speed else 1.
        launched                = e.launch * y * min(3., max(0., 1 + e.launch_timing * cheap) * dear)
        if launched:
            self.under_way.append([launched, 0, max(1, round(12 * e.build_time))])
        done                    = finished = 0.
        for project in self.under_way:
            project[1]         += 1
            done               += project[0] / project[2]
            finished           += project[0] * (project[1] == project[2])
        self.under_way          = [p for p in self.under_way if p[1] < p[2]]
        return launched, done, finished

    @property
    def wip(self):
        return sum(cost * done / months for cost, done, months in self.under_way)

    def _public_lift(self):
        """Output against what the public works already there allow. Bom & Ligthart (2014) average 0.106."""
        there                   = PUBLIC * self.living * self.n.sum()
        return (1 + self.public_built / there) ** .1

    def _remember(self, dt):
        """What people have come to expect of prices, how far they trust the BUCK, and luck."""
        e, bvib                 = self.e, 1 + held_gap(self)
        if e.expecting:
            self.drift         += (12 * (bvib - self.last_bvib) - self.drift) * dt / .5     # formed over about six months
            self.seen           = (1 - e.anchored) * self.drift         # those who trust it act on the price itself: see held_gap
        self.last_bvib          = bvib
        if e.trust:
            steady              = max(-3., 1 - abs(bvib - 1) / .03)
            self.reach         += e.trust * self.reach * (1.02 - self.reach) * steady * dt
            self.reach          = min(1., max(.02, self.reach))
        if e.unsteady_output or e.unsteady_money:
            keep                = np.exp(-dt / 2)
            self.luck           = keep * self.luck + np.sqrt(1 - keep ** 2) * self.rng.standard_normal(2) * (e.unsteady_output, e.unsteady_money)

    def step(self):
        e, dt                   = self.e, 1 / 12
        workers                 = self.n * ~RETIRED
        # Owners take up to five years to act on what insuring their assets pays.
        gain                    = UTILIZATION * self.k * (e.borrowing + RELIEF) - e.insurance
        if e.borrowers:
            covered             = min(1., UTILIZATION * self.k / e.most_owed)
            self.pledged       += (e.borrowers * covered - self.pledged) / 60
            self.firms_pledged += ((e.firms_borrow or e.borrowers) * covered - self.firms_pledged) / 60
        else:
            self.pledged        = e.pledged if not e.reluctance else self.pledged + (min(1., max(0., gain / e.reluctance)) - self.pledged) / 60
            self.firms_pledged  = self.pledged
        self._remember(dt)
        self.output             = y = dt * self.scale * np.exp(self.luck[0]) * self.tfp * self._public_lift() * (e.hours * workers.sum()) ** (1 - e.capital_share) \
            * self.kf.sum() ** e.capital_share
        # Projects first employ people who have no work, who then add what they make.
        hired                   = min(e.idle * y, sum(cost / months for cost, _, months in self.under_way))
        self.output             = y = y + hired
        people                  = self.n.sum()
        self.first              = self.first or 12 * y / people

        # Jubilee: idle BUCKs pay the fund, principal accrues a claim, and those who redraw renew first.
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

        # Failures: the lien holder sells what is left, and insurers retire the rest of the BUCKs.
        gone                    = e.failure * dt
        owed                    = (self.df - cover * self.cf) * gone
        self.fund              -= (cover * self.cf * gone).sum()
        used                    = gone * e.recovery * self.kf.sum()     # second-hand assets for other firms
        lost                    = np.maximum(0, owed - gone * e.recovery * self.kf).sum()
        settled                 = min(self.closed)
        self.closed[0]         -= settled
        burn_f                  = owed.sum() + settled
        self.kf, self.df, self.cf, self.bf = (a * (1 - gone) for a in (self.kf, self.df, self.cf, self.bf))
        # Owners repay on a plan, and sooner when the BUCK is cheap.
        cheap                   = min(.5, e.bargain * max(0., held_gap(self))) * dt
        repay_f                 = np.where(MATURE, e.repay_rate * e.repaying * dt, 0) + cheap
        burn_f                 += (repay_f * self.df).sum()
        self.df, self.cf        = self.df * (1 - repay_f), self.cf * (1 - repay_f)
        repay_h                 = np.where(MIDDLE, e.middle_repay * dt, 0) + cheap
        burn_h                  = repay_h * self.dh
        self.ch                *= 1 - repay_h
        self.dh                -= burn_h

        # K: owners issue what holders want, plus what demurrage and repayment remove.
        want_h, want_f          = self._targets()
        total                   = want_h.sum() + want_f.sum()
        # Close any gap over three months, and learn the steady part of it, as a PID's integral does.
        # The controller sees only the price, so calmer prices make it slower.
        gap                     = (1 - (self.mh.sum() + self.mf.sum()) / total) / calm(e)
        self.trend              = min(.05, max(-.05, self.trend + .01 * gap))
        dm_h                    = (want_h - self.mh) / 3 / calm(e) + self.trend * want_h
        dm_f                    = (want_f - self.mf) / 3 / calm(e) + self.trend * want_f
        # Projects. Buyers of what is finished issue what K allows against it, and pay the rest from savings.
        launched, done, finished = self._projects(y)
        built                   = e.creates * finished
        built_p, built_f        = e.public * built, e.business * built
        built_h                 = built - built_p - built_f
        sold_c                  = built_h + built_f
        dm_b                    = launched - done
        dem_b                   = self.mb * RELIEF * dt
        # Dealers keep what they issued equal to their bonds. Relief on it is their income, and they issue it again.
        relief_d                = min(self.fund, cover * self.dd * RELIEF * dt)
        self.fund              += dem_b - relief_d
        self.public_owed       += finished - sold_c - self.public_owed * dt / e.maturity
        bonds                   = self.wip + self.mb + dm_b + self.public_owed
        new_d                   = e.dealers * bonds - (self.dd - relief_d)
        need                    = dm_h.sum() + dm_f.sum() + dem_h.sum() + dem_f.sum() + burn_f + burn_h.sum() + dm_b + dem_b - new_d
        low, high               = 0., 4.
        for _ in range(24):
            mid                 = (low + high) / 2
            offered             = sum(x.sum() for x in self._issue(mid)) + self._lent_share(mid) * np.maximum(0, self._worthwhile(mid)).sum() + UTILIZATION * mid * sold_c
            low, high           = (mid, high) if offered < need else (low, mid)
        wanted_k                = high
        self.k = k              = min(K_MAX, max(K_MIN, self.k + (high - self.k) / K_MONTHS))
        new_h, new_f            = self._issue(k)
        worthwhile              = self._worthwhile(k)
        lent                    = self._lent_share(k) * np.maximum(0, worthwhile)       # BUCKs that buy those assets
        usual, new_f            = new_f, new_f + lent
        new_c                   = UTILIZATION * k * sold_c      # issued against finished projects
        extra                   = new_h.sum() + new_f.sum() + new_c - need      # nonzero while K lags or sits at a rail
        dm_h, dm_f              = dm_h + extra * want_h / total, dm_f + extra * want_f / total

        # Firms renew, grow and buy second-hand first. Owners of the firms receive or put in the rest.
        self.living            += (12 * y / people / self.first - self.living) / 60
        per_person              = self.living
        size                    = self._firm_size()
        full                    = e.capital * people * per_person * size / size.sum()
        rate                    = np.where(CLOSING, e.closing_renewal, e.firm_renewal)
        young_h                 = ~RETIRED
        put_in                  = e.to_firms * new_h * young_h
        # Workers buy shares, first from retired owners and then newly issued to build with.
        book                    = max(1e-9, self.kf.sum() + self.mf.sum() - self.df.sum() - self.closed[0]
                                      + cover * self.cf.sum())
        left                    = np.maximum(1, LAST_AGE + 1 - AGES)
        sold                    = np.where(RETIRED, self.shares * book * dt / left, 0)
        saving                  = e.saving * np.exp(100 * e.saving_response * (self.time_price - USUAL_YIELD)) if e.yield_speed else e.saving
        bought                  = saving * np.maximum(self.income, 0) * young_h + put_in
        offered                 = bought.sum() - sold.sum()
        # With a price of time, bonds draw on the same savings as shares, and the price decides who gets them.
        crowded                 = min((1. if e.yield_speed else e.crowding) * launched, bought.sum())
        bought                  = bought * (1 - crowded / max(1e-12, bought.sum()))
        fresh                   = bought.sum() - sold.sum()
        build_f                 = rate * e.firm_wear * dt * self.kf + e.to_firms * usual + worthwhile
        build_f                += np.where(GROWING, np.maximum(0, full - self.kf) / 24, 0)
        if e.yield_speed:
            # Firms take only what pays, and return the rest to their owners.
            wanted              = (1 - self._lent_share(k)) * np.maximum(0, worthwhile).sum() + np.where(GROWING, np.maximum(0, full - self.kf) / 24, 0).sum() + launched
            self.time_price     = min(.2, max(-RELIEF, self.time_price + e.yield_speed * dt * (wanted - offered) / y))
        else:
            build_f            += max(0., fresh) * np.where(CLOSING, 0, self.kf) / (self.kf * ~CLOSING).sum()
        paid_f                  = build_f.sum() - min(used, build_f.sum())
        dividends               = e.capital_share * y + new_f.sum() + fresh - paid_f - burn_f - dm_f.sum() - dem_f.sum()

        # Households: wages, pensions and dividends, less homes, savings and BUCK balances.
        wages                   = (1 - e.capital_share) * y * workers / workers.sum()
        pensions                = e.pension * wages.sum() / workers.sum() * self.n * RETIRED
        income                  = wages * (1 - pensions.sum() / wages.sum()) + pensions + dividends * self.shares
        self.income             = income
        rate                    = np.where(RETIRED, e.retired_renewal, e.home_renewal)
        full                    = e.homes * per_person * self.n * np.minimum(1, .5 + (AGES - 24) / 40)
        build_h                 = rate * e.home_wear * dt * self.home
        build_h                += np.where(YOUNG, np.maximum(0, full - self.home) / 60, 0)
        build_h                 = np.minimum(build_h, .4 * np.maximum(income, 0))
        build_h                += e.to_homes * new_h * young_h
        stored                  = (e.basket_months * self.spent - self.basket) / 12
        # Savers fund the rest of the bonds, and everyone pays projects' demurrage in their prices.
        lent                    = launched + dem_b - new_d - new_c
        spent                   = income + new_h + sold - bought - build_h - stored - dm_h - dem_h - burn_h - lent * income / income.sum()
        self.mb, self.dd        = self.mb + dm_b, self.dd - relief_d + new_d

        assert abs(spent.sum() + build_h.sum() + paid_f + stored.sum() + done - y) < 1e-6 * y, "goods do not balance"
        self.home               = self.home * (1 - e.home_wear * dt) + build_h
        self.kf                 = self.kf * (1 - e.firm_wear * dt) + build_f
        self.basket            += stored
        needy                   = bool(e.yield_speed and e.borrowers)           # new assets join the rest, insured only when that replaces a loan
        funded                  = e.to_firms * usual + (0 if needy else 1) * np.maximum(0, worthwhile) + put_in.sum() * np.where(CLOSING, 0, self.kf) / (self.kf * ~CLOSING).sum()
        self.bf                 = self.bf * (1 - (1 - np.where(CLOSING, e.closing_renewal, 1)) * e.firm_wear * dt) + funded
        self.bh                 = self.bh * (1 - (1 - np.where(RETIRED, e.retired_renewal, 1)) * e.home_wear * dt)
        self.bh                += e.to_homes * new_h * young_h / self.price
        holdings                = self.shares * book - sold + bought
        self.shares             = holdings / holdings.sum()
        self.spent              = .9 * self.spent + .1 * np.maximum(spent, 0)
        self.dh, self.df        = self.dh + new_h, self.df + new_f
        buyers                  = self.n * ~RETIRED / workers.sum()
        firms                   = np.where(CLOSING, 0, self.kf) / (self.kf * ~CLOSING).sum()
        self.home, self.bh      = self.home + built_h * buyers / self.price, self.bh + built_h * buyers / self.price
        self.kf, self.bf        = self.kf + built_f * firms, self.bf + built_f * firms
        self.dh, self.df        = self.dh + UTILIZATION * k * built_h * buyers, self.df + UTILIZATION * k * built_f * firms
        self.public_built      += built_p - self.public_built * PUBLIC_WEAR * dt
        self.mh, self.mf        = self.mh + dm_h, self.mf + dm_f
        self.tfp               *= (1 + e.technology) ** dt
        self.price             *= (1 + e.home_price_drift) ** dt
        self.month             += 1
        shortfall               = self._year_end(cover) if self.month % 12 == 0 else 0.
        held                    = self.mh.sum() + self.mf.sum() + self.mb + self.fund
        issued                  = self.dh.sum() + self.df.sum() + self.closed[0] + self.dd
        assert abs(held - issued) < 1e-6 * issued, "BUCKs held do not equal BUCKs issued"

        (vh, vf), (ih, if_)      = self.value(), self.insured()
        payoff_h, payoff_f      = self.dh - cover * self.ch, self.df - cover * self.cf
        share                   = lambda count, over, who: float(count[who & over].sum() / count[who].sum())  # noqa: E731
        self.stats              = dict(
            k=k, wanted_k=wanted_k, bvib=1 + held_gap(self), profit=float(12 * e.capital_share * y / self.kf.sum() - e.firm_wear), output=12 * y, per_person=12 * y / people,
            issued=issued / (12 * y), homes=vh.sum() / (12 * y), capital=vf.sum() / (12 * y),
            invested=(build_h.sum() + paid_f) / y, consumed=spent.sum() / y, insured=float((ih.sum() + if_.sum()) / (vh.sum() + vf.sum())), coverage=cover, least_spent=float((spent / self.n).min() / (y / people)),
            bonds=bonds / (12 * y), unspent=self.mb / (12 * y), dealt=self.dd / (12 * y),
            consumption=12 * float(spent.sum() + (1 - e.creates) * done) / people,         # a person, with what bonds paid for
            wealth=float(self.home.sum() + self.kf.sum() + self.public_built + self.wip) / people,
            owed=float(issued + bonds) / people,
            time_price=self.time_price, reach=self.reach if e.trust else e.reach,
            housing=float(self.home.sum()) / people,
            lost=(lost * 12 + shortfall) / issued, retired_over_limit=share(self.n, payoff_h > k * ih, RETIRED),
            closing_over_limit=share(self.firms, payoff_f > k * if_, CLOSING),
            closing_under_water=share(self.firms, payoff_f > if_, CLOSING),
            retired_under_water=share(self.n, payoff_h > ih, RETIRED))
        return self.stats

    def _year_end(self, cover):
        """Everyone is a year older. The oldest homes pass, with their liens, to the
        new households. The oldest firms sell up and settle what they owe."""
        self.entrants          *= 1 + self.e.population
        for name in ("home", "bh", "shares", "basket", "income", "mh", "dh", "ch", "spent"):
            a                   = getattr(self, name)
            setattr(self, name, np.concatenate(([a[-1]], a[:-1])))
        self.n                  = np.concatenate(([self.entrants], self.n[:-1]))
        # A closing firm's assets and cash go to the firms still growing, which
        # settle its BUCKs over the next year.
        assets, cash, owed, claim = (x[-1] for x in (self.kf, self.mf, self.df, self.cf))
        relief                  = cover * claim
        for name in ("kf", "bf", "mf", "df", "cf"):
            a                   = getattr(self, name)
            setattr(self, name, np.concatenate(([0.], a[:-1])))
        self.firms              = np.concatenate(([self.entrants], self.firms[:-1]))
        self.kf[0]             += assets
        self.mf[0]             += cash
        self.fund              -= relief
        self.closed[0]         += owed - relief
        self.closed[1]          = self.closed[0] / 12
        return max(0., owed - relief - assets)


def calm(e):
    """How far people who expect the BUCK back at one basket cut a price move: they hold more while it is cheap."""
    return 1 + e.expecting * e.anchored


def held_gap(w):
    """BVIB less 1: the price at which people hold the BUCKs there are."""
    want                        = sum(x.sum() for x in w._targets())
    return float((w.mh.sum() + w.mf.sum()) / want - 1) / calm(w.e)


@functools.cache
def neutral(economy=NEUTRAL, settle=120):
    """The common starting point: an economy left alone until nothing drifts."""
    w                           = World(economy)
    for _ in range(settle * 12):
        w.step()
    return w


def run(years=30, start=NEUTRAL, **changes):
    """Monthly statistics from the neutral start, with some settings moved in equal
    steps over the first year. Row 0 is the last month before the change."""
    w                           = copy.deepcopy(neutral(start))
    before                      = w.stats
    rows                        = [before]
    for month in range(12 * years):
        done                    = min(1., (month + 1) / 12)
        w.e                     = replace(start, **{f: (1 - done) * getattr(start, f) + done * v for f, v in changes.items()})
        rows.append(w.step())
    return {key: np.array([r[key] for r in rows]) for key in before} | dict(
        year=np.arange(len(rows)) / 12, growth=np.array([r["per_person"] for r in rows]) / before["per_person"])


def dose(field, doses=None, years=30):
    """One run for each dose of a lever."""
    return {d: run(years, **{field: d}) for d in doses or LEVERS[field].doses}


def end(result, key="k"):
    """The mean of a run's last year."""
    return float(np.mean(result[key][-12:]))


def dose_for(field, low, high, target=.5, years=30, **others):
    """The dose, between `low` and `high`, that ends at K `target`. None if neither side reaches it."""
    k                           = lambda d: end(run(years, **others, **{field: d}), "wanted_k")      # noqa: E731
    rising                      = k(high) > k(low)
    if not min(k(low), k(high)) <= target <= max(k(low), k(high)):
        return None
    for _ in range(12):
        mid                     = (low + high) / 2
        low, high               = (mid, high) if (k(mid) < target) == rising else (low, mid)
    return (low + high) / 2


def main():
    parser                      = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--years", type=int, default=30)
    parser.add_argument("--json")
    args                        = parser.parse_args()
    cases                       = [("neutral", {})]
    cases                      += [(f"{v.name}: {v.label(d)}", {f: d}) for f, v in LEVERS.items() for d in v.doses]
    cases                      += list(MIXES.items())
    neutral()                                           # settle once, before the workers copy it
    with ProcessPoolExecutor() as pool:
        jobs                    = [(name, pool.submit(run, args.years, **changes)) for name, changes in cases]
        out                     = {name: job.result() for name, job in jobs}
    print("| Case | End K | Furthest BVIB | Output a person | BUCKs a person | Profit on firms' assets |")
    for name, r in out.items():
        far                     = r["bvib"][np.argmax(np.abs(r["bvib"] - 1))]
        print(f"| {name} | {end(r):.3f} | {far:.3f} | {end(r, 'growth'):.2f} "
              f"| {end(r, 'issued') * end(r, 'growth') / r['issued'][0]:.2f} | {end(r, 'profit'):.1%} |")
    if args.json:
        with open(args.json, "w") as f:
            json.dump({name: {k: v[::12].tolist() for k, v in r.items()} for name, r in out.items()}, f, indent=1)


if __name__ == "__main__":
    main()
