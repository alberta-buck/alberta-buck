import csv
import json
from datetime import date, timedelta

import pytest

from alberta_buck.sim.quotes import feed
from alberta_buck.sim.quotes.feed import (
    BASE_DATE,
    TOKENS,
    Observation,
    _Held,
    daily_prices,
    employment_release,
    observations,
    gen_window,
    ppi_pricing_date,
)
from alberta_buck.sim.gen_prices import _twin_names, revert_like
from alberta_buck.sim.prices import Prices, PricesIncomplete


@pytest.fixture
def cache(tmp_path):
    """Offline stand-ins for the Yahoo futures: a weekday price that rises 0.1% a day."""
    for symbol in ("GC=F", "HRC=F", "LE=F", "ZW=F"):
        path = tmp_path / f"yahoo-{symbol.replace('=', '_')}.csv"
        with path.open("w", newline="") as f:
            writer = csv.writer(f)
            writer.writerow(["date", "close"])
            day = date(2005, 1, 3)
            price = 100.
            while day < date(2026, 1, 1):
                if day.weekday() < 5:
                    writer.writerow([day.isoformat(), price])
                    price *= 1.001
                day += timedelta(days=1)
    return tmp_path


def test_publication_rules_follow_the_release_calendars():
    # December 2015: the employment report came out Friday January 8, 2016.
    assert employment_release(date(2015, 12, 1)) == date(2016, 1, 8)
    # The week containing Sunday December 13, 2015 is priced on Tuesday the 15th.
    assert ppi_pricing_date(date(2015, 12, 1)) == date(2015, 12, 15)
    assert ppi_pricing_date(date(2016, 1, 1)) == date(2016, 1, 12)


def test_monthly_observations_are_dated_when_priced_and_when_published(cache):
    obs, _ = observations("bls-ppi:ppi_steel", cache)
    december = next(o for o in obs if o.ref == date(2015, 12, 15))
    assert december.published == date(2016, 1, 14)
    assert december.value == 172.2
    obs, _ = observations("bls-cpi:food_beef", cache)
    assert all(o.ref.day == 15 and o.published.day == 13 for o in obs)
    obs, _ = observations("eia-weekly:energy_gasoline_weekly", cache)
    assert all(o.published == o.ref + timedelta(days=1) and o.ref.weekday() == 0 for o in obs[-50:])


def test_held_prices_never_interpolate():
    obs = [Observation(date(2020, 1, 15), date(2020, 2, 13), 10.), Observation(date(2020, 2, 15), date(2020, 3, 13), 20.)]
    published = _Held(obs, "published")
    observed = _Held(obs, "observed")
    assert published.at(date(2020, 2, 12)) is None
    assert published.at(date(2020, 3, 12)) == 10.
    assert published.at(date(2020, 3, 13)) == 20.
    assert observed.at(date(2020, 2, 14)) == 10.
    assert observed.at(date(2020, 2, 15)) == 20.


def test_point_composites_step_only_on_publication_and_start_from_the_base(cache):
    prices, info = daily_prices(BASE_DATE, 400, "point", "observed", cache)
    i = TOKENS.index("CNST")
    assert prices[0][i] == pytest.approx(100.)
    assert info["components"]["PAXG.gold"]["source"] == "yahoo:GC=F"
    published, _ = daily_prices(date(2015, 1, 1), 400, "point", "published", cache)
    days = [date(2015, 1, 1) + timedelta(days=k) for k in range(400)]
    changes = {days[k] for k in range(1, 400) if published[k][i] != published[k - 1][i]}
    assert changes and all(d.day == 14 for d in changes)


def test_proxy_feed_swaps_only_the_traded_components(cache):
    _, info = daily_prices(date(2015, 1, 1), 30, "proxy", "published", cache)
    sources = {k: v["source"] for k, v in info["components"].items()}
    assert sources["CNST.steel"] == "yahoo:HRC=F"
    assert sources["CNST.lumber"] == "bls-ppi:ppi_lumber"
    assert sources["FOOD.bananas"] == "bls-cpi:food_bananas"
    assert sources["NRGC.natgas"] == "eia-daily:energy_natgas_hh"
    assert sources["LABR.wage"] == "bls-ahe:wage_ahetpi"


def test_gen_window_writes_six_tapes_and_reuses_them_while_sources_match(cache, tmp_path):
    out = tmp_path / "prices"
    files, days, start, end = gen_window("2020-01-01", "2020-01-31", feed="point", out_dir=out, cache=cache)
    assert (days, start, end) == (31, date(2020, 1, 1), date(2020, 1, 31))
    names = [f"px-point-published-{s}-2020-01-31-31d.csv" for s in ("labr", "cnst", "food", "nrgc", "paxg", "cbbtc")]
    assert [p.split("/")[-1] for p in files] == names
    manifest = out / "px-point-published-manifest-2020-01-31-31d.json"
    info = json.loads(manifest.read_text())
    assert info["files"] == names and all(len(v["sha256"]) == 64 for v in info["components"].values())
    stamp = manifest.stat().st_mtime_ns
    assert gen_window("2020-01-01", "2020-01-31", feed="point", out_dir=out, cache=cache)[0] == files
    assert manifest.stat().st_mtime_ns == stamp
    gold = cache / "yahoo-GC_F.csv"
    gold.write_text(gold.read_text().replace("2020-01-02,", "2020-01-02,9"))
    gen_window("2020-01-01", "2020-01-31", feed="point", out_dir=out, cache=cache)
    assert json.loads(manifest.read_text())["components"]["PAXG.gold"]["sha256"] != info["components"]["PAXG.gold"]["sha256"]


def test_prices_find_the_manifest_beside_absolute_point_tapes(cache, tmp_path):
    out = tmp_path / "prices"
    files, days, _, _ = gen_window("2020-01-01", "2020-01-31", feed="point", out_dir=out, cache=cache)
    assert Prices(files).days == days
    manifest = out / "px-point-published-manifest-2020-01-31-31d.json"
    info = json.loads(manifest.read_text())
    manifest.write_text(json.dumps({**info, "n_days": 40}))
    with pytest.raises(PricesIncomplete):
        Prices(files)


def test_twins_of_absolute_tapes_are_written_beside_them(cache, tmp_path):
    assert _twin_names(["hist-labr-2025-09-01-8d.csv"], "rev-") == ["rev-labr-2025-09-01-8d.csv"]
    files, _, _, _ = gen_window("2020-01-01", "2020-01-31", feed="point", out_dir=tmp_path, cache=cache)
    twins = revert_like(files)
    assert all(t.startswith(str(tmp_path) + "/rev-px-point-published-") for t in twins)
    assert Prices(twins).days == 31


def test_missing_history_is_an_error(cache):
    with pytest.raises(ValueError, match="no observation"):
        daily_prices(date(2004, 1, 1), 10, "point", "published", cache)


def test_default_cache_honours_the_environment(monkeypatch, tmp_path):
    monkeypatch.setenv("ALBERTA_BUCK_QUOTES_CACHE", str(tmp_path))
    assert feed.default_cache() == tmp_path
