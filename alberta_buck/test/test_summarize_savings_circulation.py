import json
import subprocess
import sys
from pathlib import Path

import pytest


SCRIPT = Path(__file__).resolve().parents[2] / "scripts/summarize-savings-circulation.py"


def make_run(tmp_path, name="run", *, tape="a" * 64, flow=True):
    rows = [dict(day=day, tick_abs_error=0.01 + day * 0.02, tick_signed_error=0.01 if day == 0 else -0.03,
                 k=0.5 + day * 0.1, k_at_floor=day == 0, k_at_ceiling=False,
                 liquid_operating_buck=1000 + 100 * day, debtor_refinanced_usdc=50 + 25 * day,
                 debtor_retired_buck=3 + 2 * day, debtor_mortgage_usd=780 - 20 * day,
                 payroll_arrears_buck=9 - 5 * day, spending_gap_buck=14 + day)
            for day in range(2)]
    rows[0]["controls"] = dict(closes=2, price_sha256=tape, settings={"scenario.operating_usdc_flows": flow})
    if flow:
        rows[0]["payroll_arrears_usdc"], rows[1]["payroll_arrears_usdc"] = 23, 12
    return tmp_path / f"{name}.jsonl", rows


def write(path, rows):
    path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
    return path


def run(*args):
    return subprocess.run([sys.executable, SCRIPT, *args], capture_output=True, text=True)


def test_summary_uses_the_inclusive_window(tmp_path):
    flow, rows = make_run(tmp_path, "flows")
    no_flow, no_flow_rows = make_run(tmp_path, "legacy", flow=False)
    result = run("--from-day", "1", write(flow, rows), write(no_flow, no_flow_rows))
    assert result.returncode == 0, result.stderr
    lines = result.stdout.splitlines()
    assert lines[0] == "#+CAPTION: Circulation closes from day 1"
    reports = [[item.strip() for item in line.strip("|").split("|")] for line in lines[3:]]
    sample = ["flows", "1", "3.000%", "-3.000%", "0.60000", "0", "1,100.00", "25.00", "2.00",
              "760.00", "4.00", "12.00", "1.00"]
    assert reports == [sample, ["legacy", *sample[1:-2], "n/a", "1.00"]]


def test_summary_counts_a_close_at_a_rail_and_preserves_cumulative_totals(tmp_path):
    result = run(write(*make_run(tmp_path)))
    assert result.returncode == 0, result.stderr
    row = [item.strip() for item in result.stdout.splitlines()[-1].strip("|").split("|")]
    assert row == ["run", "2", "2.000%", "-1.000%", "0.60000", "1", "1,100.00", "75.00", "5.00",
                   "760.00", "9.00", "23.00", "15.00"]


@pytest.mark.parametrize(("defect", "message"), [
    ("missing", "expected 2 closes, found 1"),
    ("extra", "expected 2 closes, found 3"),
    ("duplicate", "expected close for day 1"),
    ("incomplete", "invalid or missing debtor_retired_buck"),
    ("payroll", "incomplete payroll_arrears_usdc"),
])
def test_rejects_invalid_runs(tmp_path, defect, message):
    path, rows = make_run(tmp_path)
    if defect == "missing":
        rows.pop()
    if defect == "extra":
        rows.append({**rows[1], "day": 2})
    if defect == "duplicate":
        rows[1]["day"] = 0
    if defect == "incomplete":
        del rows[1]["debtor_retired_buck"]
    if defect == "payroll":
        del rows[1]["payroll_arrears_usdc"]
    result = run(write(path, rows))
    assert result.returncode != 0 and not result.stdout
    assert message in result.stderr


def test_rejects_different_tapes_and_empty_windows(tmp_path):
    first = write(*make_run(tmp_path, "first"))
    second = write(*make_run(tmp_path, "second", tape="b" * 64))
    result = run(first, second)
    assert result.returncode != 0 and not result.stdout
    assert "price tape differs" in result.stderr
    result = run("--from-day", "2", first)
    assert result.returncode != 0 and "day 2 is outside the run" in result.stderr
