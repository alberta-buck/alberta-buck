"""What British consols really paid, on gold and after it.

consols.csv holds yearly consol yields and UK consumer prices, 1800-1975, from
FRED series LTCYUKA and CPIUKA (Bank of England, A Millennium of Macroeconomic
Data). Consols never came due. Parliament cut the coupon from 3% to 2.75% in
1889 and to 2.5% in 1903.
"""
from __future__ import annotations

import csv
from pathlib import Path

with open(Path(__file__).with_suffix(".csv")) as f:
    _ROWS                       = {int(r["year"]): (float(r["yield_pct"]), float(r["uk_prices"])) for r in csv.DictReader(f)}
YEARS                           = tuple(_ROWS)


def coupon(year):
    return 3. if year < 1889 else 2.75 if year < 1903 else 2.5


def price_level(year, base):
    """Prices against the base year."""
    return _ROWS[year][1] / _ROWS[base][1]


def income(year, base):
    """What the coupon buys, as a share of what it bought in the base year."""
    return coupon(year) / coupon(base) / price_level(year, base)


def real_return(start, end):
    """Compound yearly return after inflation, with every coupon put back into consols."""
    worth                       = 1.
    for year in range(start, end):
        before                  = coupon(year) / _ROWS[year][0]
        after                   = coupon(year + 1) / _ROWS[year + 1][0]
        worth                  *= (after + coupon(year) / 100) / before
    return (worth / price_level(end, start)) ** (1 / (end - start)) - 1
