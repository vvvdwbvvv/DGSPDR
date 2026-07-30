import json
import sqlite3
import threading
from urllib.request import Request, urlopen
from pathlib import Path

import pytest

from NCCUCrawl.dashboard import (
    JOB_DEFINITIONS,
    RunCoordinator,
    RunStore,
    DashboardService,
    DataCatalog,
    create_server,
)


class FakeHandle:
    def __init__(self):
        self.terminated = False

    def terminate(self):
        self.terminated = True


class RecordingRunner:
    def __init__(self):
        self.starts = []
        self.callbacks = {}

    def start(self, run_id, job, on_output, on_finish):
        handle = FakeHandle()
        self.starts.append((run_id, job.id))
        self.callbacks[run_id] = (on_output, on_finish)
        return handle

    def output(self, run_id, text):
        self.callbacks[run_id][0](run_id, text)

    def finish(self, run_id, return_code):
        self.callbacks[run_id][1](run_id, return_code)


def test_run_coordinator_exposes_allowlisted_jobs_and_lifecycle(tmp_path):
    runner = RecordingRunner()
    coordinator = RunCoordinator(RunStore(tmp_path / "dashboard.db"), runner)

    jobs = coordinator.jobs()
    assert {job["id"] for job in jobs} == {job.id for job in JOB_DEFINITIONS}

    run = coordinator.submit("courses")
    assert run["status"] == "running"
    runner.output(run["run_id"], "course list fetched\n")
    runner.finish(run["run_id"], 0)

    completed = coordinator.get_run(run["run_id"])
    assert completed["status"] == "succeeded"
    assert "course list fetched" in completed["log"]
    assert completed["exit_code"] == 0

    with pytest.raises(KeyError):
        coordinator.submit("run-arbitrary-command")


def test_run_coordinator_cancel_and_retry_failed_run(tmp_path):
    runner = RecordingRunner()
    coordinator = RunCoordinator(RunStore(tmp_path / "dashboard.db"), runner)

    run = coordinator.submit("courses")
    assert coordinator.cancel(run["run_id"])["status"] == "cancelled"
    assert coordinator.cancel(run["run_id"])["status"] == "cancelled"
    assert runner.callbacks[run["run_id"]]
    runner.finish(run["run_id"], 0)
    assert coordinator.get_run(run["run_id"])["status"] == "cancelled"

    failed = coordinator.submit("rate_legacy")
    runner.finish(failed["run_id"], 2)
    assert coordinator.get_run(failed["run_id"])["status"] == "failed"

    retried = coordinator.retry(failed["run_id"])
    assert retried["job_id"] == "rate_legacy"
    assert retried["run_id"] != failed["run_id"]


def test_run_coordinator_rejects_duplicate_active_job(tmp_path):
    runner = RecordingRunner()
    coordinator = RunCoordinator(RunStore(tmp_path / "dashboard.db"), runner)

    run = coordinator.submit("courses")
    with pytest.raises(ValueError, match="job already running"):
        coordinator.submit("courses")

    runner.finish(run["run_id"], 0)
    assert coordinator.submit("courses")["status"] == "running"


def test_run_store_persists_bounded_log_and_reload(tmp_path):
    db_path = tmp_path / "dashboard.db"
    store = RunStore(db_path, max_log_chars=12)
    run_id = store.create("courses", "Courses")
    store.mark_running(run_id)
    store.append_log(run_id, "0123456789abcdef")
    store.finish(run_id, "failed", 1, "exit status 1")
    store.close()

    reloaded = RunStore(db_path, max_log_chars=12)
    run = reloaded.get(run_id)
    assert run["log"] == "456789abcdef"
    assert run["error"] == "exit status 1"
    assert run["status"] == "failed"
    reloaded.close()


def test_run_store_recovers_orphan_and_prunes_events(tmp_path):
    db_path = tmp_path / "dashboard.db"
    store = RunStore(db_path, max_events_per_run=3)
    run_id = store.create("courses", "Courses")
    store.mark_running(run_id)
    for index in range(6):
        store.append_log(run_id, f"line {index}\n")
    with sqlite3.connect(db_path) as conn:
        assert conn.execute(
            "SELECT COUNT(*) FROM dashboard_run_event WHERE run_id = ?", (run_id,)
        ).fetchone()[0] <= 3
    store.close()

    reloaded = RunStore(db_path)
    recovered = reloaded.get(run_id)
    assert recovered["status"] == "failed"
    assert "restarted" in recovered["error"]
    assert "log" not in reloaded.list()[0]
    reloaded.close()


def test_run_store_redacts_credential_shaped_output(tmp_path):
    store = RunStore(tmp_path / "dashboard.db")
    run_id = store.create("courses", "Courses")
    store.mark_running(run_id)
    store.append_log(run_id, "token=secret password: hunter2 https://user:pass@example.test\n")
    run = store.get(run_id)
    assert "secret" not in run["log"]
    assert "hunter2" not in run["log"]
    assert "user:pass" not in run["log"]
    assert run["log"].count("[REDACTED]") == 3
    store.close()


def test_data_catalog_returns_counts_and_survives_missing_database(tmp_path):
    db_path = tmp_path / "crawler.db"
    conn = sqlite3.connect(db_path)
    conn.execute("CREATE TABLE course (id TEXT PRIMARY KEY)")
    conn.executemany("INSERT INTO course VALUES (?)", [("a",), ("b",)])
    conn.commit()
    conn.close()

    snapshot = DataCatalog(db_path).snapshot()
    assert snapshot["available"] is True
    assert snapshot["tables"]["course"] == 2
    assert snapshot["tables"]["teacher"] == 0

    missing = DataCatalog(tmp_path / "missing.db").snapshot()
    assert missing["available"] is False
    assert missing["tables"] == {}


def test_dashboard_static_asset_contains_control_plane_sections():
    html = Path(__file__).parents[1].joinpath("dashboard_static/index.html").read_text()
    assert "DGSPDR Control Plane" in html
    assert "Recent runs" in html
    assert "Stage graph" in html


def test_http_adapter_serves_overview_and_start_route(tmp_path):
    runner = RecordingRunner()
    store = RunStore(tmp_path / "dashboard.db")
    service = DashboardService(RunCoordinator(store, runner), DataCatalog(tmp_path / "crawler.db"))
    try:
        server = create_server(service, "127.0.0.1", 0)
    except PermissionError:
        store.close()
        pytest.skip("sandbox does not allow binding a local test port")
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base_url = f"http://127.0.0.1:{server.server_port}"
    try:
        with urlopen(f"{base_url}/api/health") as response:
            assert json.load(response)["status"] == "ok"

        request = Request(f"{base_url}/api/jobs/courses/runs", data=b"{}", method="POST")
        with urlopen(request) as response:
            started = json.load(response)
        assert started["job_id"] == "courses"

        with urlopen(f"{base_url}/") as response:
            html = response.read().decode()
        assert "DGSPDR Control Plane" in html

        with urlopen(f"{base_url}/assets/styles.css") as response:
            assert response.headers["Content-Type"].startswith("text/css")
            assert b"--bg" in response.read()

        with urlopen(f"{base_url}/assets/app.js") as response:
            assert response.headers["Content-Type"].startswith("text/javascript")
            assert b"function refresh" in response.read()
    finally:
        server.shutdown()
        server.server_close()
        store.close()
