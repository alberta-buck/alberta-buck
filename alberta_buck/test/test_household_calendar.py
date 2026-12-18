"""Independent dated-lender vectors, shared with the JS household."""
from dataclasses import asdict
import json
from pathlib import Path

import pytest

from alberta_buck.sim.household_calendar import MortgageBook, mortgage_payment

VECTORS = json.loads((Path(__file__).resolve().parents[2] / "test/fixtures/household-calendar.json").read_text())


def test_farm_mortgage_five_years_and_full_term():
    case = VECTORS["amortization"]
    principal, rate = int(case["principal"]), int(case["apr_ppb"])
    payment = mortgage_payment(principal, rate / 10**9)
    assert payment == int(case["payment"])
    assert mortgage_payment(301, 0) == 2
    book = MortgageBook(principal, rate)
    for day in range(30, 9001, 30):
        book.advance(day)
        book.record_payment(f"month:{day:05d}", day, min(payment, book.state.balance))
    for mark in case["marks"]:
        assert asdict(book.at(mark["day"])) == {k: int(v) for k, v in mark.items()}


@pytest.mark.parametrize("case", VECTORS["cases"], ids=lambda c: c["name"])
def test_dated_mortgage_matches_independent_fraction_oracle(case):
    book = MortgageBook(int(case["principal"]), int(case["apr_ppb"]), case["start_day"])
    for step in case["steps"]:
        if "advance" in step:
            book.advance(step["advance"])
        if "pay" in step:
            p = step["pay"]
            assert book.record_payment(p["key"], p["day"], int(p["amount"])) == step.get("changed", True)
        before = book.state
        state = book.at(step["at"]) if "at" in step else book.state
        assert book.state == before
        expected = {k: v if k == "day" else int(v) for k, v in step["expected"].items()}
        assert asdict(state) == expected
        assert state.balance == book.principal + state.interest - state.paid


def test_recovery_uses_payment_day_not_discovery_day():
    timely, late, shadow = [MortgageBook(400_000_000_000, 60_000_000) for _ in range(3)]
    timely.advance(10)
    timely.record_payment("bank", 10, 100_000_000_000)
    for b in (timely, late, shadow):
        b.advance(90)
    overstated = late.state.interest
    late.record_payment("bank", 10, 100_000_000_000)
    assert late.state == timely.state
    assert late.state.interest < overstated == shadow.state.interest
    assert shadow.state.paid == 0 and shadow.state.balance > late.state.balance
    # Observation cadence cannot change the bank's interest convention.
    stepped = MortgageBook(400_000_000_000, 60_000_000)
    for day in range(1, 91):
        stepped.advance(day)
    assert stepped.state == shadow.state


def test_conflicting_or_excess_payments_do_not_rewrite_history():
    book = MortgageBook(100, 0)
    book.advance(10)
    assert book.record_payment("later", 10, 90)
    before = book.state, book.payments
    for key, day, amount, error in (("later", 10, 89, "allocation changed"),
                                     ("early", 0, 20, "effective debt"),
                                     ("future", 11, 1, "invalid"),
                                     ("zero", 10, 0, "invalid")):
        with pytest.raises(ValueError, match=error):
            book.record_payment(key, day, amount)
        assert (book.state, book.payments) == before
    assert not book.record_payment("later", 10, 90)
    detached = book.payments
    detached["later"] = (0, 1)
    assert book.payments == before[1]
    with pytest.raises(AttributeError):
        book.state = None


def test_invalid_domains_and_overflow_preserve_the_clock():
    for args in ((True, 0), (-1, 0), (2**256, 0), (1, -1), (1, 0, .5)):
        with pytest.raises(ValueError):
            MortgageBook(*args)
    book = MortgageBook(2**256 - 1, 1)
    before = book.state
    with pytest.raises(ValueError, match="overflows"):
        book.advance(1)
    assert book.state == before
    for day in (-1, .5, True, 2**53):
        with pytest.raises(ValueError):
            book.advance(day)
    book = MortgageBook(100, 0, 5)
    book.advance(10)
    with pytest.raises(ValueError, match="backwards"):
        book.advance(9)
    with pytest.raises(ValueError, match="unavailable"):
        book.at(4)


@pytest.mark.parametrize("ticks,step", [(1, 1), (7, 1), (37, 1), (1440, 1), (7, 5)])
def test_absolute_ticks_do_not_round_a_five_year_calendar_into_different_days(ticks, step):
    from alberta_buck.sim.timeline import tick_timestamp
    epoch = 1_000_000
    for day in range(0, 1827, step):
        first = tick_timestamp(epoch, day, 0, ticks, step)
        last = tick_timestamp(epoch, day, ticks - 1, ticks, step)
        assert first - epoch == day * 86400
        assert first <= last < first + step * 86400
    times = [tick_timestamp(epoch, day, tick, ticks, step) for day in (0, step) for tick in range(ticks)]
    assert all(a < b for a, b in zip(times, times[1:]))
    for args in ((epoch, -1, 0, ticks), (epoch, 0, ticks, ticks), (epoch, 0, 0, 1441),
                 (epoch, True, 0, ticks), (epoch, 0, 0, ticks, 0)):
        with pytest.raises(ValueError, match="simulation clock"):
            tick_timestamp(*args)


def test_nearly_paid_mortgage_keeps_its_remaining_amortization():
    principal = 35_000 * 10**6
    payment = mortgage_payment(principal, .05, 24)
    assert payment > mortgage_payment(principal, .05)
    assert mortgage_payment(principal, 0, 24) == (principal + 23) // 24
    for bad in (0, 1.5, True, "24", 1201):
        with pytest.raises(ValueError, match="mortgage_payments"):
            mortgage_payment(principal, .05, bad)
    book = MortgageBook(principal, 50_000_000)
    for n in range(1, 25):
        book.advance(n * 30)
        assert book.state.balance > 0
        book.record_payment(str(n), n * 30, min(payment, book.state.balance))
    assert book.state.balance == 0
    assert book.state.paid == principal + book.state.interest
