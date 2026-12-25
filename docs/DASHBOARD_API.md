# Dashboard and HTTP API

`make dashboard` starts a local web page and JSON API for starting crawlers and following their runs. The design background is in [specs/run-control-dashboard.md](specs/run-control-dashboard.md).

> [!WARNING]
> **The dashboard has no authentication** and does not check where a request came from. Anyone who can reach the port can start crawls. Keep it on the local machine.

## Configuration

| Variable | Flag | Default |
|---|---|---|
| `DASHBOARD_HOST` | `--host` | `127.0.0.1` |
| `DASHBOARD_PORT` | `--port` | `8787` |
| `DASHBOARD_DB` | `--dashboard-db` | `NCCUCrawl/dashboard.db` |
| `CRAWLER_DB` | `--crawler-db` | `NCCUCrawl/data.db` |
| `DASHBOARD_ALLOW_REMOTE` | none | unset; must be `1` to listen on a non-local address |

`CRAWLER_DB` changes only the row counts shown on the page. Crawlers started from the dashboard still write to `NCCUCrawl/data.db`.

To pass flags, run it directly: `cd NCCUCrawl && python3 -m NCCUCrawl.dashboard --port 9000`.

## Jobs

Only these jobs can be started:

| Job ID | Spider |
|---|---|
| `courses` | `courses` |
| `courses_legacy` | `courses_deprecated` |
| `smart_courses` | `smart_courses` |
| `rate_legacy` | `rate_legacy` |
| `remain` | `remain` |
| `remain_deprecated` | `remain_deprecated` |

`teacher_legacy` is left out on purpose because it [deletes the account's tracking list](OPERATIONS.md#spiders).

To add a job, add a `JobDefinition` to `JOB_DEFINITIONS` in `NCCUCrawl/NCCUCrawl/dashboard.py`.

## Endpoints

| Method and path | Success | Returns |
|---|---|---|
| `GET /api/health` | 200 | `status` and `service` |
| `GET /api/overview` | 200 | Active run count, counts by status, latest run, database row counts |
| `GET /api/jobs` | 200 | `jobs`, each with its latest run |
| `GET /api/runs` | 200 | `runs`: the 50 most recent, without logs |
| `GET /api/runs/{run_id}` | 200 | One run, including `log` |
| `POST /api/jobs/{job_id}/runs` | 202 | The new run |
| `POST /api/runs/{run_id}/cancel` | 200 | The run. A finished run is returned unchanged. |
| `POST /api/runs/{run_id}/retry` | 202 | A **new** run of the same job |

`POST` requests take no body.

```bash
curl http://127.0.0.1:8787/api/jobs
curl -X POST http://127.0.0.1:8787/api/jobs/courses_legacy/runs   # starts a real crawl
curl http://127.0.0.1:8787/api/runs/<run_id>
curl -X POST http://127.0.0.1:8787/api/runs/<run_id>/cancel
```

### Errors

Errors are returned as `{"error": "message"}`.

| Status | When |
|---|---|
| 404 | Unknown job, run or path |
| 409 | The job is already queued or running, or you retried a run that has not failed or been cancelled |
| 500 | Unexpected error |

If the crawler database is missing or unreadable, `/api/overview` still returns 200, with `data.available` set to `false` and the reason in `data.error`.

## Runs

| Field | Meaning |
|---|---|
| `run_id`, `job_id`, `job_label` | Identifiers and display name |
| `status` | `queued`, `running`, `succeeded`, `failed` or `cancelled` |
| `created_at`, `started_at`, `finished_at` | UTC timestamps |
| `duration_seconds` | Time from start to finish |
| `exit_code` | Exit code of the Scrapy process; `null` if cancelled |
| `error` | Why the run failed or was cancelled |
| `log` | The last 12,000 characters of output; single-run endpoint only |

- **`succeeded` means the process exited with code 0**, not that data was saved. Scrapy also exits with 0 when a crawl fetches nothing or items fail to save, so check the log and row counts.
- **Each job runs once at a time**, but different jobs can run together and will write to the same database.
- **Stopping the dashboard cancels its active runs.** If it crashes, runs left active are marked `failed` at the next start.
- **Logs are filtered for passwords and tokens** by pattern matching, which can miss unusual formats.
