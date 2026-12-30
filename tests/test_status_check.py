"""Synthetic fixtures for the freshness checks; they are not observations of the live projects."""
import datetime as dt
import json
import tempfile
import unittest
from pathlib import Path

from tools import status_check as sc

NOW = dt.datetime(2026, 12, 30, 9, 30, tzinfo=dt.timezone.utc)
GATES = ("quarantine", "dbt", "volume", "equivalence", "crosscheck", "restatement_recall", "api_contract")
HEADER = "date,evidence,run_url,edits,revert_tags,archive_exact,streaming_equals_batch,restarted_after_sigkill,dead_letters\n"


def radar(days_ago=1.0, status="pass", gates=GATES, failed=()):
    return {"run_at": (NOW - dt.timedelta(days=days_ago)).strftime("%Y-%m-%dT%H:%M:%SZ"), "status": status,
            "material_changes": 56822, "orchestrator": "airflow", "run_url": "https://example.test/run",
            "gates": {g: {"pass": g not in failed} for g in gates}}


def wiki(day="2026-12-30", archive="true", dead="0"):
    return HEADER + f"{day},docs/live/{day},https://example.test/r,70077,895,{archive},true,true,{dead}\n"


def smoke(hours_ago, conclusion="success"):
    t = (NOW - dt.timedelta(hours=hours_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {"conclusion": conclusion, "updated_at": t, "html_url": "https://example.test/smoke"}


class RadarSLO(unittest.TestCase):
    def test_recent_run_with_all_seven_gates_is_fresh(self):
        s = sc.check_radar(radar(), NOW)
        self.assertTrue(s["ok"])
        self.assertIn("7 of 7 gates", s["detail"])
        self.assertIn("Airflow", s["detail"])

    def test_older_than_eight_days_is_stale(self):
        s = sc.check_radar(radar(days_ago=8.5), NOW)
        self.assertFalse(s["ok"])
        self.assertIn("8.5 days ago", s["detail"])

    def test_failed_gate_is_stale(self):
        self.assertFalse(sc.check_radar(radar(status="fail", failed=("crosscheck",)), NOW)["ok"])

    def test_a_missing_gate_is_stale(self):
        self.assertFalse(sc.check_radar(radar(gates=GATES[:6]), NOW)["ok"])


class WikiSLO(unittest.TestCase):
    def test_today_and_yesterday_are_fresh(self):
        self.assertTrue(sc.check_wiki(wiki("2026-12-30"), NOW)["ok"])
        self.assertTrue(sc.check_wiki(wiki("2026-12-29"), NOW)["ok"])

    def test_a_missed_day_is_stale(self):
        s = sc.check_wiki(wiki("2026-12-28"), NOW)
        self.assertFalse(s["ok"])
        self.assertIn("no daily run since 2026-12-28", s["detail"])

    def test_a_failed_check_in_the_latest_row_is_stale(self):
        self.assertFalse(sc.check_wiki(wiki(archive="false"), NOW)["ok"])
        s = sc.check_wiki(wiki(dead="3"), NOW)
        self.assertFalse(s["ok"])
        self.assertIn("dead_letters", s["detail"])


class MeterSLO(unittest.TestCase):
    def test_healthy_with_recent_smoke_is_fresh(self):
        self.assertTrue(sc.check_meter({"status": "ok"}, [smoke(10)], NOW)["ok"])

    def test_unhealthy_service_is_stale(self):
        self.assertFalse(sc.check_meter(None, [smoke(10)], NOW)["ok"])
        self.assertFalse(sc.check_meter({"status": "degraded"}, [smoke(10)], NOW)["ok"])

    def test_old_or_failing_smoke_is_stale(self):
        self.assertFalse(sc.check_meter({"status": "ok"}, [smoke(50)], NOW)["ok"])
        self.assertFalse(sc.check_meter({"status": "ok"}, [smoke(2, "failure")], NOW)["ok"])

    def test_latest_passing_smoke_counts_even_after_a_failure(self):
        s = sc.check_meter({"status": "ok"}, [smoke(1, "failure"), smoke(20)], NOW)
        self.assertTrue(s["ok"])
        self.assertEqual(s["age_hours"], 20.0)


class Output(unittest.TestCase):
    def test_files_history_and_badges(self):
        with tempfile.TemporaryDirectory() as d:
            out = Path(d)
            (out / "history.json").write_text(json.dumps([{"checked_at": "x"}] * sc.KEEP))
            systems = [sc.check_radar(radar(), NOW), sc.check_wiki(wiki("2026-12-27"), NOW)]
            status = sc.write(systems, NOW, out)
            self.assertFalse(status["all_ok"])
            history = json.loads((out / "history.json").read_text())
            self.assertEqual(len(history), sc.KEEP)
            self.assertEqual(history[-1], {"checked_at": "2026-12-30T09:30:00Z", "radar": True, "wiki": False})
            self.assertEqual(json.loads((out / "badges" / "radar.json").read_text())["message"], "fresh")
            self.assertEqual(json.loads((out / "badges" / "wiki.json").read_text())["color"], "red")


if __name__ == "__main__":
    unittest.main()
