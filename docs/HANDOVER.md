DGSPDR Handover Guide

This guide introduces the DGSPDR project so another engineer can set up, run, and extend it confidently. It covers architecture, configuration, data model, operations, and troubleshooting.

Overview
- Purpose: Crawl NCCU course-related data and persist it into SQLite for analysis and exports.
- Core features:
  - Hierarchical course crawling (3-level → 2-level → 1-level → all) with deduplication and a smart mode that only fetches missing courses.
  - Syllabus extraction and bilingual fields (ZH/EN) when available.
  - Course remain/limit breakdown scraping.
  - Legacy spiders retained for backward compatibility.
  - Observability via Discord webhook and optional OpenTelemetry.

Tech Stack
- Python 3.11; Scrapy 2.x; SQLite
- requests, python-dotenv, tqdm, beautifulsoup4, toml
- Make (for workflows)

Repository Layout (selected)
- NCCUCrawl/ (Scrapy project)
  - NCCUCrawl/items.py (item schemas)
  - NCCUCrawl/pipelines.py (ETL + SQLite upserts)
  - NCCUCrawl/settings.py (pipelines, extensions, concurrency)
  - NCCUCrawl/otel.py (observability/Discord)
  - NCCUCrawl/spiders/
    - courses.py (modern course crawler)
    - remain.py (remain/limits)
    - courses_deprecated.py (legacy course crawler)
    - courses_deprecated_patch.py (SmartCourses + DB/CSV comparator)
    - teacher_deprecated.py (legacy teacher flow w/ tracking)
  - NCCUCrawl/client.py (CourseTracker using curl)
  - NCCUCrawl/auth.py (legacy TLS auth client)
  - NCCUCrawl/config.py (env-based config + URL helpers)
- NCCUCrawl/data.db (SQLite)
- Makefile (common commands)
- requirements.txt (base deps; add scrapy/pytest manually)

Setup
1) Python env: use Python 3.11 and a virtualenv.
2) Install deps:
   - Base: pip install -r requirements.txt
   - Runtime: pip install scrapy pytest
   - Dev (optional): pip install ruff
3) Create .env at repo root (used by NCCUCrawl/config.py, settings):
   YEAR=114
   SEM=1
   USERNAME=your_username
   PASSWORD=your_password
   DISCORD_WEBHOOK_URL=
   OTEL_SERVICE_NAME=DGSPDR
   OTEL_EXPORTER_OTLP_ENDPOINT=

How Data Flows
1) Spiders emit items (NCCUCrawl/items.py).
2) ETLPipeline normalizes; SCSRSQLitePipeline upserts into data.db.
3) Observability extension can post end-of-run stats to Discord.

Key Settings (NCCUCrawl/settings.py)
- ITEM_PIPELINES: ETLPipeline (normalize), SCSRSQLitePipeline (persist)
- EXTENSIONS: NCCUCrawl.otel.ObservabilityExtension
- Concurrency and throttling enabled; adjust if needed.

Running Crawlers (Makefile targets)
- make courses → modern courses spider (persists to course table)
- make courses_legacy → legacy course spider (course_legacy, etc.)
- make courses_complete_it → smart missing-only legacy workflow
- make courses_export_upsert → legacy + smart, dump SQL, quickfix to output_fixed.sql
- make teacher → legacy teacher spider
- make test_all → run tests

Configuration Details
- NCCUCrawl/config.py: loads YEAR/SEM/USERNAME/PASSWORD; constructs NCCU endpoints.
- NCCUCrawl/auth.py: relaxed TLS adapter for compatibility (use cautiously).
- NCCUCrawl/client.py: curl-based CourseTracker for tracing add/del/list (requires curl in PATH).
- NCCUCrawl/otel.py: Discord webhook on spider close; optional OTEL exporter.

Data Model (SQLite)
- Modern tables: teacher, course, course_remain, rate.
- Legacy tables: course_legacy, teacher_legacy, rate_legacy, result, remain_legacy.
- See NCCUCrawl/NCCUCrawl/pipelines.py for exact DDL and upsert logic.

Extending & Maintenance
- New spider: place in NCCUCrawl/NCCUCrawl/spiders, emit items from items.py, update ETLPipeline and SCSRSQLitePipeline if new fields, add custom_settings as needed.
- ETL rules: adjust mappings and defaults in ETLPipeline.
- Observability: set DISCORD_WEBHOOK_URL; configure OTEL_* for traces.
- Dependencies: consider pinning scrapy/pytest in requirements.txt or Pipfile.

Operational Notes
- Concurrency: tune CONCURRENT_REQUESTS, CONCURRENT_REQUESTS_PER_DOMAIN, DOWNLOAD_DELAY if blocked.
- TLS quirks: auth uses relaxed TLS; avoid outside NCCU endpoints; never commit credentials.
- Credentials: keep .env local; use secure env in CI/CD.

Troubleshooting
- curl not found: install curl and ensure PATH includes it.
- Auth/login fails: verify USERNAME/PASSWORD; legacy TLS may be required.
- No DB writes: ensure ITEM_PIPELINES active and items emitted; inspect data.db.
- Duplicates: prefer smart workflow (make courses_complete_it) for legacy.
- No Discord alert: set DISCORD_WEBHOOK_URL and let spider finish.

Common Commands
- make checkstyle
- make courses | make courses_legacy | make courses_complete_it
- make courses_export_upsert | make teacher
- make test_all

Suggested Next Improvements
- Pin scrapy/pytest; add ruff as dev dependency.
- Consolidate legacy vs modern schemas or add ETL migration.
- Replace relaxed TLS auth if server supports stronger TLS; isolate credentials.
- Add CI to run lint/tests; optional dry-run crawls.

Contacts & Ownership
- Observability service name: DGSPDR (configurable).
- Update this guide and Makefile when adding new crawlers.

