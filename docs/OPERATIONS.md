# Operations guide

How to configure and run each crawler, what it writes, and what currently does not work.
Checked against the `feature/monitoring-ui` branch on 2026-12-25, without running a live crawl.

## Before you run anything

1. **Activate the virtualenv.** Every `make` target calls plain `python3`.
2. **Check the Scrapy version.** On this branch, use `scrapy<2.16` ([why](#a-course-spider-finishes-immediately-with-no-requests)).
3. **Run through `make`, or `cd NCCUCrawl` first.** The pipeline opens `data.db` relative to the current directory, so running from anywhere else creates a second, empty database.
4. **Install the command-line tools you need.** `make teacher` uses `curl`, `make courses_export_upsert` uses `sqlite3`, and `make checkstyle` uses `ruff`.

## Configuration

Put these in a `.env` file at the repo root. It is gitignored. Variables already set in your shell take precedence.

| Variable | Used by | Notes |
|---|---|---|
| `YEAR`, `SEM` | `smart_courses`, `teacher_legacy`, `rate_legacy` | ROC year and semester. `YEAR=115` and `SEM=1` give semester `1151`. |
| `USERNAME`, `PASSWORD` | `teacher_legacy` | NCCU account. Only this spider logs in. |
| `DISCORD_WEBHOOK_URL` | all spiders | Optional. Posts run statistics when a spider closes. |
| `OBS_WEBHOOK_MENTIONS` | all spiders | Optional. Mentions to add to the Discord message. |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME`, `SERVICE_VERSION`, `DEPLOYMENT_ENV` | all spiders | Optional. Ignored unless the OpenTelemetry packages are installed; they are not in `requirements.txt`. |
| `DEBUG_CURL` | `teacher_legacy` | Set to `1` to print debug output for the course-tracking `curl` calls. |

Dashboard variables are listed in [DASHBOARD_API.md](DASHBOARD_API.md#configuration).

`config.toml` and `openssl.conf` are not read by any code in this repo. Editing them has no effect.

### Changing the semester

`YEAR` and `SEM` do **not** control every spider. The others have the semester written into `get_semesters()`:

| Spiders | Where to change it |
|---|---|
| `smart_courses`, `teacher_legacy`, `rate_legacy` | `YEAR` and `SEM` in `.env` |
| `courses`, `remain` | `get_semesters()` in `NCCUCrawl/NCCUCrawl/spiders/courses.py` |
| `courses_deprecated`, `remain_deprecated` | `get_semesters()` in `NCCUCrawl/NCCUCrawl/spiders/courses_deprecated.py` |

Update all three places together. Otherwise one run can mix semesters.

## Spiders

| Spider | Command | Reads | Writes to |
|---|---|---|---|
| `courses` | `make courses` | NCCU course API | `course` |
| `courses_deprecated` | `make courses_legacy` | NCCU course API | `course_legacy` |
| `smart_courses` | `make courses_complete_it` | `CoursesList.csv`, `course_legacy`, NCCU course API | `course_legacy` |
| `teacher_legacy` | `make teacher` | `course`, NCCU tracking list (login) | `teacher_legacy` |
| `rate_legacy` | `make rate_lagacy` (the target name has this typo) | `teacher_legacy`, NCCU evaluation pages | `rate_legacy` |
| `remain` | `cd NCCUCrawl && python3 -m scrapy crawl remain` | NCCU course API | `course_remain` |
| `remain_deprecated` | `cd NCCUCrawl && python3 -m scrapy crawl remain_deprecated` | NCCU course API | `course_remain` |

> [!WARNING]
> **`make teacher` deletes the account's course tracking list.** It removes every course already on the list, then adds and removes courses in batches to read teacher IDs. Do not run it with an account whose list matters. The dashboard leaves this spider out for the same reason.

### Smart completion

`smart_courses` fetches only the courses that are in `NCCUCrawl/CoursesList.csv` but not in `course_legacy`.

- **Run `make courses_legacy` first.** If `course_legacy` does not exist, the comparison fails and the spider has nothing to fetch.
- **The CSV needs a `CourseIndex` column** holding the nine-digit course number. The repo does not record how the file is exported.
- **It compares course numbers only, not semesters.** If `course_legacy` holds an older semester, a course with the same number counts as already fetched.
- **It stops scheduling detail requests at 500** (`api_limit`). Courses still missing after the hierarchical search are then requested directly by ID.

### Teacher options

Pass these with `-a`, for example `python3 -m scrapy crawl teacher_legacy -a batch_size=50`.

| Argument | Default | Meaning |
|---|---|---|
| `batch_size` | `100` | Courses added to the tracking list at a time |
| `year_sem` | `YEAR` + `SEM` | Semester to process |
| `courses_list` | none | Extra course numbers, separated by commas |
| `db_path` | `data.db` | Database to read course numbers from. Results are still written to `data.db`. |

## Running a full semester

1. Set the semester in [all three places](#changing-the-semester).
2. Run `make courses_legacy` to fill `course_legacy`.
3. Put the semester's `CoursesList.csv` in `NCCUCrawl/`, then run `make courses_complete_it`.
4. Get the new rows into `course`. **No command does this**; see [the gap between `course_legacy` and `course`](DATA_MODEL.md#the-gap-between-course_legacy-and-course).
5. Run `make teacher` to collect teacher IDs, after reading the warning above.
6. Run `make rate_lagacy` to fetch evaluation comments for those teachers.

`make courses_export_upsert` runs steps 2 and 3, then dumps the **`course`** table to `output.sql`. `quickfix.py` turns that into `output_fixed.sql`, with `INSERT OR REPLACE` and without `unistr()`. Because the crawl writes to `course_legacy`, the export does not include the rows it just fetched unless step 4 has been done.

## Troubleshooting

### A course spider finishes immediately with no requests

**Cause:** Scrapy 2.16 removed support for spiders that define only `start_requests()`. On this branch that affects `courses`, `courses_deprecated`, `smart_courses`, `remain` and `remain_deprecated`. The run ends without an error, and the dashboard would show it as succeeded.

**Fix:** install `"scrapy<2.16"`, or merge commit `45f665c`, which adds the missing `start()` methods. As of 2026-12-25 that commit is only on the maintainer's local `main` and has not been pushed.

### `table course has no column named year`

`make courses` is writing to a `course` table that has the legacy columns. See [DATA_MODEL.md](DATA_MODEL.md#the-gap-between-course_legacy-and-course).

### `no such table: course_legacy`

`smart_courses` ran before `courses_deprecated` had created the table. Run `make courses_legacy` first.

### `YEAR and SEM must form a four-digit semester`

`smart_courses` needs both variables, for example `YEAR=115` and `SEM=1`.

### `make teacher` reports `Failed to load course ids from db` or `No course ids to process`

The `course` table is missing, has the modern columns, or has no rows for the semester. The spider needs the legacy columns `id` and `subNum`. If login succeeded, the tracking list has been cleared even though nothing was fetched.

### `make test_token` does not work

The target is broken: Make expands its `$(...)` and `$ENCSTU` before the shell sees them.

### Login output contains secrets

`make test_login` and `make teacher` print the login response, including the session token. Do not paste that output into issues or chat.
