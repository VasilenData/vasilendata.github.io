"""Freshness checks for the three live flagship projects, run daily by .github/workflows/status.yml.

Each project has a service level objective (SLO) for how fresh its public output must be:

- Restatement Radar: the weekly rebuild passed all 7 gates within the last 8 days (run.json on Pages).
- Wikipedia revert pipeline: the daily live run committed yesterday's or today's verified history row,
  and that row's checks hold (archive exact, streaming == batch, recovered after SIGKILL, 0 dead letters).
- Meterwork: the deployed service answers /healthz, and the daily 21-check live smoke passed in the last 2 days.

Writes status/status.json (latest), status/history.json (last 120 checks) and status/badges/<id>.json
(shields.io endpoint format). Exits 1 when any SLO is missed, so the workflow can open an alert issue.
Standard library only.
"""

from __future__ import annotations

import csv
import datetime as dt
import io
import json
import os
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "status"
KEEP = 120
RADAR_RUN = "https://vasilendata.github.io/restatement-radar/data/run.json"
WIKI_HISTORY = "https://raw.githubusercontent.com/VasilenData/wiki-stream-lakehouse/main/docs/live/history.csv"
METER_HEALTH = "https://meterwork.onrender.com/healthz"
METER_SMOKE = "https://api.github.com/repos/VasilenData/usage-metering-platform/actions/workflows/live-smoke.yml/runs?per_page=10"
UA = {"User-Agent": "vasilendata-status-check (https://vasilendata.github.io/status/)"}


def fetch(url: str, timeout: float = 30, headers: dict | None = None) -> bytes:
    req = urllib.request.Request(url, headers={**UA, **(headers or {})})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def parse_time(s: str) -> dt.datetime:
    return dt.datetime.fromisoformat(s.replace("Z", "+00:00"))


def iso(t: dt.datetime) -> str:
    return t.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: UP017


def check_radar(run: dict, now: dt.datetime) -> dict:
    gates = run.get("gates", {})
    passed = sum(1 for g in gates.values() if g.get("pass"))
    at = parse_time(run["run_at"])
    age = (now - at).total_seconds() / 3600
    ok = run.get("status") == "pass" and passed == len(gates) == 7 and age <= 8 * 24
    detail = f"{passed} of {len(gates)} gates passed, {run.get('material_changes', 0):,} changes published"
    if run.get("orchestrator") == "airflow":
        detail += ", run as an Airflow 3 DAG"
    return {
        "id": "radar",
        "name": "Restatement Radar",
        "slo": "Weekly rebuild from the SEC passes all 7 gates at least every 8 days",
        "ok": ok,
        "last_success": iso(at) if run.get("status") == "pass" else None,
        "age_hours": round(age, 1),
        "detail": detail if ok or age <= 8 * 24 else detail + f"; last rebuild {age / 24:.1f} days ago",
        "link": "https://vasilendata.github.io/restatement-radar/",
        "evidence": run.get("run_url") or RADAR_RUN,
    }


WIKI_TRUE = ("archive_exact", "streaming_equals_batch", "restarted_after_sigkill")


def check_wiki(history_csv: str, now: dt.datetime) -> dict:
    rows = list(csv.DictReader(io.StringIO(history_csv)))
    last = rows[-1]
    day = dt.date.fromisoformat(last["date"])
    fresh = day >= now.date() - dt.timedelta(days=1)
    failed = [k for k in WIKI_TRUE if last.get(k) != "true"]
    if last.get("dead_letters") != "0":
        failed.append("dead_letters")
    ok = fresh and not failed
    detail = f"{int(last['edits']):,} live edits and {int(last['revert_tags']):,} revert tags on {day:%-d %b %Y}, streaming = batch"
    if failed:
        detail = f"checks failed on {last['date']}: {', '.join(failed)}"
    elif not fresh:
        detail = f"no daily run since {last['date']}"
    return {
        "id": "wiki",
        "name": "Wikipedia revert pipeline",
        "slo": "Daily Kafka + Spark run commits a verified row for yesterday or today",
        "ok": ok,
        "last_success": last["date"] if not failed else None,
        "age_hours": round((now - dt.datetime.combine(day, dt.time(), dt.timezone.utc)).total_seconds() / 3600, 1),  # noqa: UP017
        "detail": detail,
        "link": "https://vasilendata.github.io/projects/wiki-reverts/live/",
        "evidence": last.get("run_url") or WIKI_HISTORY,
    }


def check_meter(health: dict | None, runs: list[dict], now: dt.datetime) -> dict:
    healthy = bool(health) and health.get("status") == "ok"
    good = [r for r in runs if r.get("conclusion") == "success"]
    last = parse_time(good[0]["updated_at"]) if good else None
    smoke_age = (now - last).total_seconds() / 3600 if last else None
    fresh = smoke_age is not None and smoke_age <= 48
    ok = healthy and fresh
    parts = ["/healthz answered" if healthy else "/healthz did not answer"]
    parts.append(f"live smoke passed {smoke_age:.0f} h ago" if last else "no passing live smoke")
    return {
        "id": "meter",
        "name": "Meterwork",
        "slo": "Deployed service is healthy and the daily live smoke passed within 48 hours",
        "ok": ok,
        "last_success": iso(last) if last else None,
        "age_hours": round(smoke_age, 1) if smoke_age is not None else None,
        "detail": ", ".join(parts),
        "link": "https://meterwork.onrender.com",
        "evidence": good[0]["html_url"] if good else METER_SMOKE,
    }


def badge(system: dict) -> dict:
    """shields.io endpoint JSON. Says only fresh or stale, so it cannot go out of date between checks."""
    ok = system["ok"]
    return {"schemaVersion": 1, "label": system["name"], "message": "fresh" if ok else "stale",
            "color": "brightgreen" if ok else "red"}


def gather(now: dt.datetime) -> list[dict]:
    systems = []
    try:
        systems.append(check_radar(json.loads(fetch(RADAR_RUN)), now))
    except Exception as e:  # noqa: BLE001  any failure to read the evidence is a missed SLO
        systems.append(unreachable("radar", "Restatement Radar", RADAR_RUN, e))
    try:
        systems.append(check_wiki(fetch(WIKI_HISTORY).decode(), now))
    except Exception as e:  # noqa: BLE001
        systems.append(unreachable("wiki", "Wikipedia revert pipeline", WIKI_HISTORY, e))
    token = os.environ.get("GITHUB_TOKEN")
    auth = {"Authorization": f"Bearer {token}"} if token else {}
    try:
        health = None
        for _ in range(3):  # the free instance sleeps when idle; the first call wakes it
            try:
                health = json.loads(fetch(METER_HEALTH, timeout=90))
                break
            except Exception:  # noqa: BLE001, S112
                continue
        runs = json.loads(fetch(METER_SMOKE, headers=auth))["workflow_runs"]
        systems.append(check_meter(health, runs, now))
    except Exception as e:  # noqa: BLE001
        systems.append(unreachable("meter", "Meterwork", METER_SMOKE, e))
    return systems


def unreachable(sid: str, name: str, url: str, error: Exception) -> dict:
    return {"id": sid, "name": name, "slo": "", "ok": False, "last_success": None, "age_hours": None,
            "detail": f"could not read {url}: {type(error).__name__}", "link": url, "evidence": url}


def write(systems: list[dict], now: dt.datetime, out: Path = OUT) -> dict:
    out.mkdir(parents=True, exist_ok=True)
    (out / "badges").mkdir(exist_ok=True)
    status = {"checked_at": iso(now), "all_ok": all(s["ok"] for s in systems), "systems": systems}
    (out / "status.json").write_text(json.dumps(status, indent=1) + "\n")
    path = out / "history.json"
    history = json.loads(path.read_text()) if path.exists() else []
    history.append({"checked_at": status["checked_at"], **{s["id"]: s["ok"] for s in systems}})
    path.write_text(json.dumps(history[-KEEP:], indent=1) + "\n")
    for s in systems:
        (out / "badges" / f"{s['id']}.json").write_text(json.dumps(badge(s)) + "\n")
    return status


def main() -> int:
    now = dt.datetime.now(dt.timezone.utc)  # noqa: UP017
    status = write(gather(now), now)
    for s in status["systems"]:
        print(f"{'OK   ' if s['ok'] else 'STALE'} {s['name']}: {s['detail']}")
    return 0 if status["all_ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
