# DGSPDR Run Control Dashboard

## Problem Statement

DGSPDR currently exposes crawler work as independent Make targets and Scrapy processes. A user cannot see which job is running, how far it has progressed, what failed, or which data was produced without reading terminal output and inspecting SQLite manually. The future UI should feel like a small Apache Flink control plane while keeping the existing spiders usable.

## Solution

Introduce a local Run Coordinator module behind a small interface. It owns allow-listed job definitions, starts Scrapy jobs through an adapter, records run state and bounded output, and exposes read-only snapshots and control operations to a browser dashboard. The first UI provides an overview, job cards, run history, stage graph, recent logs, and data counts. Existing spiders remain the crawler implementation; the dashboard does not rewrite them.

## User Stories

1. As a crawler operator, I want to see whether the dashboard is healthy, so that I know the control plane is available.
2. As a crawler operator, I want to see the configured crawler jobs, so that I understand what work can be started.
3. As a crawler operator, I want to start an allow-listed crawler job from the dashboard, so that I do not need to remember Make or Scrapy commands.
4. As a crawler operator, I want each execution to have a stable run ID, so that I can refer to one execution unambiguously.
5. As a crawler operator, I want to see queued, running, succeeded, failed, and cancelled states, so that I can understand the lifecycle of a run.
6. As a crawler operator, I want to see start time, finish time, duration, and exit code, so that I can diagnose slow or failed work.
7. As a crawler operator, I want to see bounded recent logs for a run, so that I can inspect failures without opening a terminal.
8. As a crawler operator, I want to cancel a running job, so that a bad or expensive crawl can be stopped safely.
9. As a crawler operator, I want to retry a failed job using the same allow-listed definition, so that transient failures are recoverable.
10. As a crawler operator, I want to see a simple stage graph for a run, so that I can understand the relationship between discovery, detail, enrichment, and persistence.
11. As a crawler operator, I want to see total database rows for the principal data tables, so that I can confirm that a run produced data.
12. As a crawler operator, I want to see a recent-runs table, so that I can compare executions and identify recurring failures.
13. As a crawler operator, I want the page to refresh automatically, so that I can monitor a run without manually reloading it.
14. As a crawler operator, I want the dashboard to remain useful when the database is unavailable, so that I can still inspect run state and understand the failure.
15. As a maintainer, I want the browser to depend on one run-oriented interface, so that UI changes do not require edits across every spider.
16. As a maintainer, I want subprocess execution to be allow-listed and argument-safe, so that the local control plane cannot execute arbitrary commands.
17. As a maintainer, I want fake runner and store adapters in tests, so that lifecycle behavior can be tested without network access or real crawls.
18. As a future platform operator, I want the run model to support a persistent store, so that a later multi-user or distributed deployment can evolve without replacing the UI contract.

## Implementation Decisions

- The first deep module is the Run Coordinator. Its interface covers job discovery, run submission, run snapshots, recent runs, cancellation, retry, and bounded event/log access.
- Job definitions are static and allow-listed. A job has an identifier, label, description, and Scrapy spider name. The coordinator never accepts an arbitrary executable or shell string from the browser.
- The destructive legacy teacher spider is intentionally not exposed by the dashboard allow-list until its delete-and-rebuild behavior has an explicit safety boundary.
- A Scrapy Runner Adapter executes a selected spider as a child process with an argument list, a fixed working directory, inherited safe environment, and captured combined output.
- A Run Store persists run metadata and bounded event records in a separate dashboard SQLite database so the existing crawler schema is not coupled to UI state. The store is replaceable through an internal adapter seam, and an interrupted queued/running run is recovered as failed on dashboard restart.
- Run states are `queued`, `running`, `succeeded`, `failed`, and `cancelled`. A run records timestamps, exit code, command label, and a bounded log tail.
- The HTTP interface is local-only by default and uses the Python standard library for the MVP. It serves the static dashboard and JSON endpoints for jobs, runs, overview counts, logs, start, and cancel operations. Remote binding requires an explicit environment override because the MVP has no authentication.
- At most one active run for a given job is allowed. This keeps the single-user SQLite-backed control plane from launching duplicate spiders through repeated clicks or browser tabs.
- The UI uses a dark, dense control-plane layout inspired by Flink: overview metrics, active runs, a stage graph, job cards, recent runs, and data-store counts. It does not require a frontend build tool for the MVP.
- The initial stage graph is descriptive rather than a second execution engine: source discovery, detail enrichment, syllabus/remain work, and persistence. Actual Scrapy behavior remains behind the runner adapter.
- The dashboard reads principal table counts defensively and reports database errors in the overview instead of failing the entire page.
- The first release is a local single-user control plane. Authentication, RBAC, remote deployment, distributed workers, streaming event transport, and schema migration of the legacy crawler tables are out of scope.

## Testing Decisions

- Tests cross the Run Coordinator interface and assert externally visible lifecycle behavior: job allow-listing, run creation, state transitions, bounded logs, cancellation, retry, and persistence across store reloads.
- The subprocess runner is tested with a fake process adapter; tests must not invoke network crawls.
- HTTP handler tests exercise JSON responses and control routes using an in-process server and a temporary dashboard database.
- Read-model tests cover healthy and missing/corrupt crawler databases and verify that overview counts remain shaped consistently.
- Static asset tests verify that the dashboard is served and contains the key control-plane regions.
- Existing Scrapy spider tests remain unchanged; the UI module does not assert spider implementation details.

## Out of Scope

- Rewriting or migrating all legacy spiders.
- Fixing every existing crawler/database issue found in the earlier code review.
- Distributed execution, worker pools, queues, checkpoints, or a full Flink-compatible runtime.
- Remote authentication, multi-user permissions, or public internet exposure.
- Editing arbitrary job definitions from the browser.
- Replacing SQLite with PostgreSQL in the first release.

## Further Notes

The Run Coordinator is intentionally the first seam. A later Event Sink module can attach Scrapy signals and database counters to the same run ID, while a later Data Store module can provide staging snapshots and validation without changing the browser interface.
