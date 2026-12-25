from dataclasses import replace

from alberta_buck.sim import planner


def test_neutral_keeps_todays_hours_and_plans_ease_in():
    start = planner.BASE
    keep = [start.launch] * 2 + [1., 1.] + [start.saving] * 2 + [start.public, start.business, 0., 0.]
    longer, shorter = (keep[:2] + [h, h] + keep[4:] for h in (1.1, .9))
    best = planner.score(start, keep)[0]
    assert best > planner.score(start, longer)[0] and best > planner.score(start, shorter)[0]
    at = planner.schedule(start, [.04, .02] + keep[2:])
    assert at(0) == replace(start, creates=1.)
    assert at(60).launch == .04 and at(12 * 40).launch == .02
