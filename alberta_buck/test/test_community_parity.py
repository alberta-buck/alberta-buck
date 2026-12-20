"""Exercise the same opening books and decision rules without EVM price drift."""

import json
from pathlib import Path
import shutil
import subprocess

import pytest

from alberta_buck.sim import experiment, household_policy as policy
from alberta_buck.sim.household_calendar import mortgage_payment
from alberta_buck.sim.operating_economy import operating_settings

ROOT = Path(__file__).resolve().parents[2]
ECONOMY = ROOT / "alberta_buck/sim/experiments/economy.toml"
POP = "HouseholdPopulationAgent"


def test_mature_community_round_trip(tmp_path):
    exp = experiment.load(ECONOMY, ["scenario.community=mature", "scenario.operating_farm=False",
                                    f"agents.{POP}.debtor_rate=3"])
    pop = policy.population(exp.agents[POP])
    assert sum(m["represented"] for m in pop["opening_members"]) == 17
    assert len(pop["opening_members"]) == 9
    operating = operating_settings(exp.scenario, [pop])
    assert operating.initial_citizens == 150
    assert operating.annual_micros == 90_000_000
    assert not operating.farm
    path = tmp_path / "resolved.toml"
    path.write_text(experiment.to_toml(exp.cfg))
    assert experiment.load(path).cfg == exp.cfg


def test_circulation_preset_round_trip(tmp_path):
    defaults = dict(
        operating_income_usd=37_500, operating_adoption_start_pct=10, operating_adoption_end_pct=10,
        operating_adoption_days=0, operating_short_days=14, operating_mid_days=7,
        operating_business_days=27, operating_external_budget_usd=0, operating_external_days=365,
    )
    assert not defaults.keys() & experiment.load(ECONOMY).scenario.keys()
    pinned = experiment.load(ECONOMY, ["scenario.circulation=v1"])
    assert {key: pinned.scenario[key] for key in defaults} == defaults

    source = tmp_path / "input.toml"
    source.write_text(
        '[scenario]\ncommunity = "mature"\ncirculation = "v1"\n'
        "operating_income_usd = 50000\noperating_adoption_start_pct = 3\n"
    )
    exp = experiment.load(source, ["scenario.operating_adoption_start_pct=5"])
    assert {key: exp.scenario[key] for key in defaults} == defaults | {
        "operating_income_usd": 50_000, "operating_adoption_start_pct": 5,
    }
    assert "circulation" not in exp.scenario
    assert len(exp.agents[POP]["opening_members"]) == 9
    resolved = tmp_path / "resolved.toml"
    resolved.write_text(experiment.to_toml(exp.cfg))
    assert experiment.load(resolved).cfg == exp.cfg
    with pytest.raises(ValueError, match="unknown scenario.circulation"):
        experiment.load(source, ["scenario.circulation=unknown"])


# Load the browser's preset independently. Exercise real population construction
# with just the EVM bindings stubbed, then probe both sides of retirement.
PROBE = """
import { communitySettings } from "./core/js/sandbox/src/savings/community.js";
import { SavingsWorld } from "./core/js/src/scenarios/savings-world.js";
import { HouseholdPopulationAgent } from "./core/js/src/agents/credit-household.js";
import { stage, drawdownShare, netWalletTarget, paydown, firstPayday } from "./core/js/src/agents/household-policy.js";
const sets = communitySettings({"scenario.community": "mature", "scenario.borrower": ""});
const sim = new SavingsWorld({sets});
const pop = new HouseholdPopulationAgent({...sim.population, days: 1827, seed: sim.seed, settings: sim.settings,
  makeAccount: member => ({address:member})});
const world = {tokens:[{}], proxyFor:async()=>{}, pledgeInsured:async()=>{}, K:async()=>750000000000000000n};
for (let d = 0; d < 1827; d++) {
  world.bvib = async () => d % 180 < 90 ? 990000000000000000n : 1010000000000000000n;
  await pop.morning(world, d);
}
const arrivals = pop.members.filter(a => !a.label).map(a => [a.arrive_day, a.member, a.p.age]);
const roster = pop.members.filter(a => a.label).map(a => ({
  id: a.member, label: a.label, represented: a.represented, sale: a.divestDay, p: a.p,
  mortgage: String(a.mortgage0), payment: String(a.payment), income: String(a.incomeAnnual), payday: firstPayday(0,a.p.pay_day),
  stages: [0,365,366,1825].map(d => [stage(a.p,0,d), drawdownShare(a.p,0,d)]),
  wallet: String(netWalletTarget(980000000000000000n,180,36000,a.p)),
  paydown: [0,.01,.03,.05].map(d => Math.trunc(1e9*paydown(Math.max(0,d-a.p.retire_disc),a.p))),
}));
console.log(JSON.stringify({roster, arrivals, citizenRate: String(sim.operatingSettings.annualMicros)}));
"""


@pytest.mark.skipif(not shutil.which("node") or not (ROOT / "core/js/node_modules/viem").exists(),
                    reason="requires the JS simulation dependencies")
def test_mature_community_python_and_javascript_agree():
    result = subprocess.run(["node", "--input-type=module", "-e", PROBE], cwd=ROOT, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    exp = experiment.load(ECONOMY, ["scenario.community=mature"])
    settings = {k: v for k, v in exp.agents[POP].items() if k in policy.DEFAULTS}
    observed = json.loads(result.stdout)
    pop = policy.population(exp.agents[POP])
    assert int(observed["citizenRate"]) == operating_settings(exp.scenario, [pop]).annual_micros
    # Alternate 90-day premiums and discounts at fixed K. Compare the actual
    # JS morning scheduler with the Python policy, independently of market fills.
    state = policy.arrival_state(41404, "0")
    arrivals = []
    for day in range(1827):
        bvib = .99 if day % 180 < 90 else 1.01
        for role, k in policy.arrivals_step(state, 41404, "0", day, 1827, bvib, .75, pop):
            name = f"0/{role}/{k}"
            ages = pop["young_age" if role == "debtor" else "middle_age"]
            age = policy.profile(41404, name, settings | {"role": role, "age": ages})["age"]
            arrivals.append([day, name, age])
    assert observed["arrivals"] == arrivals
    for m, js in zip(pop["opening_members"], observed["roster"], strict=True):
        role = m["role"]
        name = f"0/{role}/named-{m['id']}"
        p = policy.profile(41404, name, settings | m["settings"] | {"role": role}, represented=m["represented"])
        assert js["id"] == name
        assert js["p"] == p, name
        assert js["label"] == m["label"] and js["represented"] == m["represented"]
        assert js["sale"] == m.get("sale_day")
        face = int(p["home_k"] * 1000 * 10**6)
        assert int(js["mortgage"]) == (int(face * p["ltv"]) if role == "debtor" else 0)
        assert int(js["payment"]) == mortgage_payment(int(js["mortgage"]), p["apr"], p["mortgage_payments"])
        assert int(js["income"]) == (int(p["invest_income_k"] * 1000 * 10**6) if role == "investor"
                                      else int(face * p["income_frac"]))
        assert js["payday"] == policy.first_payday(0, p["pay_day"])
        assert js["stages"] == [[policy.stage(p, 0, d), policy.drawdown_share(p, 0, d)] for d in (0, 365, 366, 1825)]
        assert int(js["wallet"]) == policy.net_wallet_target(98 * 10**16, 180, 36000, p)
        assert js["paydown"] == [int(1e9 * policy.paydown(max(0, d - p["retire_disc"]), p)) for d in (0, .01, .03, .05)]


def test_business_loan_and_arrival_stop(tmp_path):
    exp = experiment.load(ECONOMY, ["scenario.community=mature", "scenario.business_borrowers=9",
                                   f"agents.{POP}.arrival_days=1"])
    pop = policy.population(exp.agents[POP])
    loan = pop["opening_members"][-1]
    assert loan["id"] == "business-owners" and loan["represented"] == 9
    assert loan["settings"]["mortgage_payments"] == 180
    state = policy.arrival_state(41404, POP)
    policy.arrivals_step(state, 41404, POP, 0, 5, 1., .5, pop)
    past = dict(state["intensity"])
    assert past["debtor"] > 0
    assert not policy.arrivals_step(state, 41404, POP, 1, 5, .8, .9, pop)
    assert past == state["intensity"]
    path = tmp_path / "resolved.toml"
    path.write_text(experiment.to_toml(exp.cfg))
    assert experiment.load(path).cfg == exp.cfg
