"""Local control plane for DGSPDR crawler runs.

The dashboard deliberately keeps the browser interface small.  Scrapy is an
adapter behind :class:`RunCoordinator`; the UI never receives an executable
command from the network.
"""

from __future__ import annotations

import argparse
import json
import mimetypes
import os
import re
import sqlite3
import subprocess
import sys
import threading
import uuid
from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Iterable, Protocol
from urllib.parse import unquote, urlparse


PACKAGE_DIR = Path(__file__).resolve().parent
PROJECT_DIR = PACKAGE_DIR.parent
STATIC_DIR = PACKAGE_DIR / "dashboard_static"
DEFAULT_DASHBOARD_DB = PROJECT_DIR / "dashboard.db"
DEFAULT_CRAWLER_DB = PROJECT_DIR / "data.db"
MAX_LOG_CHARS = 12_000
MAX_EVENTS_PER_RUN = 200
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}

_LOG_SECRET_RE = re.compile(
    r"(?i)(\b(?:password|passwd|token|authorization|api[_ -]?key|secret)\b\s*[:=]\s*)([^\s,;]+)"
)
_URL_CREDENTIAL_RE = re.compile(r"(?i)(https?://[^/@\s:]+:)([^/@\s]+)(@)")


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds").replace(
        "+00:00", "Z"
    )


def redact_log(text: str) -> str:
    """Remove common credential-shaped values before they enter the store."""

    text = _LOG_SECRET_RE.sub(r"\1[REDACTED]", str(text))
    return _URL_CREDENTIAL_RE.sub(r"\1[REDACTED]\3", text)


@dataclass(frozen=True)
class JobDefinition:
    id: str
    label: str
    spider: str
    description: str
    stages: tuple[str, ...]

    def command(self) -> tuple[str, ...]:
        return (sys.executable, "-m", "scrapy", "crawl", self.spider, "-L", "INFO")


JOB_DEFINITIONS: tuple[JobDefinition, ...] = (
    JobDefinition(
        "courses",
        "Modern courses",
        "courses",
        "Fetch the current modern course catalogue.",
        ("Discover", "Course details", "Syllabus", "Persist"),
    ),
    JobDefinition(
        "courses_legacy",
        "Legacy courses",
        "courses_deprecated",
        "Fetch the backwards-compatible course catalogue.",
        ("Discover", "Course details", "Syllabus", "Persist"),
    ),
    JobDefinition(
        "smart_courses",
        "Smart courses",
        "smart_courses",
        "Fetch only courses missing from the legacy data set.",
        ("Compare", "Discover", "Course details", "Persist"),
    ),
    JobDefinition(
        "rate_legacy",
        "Ratings",
        "rate_legacy",
        "Fetch course evaluation comments.",
        ("Load teachers", "Fetch ratings", "Persist"),
    ),
    JobDefinition(
        "remain",
        "Course remaining places",
        "remain",
        "Fetch current course limits and remaining places.",
        ("Discover", "Fetch remaining places", "Persist"),
    ),
    JobDefinition(
        "remain_deprecated",
        "Legacy remaining places",
        "remain_deprecated",
        "Fetch remaining places through the legacy schema.",
        ("Discover", "Fetch remaining places", "Persist"),
    ),
)


class ProcessHandle(Protocol):
    def terminate(self) -> None:
        """Ask the underlying process to stop."""

    def wait(self, timeout: float | None = None) -> int:
        """Wait for process exit when the adapter supports it."""

    def kill(self) -> None:
        """Force-stop the underlying process after a timeout."""


class Runner(Protocol):
    def start(
        self,
        run_id: str,
        job: JobDefinition,
        on_output: Callable[[str, str], None],
        on_finish: Callable[[str, int], None],
    ) -> ProcessHandle:
        """Start one allow-listed job and return a cancellable handle."""


def _parse_duration(started_at: str | None, finished_at: str | None) -> float | None:
    if not started_at:
        return None
    end = finished_at or utc_now()
    try:
        start = datetime.fromisoformat(started_at.replace("Z", "+00:00"))
        finish = datetime.fromisoformat(end.replace("Z", "+00:00"))
        return round(max(0.0, (finish - start).total_seconds()), 2)
    except ValueError:
        return None


class RunStateStore(Protocol):
    """Replaceable persistence seam for run lifecycle state."""

    def create(self, job_id: str, job_label: str) -> str:
        ...

    def mark_running(self, run_id: str) -> None:
        ...

    def append_log(self, run_id: str, text: str) -> None:
        ...

    def finish(
        self,
        run_id: str,
        status: str,
        exit_code: int | None,
        error: str | None = None,
    ) -> None:
        ...

    def get(self, run_id: str, include_log: bool = True) -> dict[str, Any] | None:
        ...

    def list(self, limit: int = 50, include_log: bool = False) -> list[dict[str, Any]]:
        ...


class RunStore:
    """Persistent, thread-safe state for Run Coordinator snapshots."""

    def __init__(
        self,
        db_path: str | Path,
        max_log_chars: int = MAX_LOG_CHARS,
        max_events_per_run: int = MAX_EVENTS_PER_RUN,
    ):
        self.db_path = str(db_path)
        self.max_log_chars = max(1, max_log_chars)
        self.max_events_per_run = max(1, max_events_per_run)
        if self.db_path != ":memory:":
            Path(self.db_path).parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(self.db_path, check_same_thread=False)
        self._conn.execute("PRAGMA journal_mode = WAL")
        self._conn.execute("PRAGMA synchronous = NORMAL")
        self._conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS dashboard_run (
                run_id TEXT PRIMARY KEY,
                job_id TEXT NOT NULL,
                job_label TEXT NOT NULL,
                status TEXT NOT NULL,
                created_at TEXT NOT NULL,
                started_at TEXT,
                finished_at TEXT,
                exit_code INTEGER,
                log TEXT NOT NULL DEFAULT '',
                error TEXT
            );
            CREATE TABLE IF NOT EXISTS dashboard_run_event (
                run_id TEXT NOT NULL,
                sequence INTEGER NOT NULL,
                event_type TEXT NOT NULL,
                payload TEXT NOT NULL,
                created_at TEXT NOT NULL,
                PRIMARY KEY (run_id, sequence),
                FOREIGN KEY (run_id) REFERENCES dashboard_run(run_id)
            );
            """
        )
        self._conn.commit()
        with self._lock:
            self._recover_orphaned_runs_locked()

    def _recover_orphaned_runs_locked(self) -> None:
        rows = self._conn.execute(
            "SELECT run_id FROM dashboard_run WHERE status IN ('queued', 'running')"
        ).fetchall()
        if not rows:
            return
        finished_at = utc_now()
        for (run_id,) in rows:
            error = "Dashboard restarted before the run completed"
            self._conn.execute(
                """
                UPDATE dashboard_run
                SET status = 'failed', finished_at = ?, error = ?
                WHERE run_id = ? AND status IN ('queued', 'running')
                """,
                (finished_at, error, run_id),
            )
            self._add_event_locked(
                run_id,
                "status",
                {"status": "failed", "error": error},
            )
        self._conn.commit()

    def create(self, job_id: str, job_label: str) -> str:
        run_id = uuid.uuid4().hex[:12]
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO dashboard_run
                    (run_id, job_id, job_label, status, created_at)
                VALUES (?, ?, ?, 'queued', ?)
                """,
                (run_id, job_id, job_label, utc_now()),
            )
            self._conn.commit()
        return run_id

    def mark_running(self, run_id: str) -> None:
        with self._lock:
            cursor = self._conn.execute(
                """
                UPDATE dashboard_run
                SET status = 'running', started_at = ?
                WHERE run_id = ? AND status = 'queued'
                """,
                (utc_now(), run_id),
            )
            if cursor.rowcount == 0:
                return
            self._add_event_locked(run_id, "status", {"status": "running"})
            self._conn.commit()

    def append_log(self, run_id: str, text: str) -> None:
        if not text:
            return
        with self._lock:
            row = self._conn.execute(
                "SELECT log FROM dashboard_run WHERE run_id = ?", (run_id,)
            ).fetchone()
            if row is None:
                return
            safe_text = redact_log(text)
            current = (row[0] or "") + safe_text
            bounded = current[-self.max_log_chars :]
            self._conn.execute(
                "UPDATE dashboard_run SET log = ? WHERE run_id = ?", (bounded, run_id)
            )
            self._add_event_locked(run_id, "log", {"text": safe_text[-2000:]})
            self._conn.commit()

    def finish(
        self,
        run_id: str,
        status: str,
        exit_code: int | None,
        error: str | None = None,
    ) -> None:
        if status not in {"succeeded", "failed", "cancelled"}:
            raise ValueError(f"invalid terminal status: {status}")
        with self._lock:
            cursor = self._conn.execute(
                """
                UPDATE dashboard_run
                SET status = ?, finished_at = ?, exit_code = ?, error = ?
                WHERE run_id = ? AND status IN ('queued', 'running')
                """,
                (status, utc_now(), exit_code, redact_log(error) if error else None, run_id),
            )
            if cursor.rowcount == 0:
                return
            self._add_event_locked(
                run_id,
                "status",
                {
                    "status": status,
                    "exit_code": exit_code,
                    "error": redact_log(error) if error else None,
                },
            )
            self._conn.commit()

    def _add_event_locked(self, run_id: str, event_type: str, payload: dict[str, Any]):
        sequence = self._conn.execute(
            "SELECT COALESCE(MAX(sequence), 0) + 1 FROM dashboard_run_event WHERE run_id = ?",
            (run_id,),
        ).fetchone()[0]
        self._conn.execute(
            """
            INSERT INTO dashboard_run_event
                (run_id, sequence, event_type, payload, created_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (run_id, sequence, event_type, json.dumps(payload), utc_now()),
        )
        self._conn.execute(
            """
            DELETE FROM dashboard_run_event
            WHERE run_id = ? AND sequence <= (
                SELECT COALESCE(MAX(sequence), 0) - ?
                FROM dashboard_run_event WHERE run_id = ?
            )
            """,
            (run_id, self.max_events_per_run, run_id),
        )

    @staticmethod
    def _row_to_dict(
        row: sqlite3.Row | tuple[Any, ...] | None,
        include_log: bool = True,
    ) -> dict[str, Any] | None:
        if row is None:
            return None
        run_id, job_id, job_label, status, created, started, finished, exit_code, log, error = row
        result = {
            "run_id": run_id,
            "job_id": job_id,
            "job_label": job_label,
            "status": status,
            "created_at": created,
            "started_at": started,
            "finished_at": finished,
            "duration_seconds": _parse_duration(started, finished),
            "exit_code": exit_code,
            "error": error,
        }
        if include_log:
            result["log"] = log or ""
        return result

    def get(self, run_id: str, include_log: bool = True) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                """
                SELECT run_id, job_id, job_label, status, created_at, started_at,
                       finished_at, exit_code, log, error
                FROM dashboard_run WHERE run_id = ?
                """,
                (run_id,),
            ).fetchone()
        return self._row_to_dict(row, include_log)

    def list(self, limit: int = 50, include_log: bool = False) -> list[dict[str, Any]]:
        limit = min(max(1, limit), 200)
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT run_id, job_id, job_label, status, created_at, started_at,
                       finished_at, exit_code, log, error
                FROM dashboard_run ORDER BY created_at DESC, rowid DESC LIMIT ?
                """,
                (limit,),
            ).fetchall()
        return [self._row_to_dict(row, include_log) for row in rows]

    def close(self) -> None:
        with self._lock:
            self._conn.close()


class SubprocessRunner:
    """Run Scrapy in a child process and forward output to the coordinator."""

    def __init__(self, working_directory: str | Path = PROJECT_DIR):
        self.working_directory = str(working_directory)

    def start(self, run_id, job, on_output, on_finish):
        process = subprocess.Popen(
            job.command(),
            cwd=self.working_directory,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            env=os.environ.copy(),
        )
        threading.Thread(
            target=self._monitor,
            args=(process, run_id, on_output, on_finish),
            daemon=True,
        ).start()
        return process

    @staticmethod
    def _monitor(process, run_id, on_output, on_finish):
        try:
            if process.stdout is not None:
                for line in process.stdout:
                    try:
                        on_output(run_id, line)
                    except Exception:
                        # A dashboard shutdown must not strand the child process
                        # just because its store is already closing.
                        continue
        except Exception as exc:
            try:
                on_output(run_id, f"Runner monitor error: {exc}\n")
            except Exception:
                pass
        finally:
            try:
                return_code = process.wait()
            except Exception as exc:
                return_code = -1
                try:
                    on_output(run_id, f"Runner wait error: {exc}\n")
                except Exception:
                    pass
            try:
                on_finish(run_id, return_code)
            except Exception:
                pass


class RunCoordinator:
    """Deep run lifecycle interface used by both the UI and future CLI tools."""

    def __init__(
        self,
        store: RunStateStore,
        runner: Runner,
        jobs: Iterable[JobDefinition] = JOB_DEFINITIONS,
    ):
        self.store = store
        self.runner = runner
        self._jobs = {job.id: job for job in jobs}
        self._handles: dict[str, ProcessHandle] = {}
        self._cancelled: set[str] = set()
        self._lock = threading.RLock()
        self._shutdown = False

    def jobs(self) -> list[dict[str, Any]]:
        runs = self.store.list(200)
        latest: dict[str, dict[str, Any]] = {}
        for run in runs:
            latest.setdefault(run["job_id"], run)
        return [
            {
                "id": job.id,
                "label": job.label,
                "spider": job.spider,
                "description": job.description,
                "stages": list(job.stages),
                "latest_run": latest.get(job.id),
            }
            for job in self._jobs.values()
        ]

    def submit(self, job_id: str) -> dict[str, Any]:
        with self._lock:
            if self._shutdown:
                raise ValueError("run coordinator is shut down")
            job = self._jobs[job_id]
            active = self.store.list(200)
            if any(
                run["job_id"] == job_id
                and run["status"] in {"queued", "running"}
                for run in active
            ):
                raise ValueError(f"job already running: {job_id}")
            run_id = self.store.create(job.id, job.label)
            self.store.mark_running(run_id)
            try:
                # Keep registration atomic with process creation. The monitor
                # thread may finish immediately, but it cannot race cancellation.
                handle = self.runner.start(
                    run_id, job, self._on_output, self._on_finish
                )
            except Exception as exc:
                self.store.finish(run_id, "failed", None, str(exc))
            else:
                self._handles[run_id] = handle
        return self.store.get(run_id)

    def get_run(self, run_id: str) -> dict[str, Any] | None:
        return self.store.get(run_id)

    def runs(self, limit: int = 50) -> list[dict[str, Any]]:
        return self.store.list(limit)

    def cancel(self, run_id: str) -> dict[str, Any]:
        with self._lock:
            run = self.store.get(run_id)
            if run is None:
                raise KeyError(run_id)
            if run["status"] in {"succeeded", "failed", "cancelled"}:
                return run
            self._cancelled.add(run_id)
            handle = self._handles.get(run_id)
            warning = self._terminate_handle(handle)
            if warning:
                self.store.append_log(run_id, f"Cancellation warning: {warning}\n")
            self.store.finish(run_id, "cancelled", None, "Cancelled by operator")
            return self.store.get(run_id)

    def retry(self, run_id: str) -> dict[str, Any]:
        run = self.store.get(run_id)
        if run is None:
            raise KeyError(run_id)
        if run["status"] not in {"failed", "cancelled"}:
            raise ValueError("only failed or cancelled runs can be retried")
        return self.submit(run["job_id"])

    def _on_output(self, run_id: str, text: str) -> None:
        with self._lock:
            if not self._shutdown:
                self.store.append_log(run_id, text)

    def _on_finish(self, run_id: str, return_code: int) -> None:
        with self._lock:
            cancelled = run_id in self._cancelled
            self._handles.pop(run_id, None)
            self._cancelled.discard(run_id)
            if cancelled or self._shutdown:
                return
            status = "succeeded" if return_code == 0 else "failed"
            error = None if status == "succeeded" else f"Process exited with code {return_code}"
            self.store.finish(run_id, status, return_code, error)

    @staticmethod
    def _terminate_handle(handle: ProcessHandle | None) -> str | None:
        if handle is None:
            return None
        try:
            handle.terminate()
        except Exception as exc:
            return str(exc)
        return None

    @staticmethod
    def _wait_for_exit(handle: ProcessHandle) -> None:
        wait = getattr(handle, "wait", None)
        if not callable(wait):
            return
        try:
            wait(timeout=2.0)
            return
        except subprocess.TimeoutExpired:
            kill = getattr(handle, "kill", None)
            if callable(kill):
                try:
                    kill()
                except Exception:
                    return
            try:
                wait(timeout=2.0)
            except Exception:
                return
        except Exception:
            return

    def shutdown(self) -> None:
        """Stop active children before the HTTP adapter closes the store."""

        with self._lock:
            if self._shutdown:
                return
            self._shutdown = True
            active = [
                run for run in self.store.list(200)
                if run["status"] in {"queued", "running"}
            ]
            handles = []
            for run in active:
                run_id = run["run_id"]
                self._cancelled.add(run_id)
                handle = self._handles.get(run_id)
                if handle is not None:
                    handles.append(handle)
                    warning = self._terminate_handle(handle)
                    if warning:
                        self.store.append_log(run_id, f"Shutdown warning: {warning}\n")
                self.store.finish(run_id, "cancelled", None, "Dashboard shutting down")
        for handle in handles:
            self._wait_for_exit(handle)


class DataCatalog:
    """Read-only crawler data counts for the dashboard overview."""

    TABLES = (
        "course",
        "course_legacy",
        "teacher",
        "teacher_legacy",
        "rate",
        "rate_legacy",
        "course_remain",
        "remain_legacy",
    )

    def __init__(self, db_path: str | Path = DEFAULT_CRAWLER_DB):
        self.db_path = Path(db_path)

    def snapshot(self) -> dict[str, Any]:
        if not self.db_path.exists():
            return {
                "available": False,
                "path": str(self.db_path),
                "tables": {},
                "error": "Crawler database not found",
            }
        conn = None
        try:
            conn = sqlite3.connect(f"file:{self.db_path}?mode=ro", uri=True)
            names = {
                row[0].casefold(): row[0]
                for row in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table'"
                )
            }
            counts: dict[str, int] = {}
            for table in self.TABLES:
                actual = names.get(table.casefold())
                if actual is None:
                    counts[table] = 0
                    continue
                counts[table] = conn.execute(
                    f'SELECT COUNT(*) FROM "{actual.replace(chr(34), chr(34) * 2)}"'
                ).fetchone()[0]
            return {"available": True, "path": str(self.db_path), "tables": counts}
        except (OSError, sqlite3.Error) as exc:
            return {
                "available": False,
                "path": str(self.db_path),
                "tables": {},
                "error": str(exc),
            }
        finally:
            if conn is not None:
                conn.close()


class DashboardService:
    """JSON-ready application interface used by the HTTP adapter."""

    def __init__(self, coordinator: RunCoordinator, catalog: DataCatalog):
        self.coordinator = coordinator
        self.catalog = catalog

    def overview(self) -> dict[str, Any]:
        runs = self.coordinator.runs(200)
        counts = Counter(run["status"] for run in runs)
        active = [run for run in runs if run["status"] in {"queued", "running"}]
        return {
            "service": "DGSPDR Control Plane",
            "health": "ok",
            "active_runs": len(active),
            "run_counts": dict(counts),
            "latest_run": runs[0] if runs else None,
            "data": self.catalog.snapshot(),
        }

    def jobs(self):
        return {"jobs": self.coordinator.jobs()}

    def runs(self, limit: int = 50):
        return {"runs": self.coordinator.runs(limit)}

    def get_run(self, run_id: str):
        return self.coordinator.get_run(run_id)

    def start(self, job_id: str):
        return self.coordinator.submit(job_id)

    def cancel(self, run_id: str):
        return self.coordinator.cancel(run_id)

    def retry(self, run_id: str):
        return self.coordinator.retry(run_id)


def make_handler(service: DashboardService, static_dir: Path = STATIC_DIR):
    class DashboardRequestHandler(BaseHTTPRequestHandler):
        server_version = "DGSPDRDashboard/0.1"

        def _send_json(self, value: Any, status: int = 200):
            body = json.dumps(value, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _error(self, status: int, message: str):
            self._send_json({"error": message}, status)

        def do_GET(self):  # noqa: N802
            path = unquote(urlparse(self.path).path)
            try:
                if path == "/api/health":
                    return self._send_json({"status": "ok", "service": "DGSPDR Control Plane"})
                if path == "/api/overview":
                    return self._send_json(service.overview())
                if path == "/api/jobs":
                    return self._send_json(service.jobs())
                if path == "/api/runs":
                    return self._send_json(service.runs())
                if path.startswith("/api/runs/"):
                    run_id = path.removeprefix("/api/runs/")
                    run = service.get_run(run_id)
                    if run is None:
                        return self._error(404, "Run not found")
                    return self._send_json(run)
                self._serve_static(path)
            except (KeyError, ValueError) as exc:
                self._error(404, str(exc))
            except Exception as exc:  # Keep the local dashboard available on read errors.
                self._error(500, str(exc))

        def do_POST(self):  # noqa: N802
            path = unquote(urlparse(self.path).path).rstrip("/")
            try:
                if path.startswith("/api/jobs/") and path.endswith("/runs"):
                    job_id = path.removeprefix("/api/jobs/").removesuffix("/runs")
                    if job_id not in {job["id"] for job in service.coordinator.jobs()}:
                        return self._error(404, "Job not found")
                    return self._send_json(service.start(job_id), 202)
                if path.startswith("/api/runs/") and path.endswith("/cancel"):
                    run_id = path.removeprefix("/api/runs/").removesuffix("/cancel")
                    return self._send_json(service.cancel(run_id))
                if path.startswith("/api/runs/") and path.endswith("/retry"):
                    run_id = path.removeprefix("/api/runs/").removesuffix("/retry")
                    return self._send_json(service.retry(run_id), 202)
                self._error(404, "Route not found")
            except KeyError:
                self._error(404, "Run or job not found")
            except ValueError as exc:
                self._error(409, str(exc))
            except Exception as exc:
                self._error(500, str(exc))

        def _serve_static(self, path: str):
            if path in {"", "/", "/index.html"}:
                relative = "index.html"
            elif path.startswith("/assets/"):
                relative = path.removeprefix("/assets/")
            else:
                relative = path.removeprefix("/")
            candidate = (static_dir / relative).resolve()
            root = static_dir.resolve()
            if root != candidate and root not in candidate.parents:
                return self._error(404, "Asset not found")
            if not candidate.is_file():
                return self._error(404, "Asset not found")
            body = candidate.read_bytes()
            content_type = mimetypes.guess_type(candidate.name)[0] or "application/octet-stream"
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format, *args):
            return

    return DashboardRequestHandler


def create_server(
    service: DashboardService,
    host: str = "127.0.0.1",
    port: int = 8787,
    static_dir: Path = STATIC_DIR,
):
    return ThreadingHTTPServer((host, port), make_handler(service, static_dir))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run the DGSPDR control-plane dashboard")
    parser.add_argument("--host", default=os.getenv("DASHBOARD_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.getenv("DASHBOARD_PORT", "8787")))
    parser.add_argument("--dashboard-db", default=os.getenv("DASHBOARD_DB", str(DEFAULT_DASHBOARD_DB)))
    parser.add_argument("--crawler-db", default=os.getenv("CRAWLER_DB", str(DEFAULT_CRAWLER_DB)))
    args = parser.parse_args(argv)
    if args.host not in LOOPBACK_HOSTS and os.getenv("DASHBOARD_ALLOW_REMOTE") != "1":
        parser.error(
            "refusing non-loopback host without DASHBOARD_ALLOW_REMOTE=1; "
            "the dashboard has no authentication"
        )

    store = RunStore(args.dashboard_db)
    coordinator = RunCoordinator(store, SubprocessRunner(PROJECT_DIR))
    service = DashboardService(coordinator, DataCatalog(args.crawler_db))
    server = None
    try:
        server = create_server(service, args.host, args.port)
        print(f"DGSPDR dashboard listening on http://{args.host}:{args.port}")
        server.serve_forever()
    except KeyboardInterrupt:
        return 0
    finally:
        coordinator.shutdown()
        if server is not None:
            server.server_close()
        store.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
