from datetime import date

from alberta_buck.sim.basket_reversion import Config, cpi_months, grid, lag_profile, lagged_cpi


def test_lagged_cpi_uses_only_published_months():
    cpi = cpi_months()
    # December 2015 CPI is published on January 13, 2016.
    assert lagged_cpi([date(2016, 1, 12)], 0) == [cpi[date(2015, 11, 1)][0]]
    assert lagged_cpi([date(2016, 1, 13)], 0) == [cpi[date(2015, 12, 1)][0]]
    # Twelve months of delay reads the CPI of a year earlier, which is long published.
    assert lagged_cpi([date(2016, 1, 13)], 12) == [cpi[date(2015, 1, 1)][0]]


def test_lag_profile_finds_a_known_delay():
    # A series that is CPI six months later correlates best at lag six.
    cpi = cpi_months()
    days, values = [], []
    for year in range(2005, 2015):
        for month in range(1, 13):
            source = date(year - (month <= 6), (month - 7) % 12 + 1, 1)
            days.append(date(year, month, 28))
            values.append(cpi[source][0])
    profile = lag_profile(days, values, date(2006, 1, 1), date(2014, 12, 1))
    assert max(profile, key=profile.get) == 6


def test_fixed_means_from_later_data_are_not_causal():
    early, late = (date(2004, 1, 1), date(2014, 12, 31)), (date(2015, 1, 1), date(2026, 6, 30))
    assert Config(4., mean="fixed").causal_on(early, late)
    assert not Config(4., mean="fixed").causal_on(late, early)
    assert Config(4., mean="roll5").causal_on(late, early)
    assert Config(0.).causal_on(late, early)


def test_grid_labels_are_unique():
    configs = grid()
    assert len(configs) == 390
    assert len({c.label() for c in configs}) == len(configs)
