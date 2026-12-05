"""Point-in-time commodity prices for the five basket TOKENs.

The bridged quote source (``source.QuoteSource``) treats each monthly value as
the price on the first of its month and draws a pinned random walk to the
next one. Several of those values are monthly averages, and none is public on
the first of its month. This module keeps every source value as an
:class:`Observation`: the date its price was taken, the date it became public,
and the value. A tape holds the latest observation at each close, by
publication date or by pricing date, and never interpolates.

Feeds
  point  Each TOKEN keeps its definition. Monthly sources are dated to their
         pricing date: wages to the 12th, PPI to the Tuesday of the week that
         contains the 13th, CPI retail prices to the 15th. Gasoline is EIA's
         Monday retail survey and gold is the COMEX front-month settlement.
  proxy  A daily traded price replaces a component where one exists: COMEX
         hot-rolled steel for CNST steel, CME live cattle and CBOT wheat for
         FOOD beef and bread, NY Harbor gasoline and Henry Hub natural gas for
         NRGC. The other components keep their point observations.
  futures  The proxy feed with NYMEX front-month RBOB gasoline and natural gas
         futures in place of the two physical spot prices, whose one-day
         spikes (Henry Hub reached $30.72 on 2026-01-23) no basket could trade.

LABR is dollars per hour and PAXG dollars per ounce. CNST, FOOD and NRGC are
equal-weight indices of their components, each set to 100 by its latest
observation on ``BASE_DATE``.

Sources
  FRED (BLS and EIA series) is vendored under ``data/us`` by fetch_feedstock.
  Yahoo Finance futures are fetched at run time into a cache outside the
  package and are never shipped. A tape's manifest records the SHA-256 of
  every source file it read.

Run ``python -m alberta_buck.sim.quotes.feed --years 10`` to write
``px-<feed>-<timing>-<sym>-<end>-<N>d.csv`` tapes and a manifest under
``build/prices``. Experiments select a feed with ``[scenario] feed``.
"""

from __future__ import annotations

import argparse
import bisect
import csv
import hashlib
import json
import os
import urllib.request
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from alberta_buck.sim.quotes.ingest import US_DIR

TOKENS = ("LABR", "CNST", "FOOD", "NRGC", "PAXG")
FEEDS = ("point", "proxy", "futures")
TIMINGS = ("published", "observed")
BASE_DATE = date(2010, 1, 4)
USDC = 1_000_000  # micro-dollars per $1, as in gen_historical
YAHOO_CHART = ("https://query2.finance.yahoo.com/v8/finance/chart/{}"
               "?period1={}&period2={}&interval=1d")
YAHOO_FIRST = date(2000, 1, 1)


@dataclass(frozen=True)
class Observation:
    ref: date
    published: date
    value: float


@dataclass(frozen=True)
class Component:
    name: str
    point: str
    proxy: str | None = None
    futures: str | None = None

    def source(self, feed: str) -> str:
        if feed == "futures":
            return self.futures or self.proxy or self.point
        return self.proxy if feed == "proxy" and self.proxy else self.point


# Source keys are "<rule>:<series>". FRED series are vendored file names under
# data/us; Yahoo series are futures symbols.
COMPONENTS: dict[str, tuple[Component, ...]] = {
    "LABR": (Component("wage", "bls-ahe:wage_ahetpi"),),
    "CNST": (Component("steel", "bls-ppi:ppi_steel", "yahoo:HRC=F"),
             Component("lumber", "bls-ppi:ppi_lumber"),
             Component("cement", "bls-ppi:ppi_cement"),
             Component("gravel", "bls-ppi:ppi_gravel")),
    "FOOD": (Component("beef", "bls-cpi:food_beef", "yahoo:LE=F"),
             Component("bread", "bls-cpi:food_bread", "yahoo:ZW=F"),
             Component("bananas", "bls-cpi:food_bananas")),
    "NRGC": (Component("gasoline", "eia-weekly:energy_gasoline_weekly", "eia-daily:energy_gasoline_nyh", "yahoo:RB=F"),
             Component("electricity", "bls-cpi:energy_electricity"),
             Component("natgas", "bls-cpi:energy_natgas", "eia-daily:energy_natgas_hh", "yahoo:NG=F")),
    "PAXG": (Component("gold", "yahoo:GC=F"),),
}


def _next_month(d: date) -> date:
    return date(d.year + (d.month == 12), d.month % 12 + 1, 1)


def _weekday_on_or_after(d: date, weekday: int) -> date:
    return d + timedelta(days=(weekday - d.weekday()) % 7)


def employment_release(month: date) -> date:
    """The employment report for ``month``: the first Friday of the next month on or after its 3rd."""
    return _weekday_on_or_after(_next_month(month) + timedelta(days=2), 4)


def ppi_pricing_date(month: date) -> date:
    """PPI prices the Tuesday of the Sunday-to-Saturday week that contains the 13th."""
    thirteenth = month.replace(day=13)
    sunday = thirteenth - timedelta(days=(thirteenth.weekday() + 1) % 7)
    return sunday + timedelta(days=2)


def _monthly(rule: str, month: date) -> tuple[date, date]:
    """Pricing and publication dates for a monthly FRED observation stamped ``month``."""
    if rule == "bls-ahe":
        return month.replace(day=12), employment_release(month)
    if rule == "bls-ppi":
        return ppi_pricing_date(month), _next_month(month).replace(day=14)
    if rule == "bls-cpi":
        return month.replace(day=15), _next_month(month).replace(day=13)
    raise ValueError(f"no monthly rule {rule!r}")


def _read_dated(path: Path, value_field: str) -> list[tuple[date, float]]:
    out = []
    with path.open(encoding="utf-8-sig") as f:
        for row in csv.DictReader(f):
            raw = row.get(value_field)
            if raw not in (None, "", "."):
                out.append((date.fromisoformat(row["date"]), float(raw)))
    out.sort()
    return out


def default_cache() -> Path:
    """Run-time downloads: $ALBERTA_BUCK_QUOTES_CACHE, else build/ in a source tree, else ~/.cache.

    A source tree includes a frozen campaign snapshot, which carries its own copy.
    """
    if os.environ.get("ALBERTA_BUCK_QUOTES_CACHE"):
        return Path(os.environ["ALBERTA_BUCK_QUOTES_CACHE"])
    root = Path(__file__).resolve().parents[3]
    if (root / "pyproject.toml").exists():
        return root / "build" / "quotes-cache"
    return Path.home() / ".cache" / "alberta-buck" / "quotes"


def yahoo_daily(symbol: str, cache: Path) -> Path:
    """Daily closes for a Yahoo symbol, downloaded once into ``cache`` (date,close)."""
    path = cache / f"yahoo-{symbol.replace('=', '_')}.csv"
    if path.exists():
        return path
    cache.mkdir(parents=True, exist_ok=True)
    start = int(datetime(YAHOO_FIRST.year, YAHOO_FIRST.month, YAHOO_FIRST.day, tzinfo=timezone.utc).timestamp())
    end = int(datetime.now(timezone.utc).timestamp())
    request = urllib.request.Request(YAHOO_CHART.format(symbol, start, end), headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(request, timeout=60) as resp:  # noqa: S310 (fixed host)
        chart = json.load(resp)["chart"]
    if not chart.get("result"):
        raise ValueError(f"{symbol}: Yahoo returned no data ({chart.get('error')})")
    result = chart["result"][0]
    rows = {}
    # Daily bars are stamped at midnight New York time (04:00 or 05:00 UTC), so
    # the UTC date is the trading date.
    today = datetime.now(timezone.utc).date()
    for stamp, close in zip(result["timestamp"], result["indicators"]["quote"][0]["close"], strict=True):
        day = datetime.fromtimestamp(stamp, timezone.utc).date()
        if close is not None and close > 0 and day < today:  # today's bar may be a partial session
            rows[day] = close
    tmp = path.with_suffix(f".tmp-{os.getpid()}")
    with tmp.open("w", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(["date", "close"])
        for day in sorted(rows):
            writer.writerow([day.isoformat(), repr(rows[day])])
    os.replace(tmp, path)
    return path


def observations(key: str, cache: Path) -> tuple[list[Observation], Path]:
    """The observations for one source key, and the file they came from."""
    rule, series = key.split(":", 1)
    if rule == "yahoo":
        path = yahoo_daily(series, cache)
        return [Observation(d, d, v) for d, v in _read_dated(path, "close")], path
    path = US_DIR / f"{series}.csv"
    rows = _read_dated(path, "value")
    if rule == "eia-weekly":
        # EIA releases the Monday survey that evening; it is usable from the next close.
        return [Observation(d, d + timedelta(days=1), v) for d, v in rows], path
    if rule == "eia-daily":
        return [Observation(d, d, v) for d, v in rows], path
    return [Observation(*_monthly(rule, d), v) for d, v in rows], path


class _Held:
    """Latest observation at or before a date, by publication or pricing date."""

    def __init__(self, obs: list[Observation], timing: str):
        key = (lambda o: o.published) if timing == "published" else (lambda o: o.ref)
        ordered = sorted(obs, key=lambda o: (key(o), o.ref))
        self.keys = [key(o) for o in ordered]
        self.values = [o.value for o in ordered]

    def at(self, day: date) -> float | None:
        idx = bisect.bisect_right(self.keys, day) - 1
        return self.values[idx] if idx >= 0 else None


def daily_prices(start: date, days: int, feed: str = "point", timing: str = "published",
                 cache: Path | None = None):
    """Daily USD prices for TOKENS from ``start``, and a description of their inputs.

    Raises if any component has no observation by the first day.
    """
    if feed not in FEEDS or timing not in TIMINGS:
        raise ValueError(f"feed must be one of {FEEDS} and timing one of {TIMINGS}")
    cache = cache or default_cache()
    dates = [start + timedelta(days=k) for k in range(days)]
    columns = []
    inputs = {}
    for sym in TOKENS:
        held = []
        for comp in COMPONENTS[sym]:
            key = comp.source(feed)
            obs, path = observations(key, cache)
            base = _Held(obs, "observed").at(BASE_DATE)
            holder = _Held(obs, timing)
            if holder.at(dates[0]) is None:
                raise ValueError(f"{sym} {comp.name} ({key}) has no observation by {dates[0]}")
            held.append((holder, base))
            inputs[f"{sym}.{comp.name}"] = dict(
                source=key, file=path.name, sha256=hashlib.sha256(path.read_bytes()).hexdigest(),
                first=min(o.ref for o in obs).isoformat(), last=max(o.ref for o in obs).isoformat())
        if len(held) == 1:
            columns.append([held[0][0].at(d) for d in dates])
        else:
            columns.append([sum(100. * h.at(d) / base for h, base in held) / len(held) for d in dates])
    info = dict(feed=feed, timing=timing, start=dates[0].isoformat(), end=dates[-1].isoformat(),
                n_days=days, base_date=BASE_DATE.isoformat(), tokens=list(TOKENS), components=inputs)
    return list(zip(*columns, strict=True)), info


def default_out_dir() -> Path:
    """Generated tapes go beside the download cache, outside the package."""
    return default_cache().parent / "prices"


# gen_historical's file order: the five commodities, then bitcoin.
FILE_SYMBOLS = (*TOKENS, "cbBTC")


def _bounds(feed: str, timing: str, cache: Path) -> tuple[date, date]:
    """First and last dates on which every TOKEN component and bitcoin has a price."""
    from alberta_buck.sim.quotes import ingest

    firsts, lasts = [], []
    for sym in TOKENS:
        for comp in COMPONENTS[sym]:
            key = comp.source(feed)
            obs, _ = observations(key, cache)
            keys = [o.published if timing == "published" else o.ref for o in obs]
            firsts.append(min(keys))
            lasts.append(max(keys))
    btc = ingest.load_btc()
    return max(*firsts, btc[0][0]), min(*lasts, btc[-1][0])


def gen_window(start=None, end=None, years=5.0, feed="point", timing="published",
               out_dir: Path | None = None, cache: Path | None = None):
    """``gen_historical.gen`` for the point-price feeds: (files, n_days, start, end).

    Resolves the window the same way, so the default ends where bitcoin's daily
    series ends, as the bridged tapes do. Writes ``px-<feed>-<timing>-<sym>-<tag>.csv``
    for the five TOKENs and cbBTC (daily closes from ``ingest.load_btc``) plus a
    manifest, returning absolute paths. A window is reused only while every
    source file still has the hash recorded in its manifest.
    """
    import fcntl

    from alberta_buck.sim.gen_historical import _daily_carry, resolve_window
    from alberta_buck.sim.quotes import ingest

    cache = cache or default_cache()
    out_dir = out_dir or default_out_dir()
    out_dir.mkdir(parents=True, exist_ok=True)
    s, e = resolve_window(start, end, years, *_bounds(feed, timing, cache))
    days = (e - s).days + 1
    tag = f"{feed}-{timing}"
    window = f"{e.isoformat()}-{days}d"
    files = [out_dir / f"px-{tag}-{sym.lower()}-{window}.csv" for sym in FILE_SYMBOLS]
    manifest = out_dir / f"px-{tag}-manifest-{window}.json"
    with (out_dir / f"px-{tag}-manifest-{window}.lock").open("a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            prices, info = daily_prices(s, days, feed, timing, cache)
            if manifest.exists() and all(p.exists() for p in files):
                have = json.loads(manifest.read_text())
                if have.get("components") == info["components"] and have.get("n_days") == days:
                    return [str(p) for p in files], days, s, e
            btc_at, _, _ = _daily_carry(ingest.load_btc())
            for i, path in enumerate(files):
                tmp = path.with_suffix(f".tmp-{os.getpid()}")
                with tmp.open("w", newline="") as f:
                    writer = csv.writer(f)
                    writer.writerow(["day", "close_usd_micro"])
                    for k, row in enumerate(prices):
                        value = row[i] if i < len(TOKENS) else btc_at(s + timedelta(days=k))
                        writer.writerow([k, round(value * USDC)])
                    f.flush()
                    os.fsync(f.fileno())
                os.replace(tmp, path)
            info["files"] = [p.name for p in files]
            info["cbBTC"] = "ingest.load_btc daily close, carried over missing days"
            tmp = manifest.with_suffix(f".tmp-{os.getpid()}")
            tmp.write_text(json.dumps(info, indent=2) + "\n")
            os.replace(tmp, manifest)
            return [str(p) for p in files], days, s, e
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--start", default=None, help="window start (default: --years before the end)")
    parser.add_argument("--end", default=None, help="window end (default: the last day every series covers)")
    parser.add_argument("--years", type=float, default=5.0)
    parser.add_argument("--feed", choices=FEEDS, default="point")
    parser.add_argument("--timing", choices=TIMINGS, default="published")
    parser.add_argument("--out", type=Path, default=None)
    args = parser.parse_args(argv)
    files, days, start, end = gen_window(args.start, args.end, args.years, args.feed, args.timing, args.out)
    print(f"{days} days {start}..{end}")
    for path in files:
        print(path)


if __name__ == "__main__":
    main()
