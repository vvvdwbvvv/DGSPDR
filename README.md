# DGSPDR

![Python](https://img.shields.io/badge/python-311+-blue.svg)
![Scrapy](https://img.shields.io/badge/scrapy-2.0+-green.svg)

DGSPDR crawls National Chengchi University (NCCU) course data into a local SQLite database: courses, syllabi, teachers, remaining places and course evaluation comments. It searches the course catalogue level by level, can fetch only the courses that are missing, and has a local dashboard for starting and monitoring crawls.

## Quick start

Requires Python 3.11 or later.

```bash
git clone <repository-url>
cd DGSPDR

python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt pytest "scrapy<2.16"
```

> [!IMPORTANT]
> Keep `scrapy<2.16` on this branch. With newer versions the course spiders finish without fetching anything and without an error. See [the explanation and fix](docs/OPERATIONS.md#a-course-spider-finishes-immediately-with-no-requests).

Create `.env` at the repo root:

```bash
YEAR=115
SEM=1
# Only needed for `make teacher`
USERNAME=your_username
PASSWORD=your_password
```

Then run the tests and a first crawl:

```bash
make test_all
make courses_legacy
```

The data is saved in `NCCUCrawl/data.db`. The course spiders also have the semester [set in code](docs/OPERATIONS.md#changing-the-semester), so check it before you crawl.

## Commands

| Command | What it does |
|---|---|
| `make courses_legacy` | Fetch all courses into `course_legacy` |
| `make courses_complete_it` | Fetch only the courses missing from `course_legacy` |
| `make courses_export_upsert` | Run both of the above, then export the `course` table to SQL |
| `make courses` | Fetch all courses into the newer `course` schema |
| `make teacher` | Collect teacher IDs. **Deletes the account's course tracking list.** |
| `make rate_lagacy` | Fetch course evaluation comments (the target name has this typo) |
| `make dashboard` | Start the dashboard at `http://127.0.0.1:8787/` |
| `make test_all` | Run all tests |
| `make checkstyle` | Lint and format with `ruff`. **Rewrites files in place.** |

Read the [operations guide](docs/OPERATIONS.md) before a full run: the commands depend on each other, and some have known problems.

## Documentation

| Document | Contents |
|---|---|
| [Operations guide](docs/OPERATIONS.md) | Configuration, every spider, run order, troubleshooting |
| [Data model](docs/DATA_MODEL.md) | Tables, identifiers, known schema mismatch |
| [Dashboard and API](docs/DASHBOARD_API.md) | Dashboard settings and HTTP endpoints |
| [Dashboard spec](docs/specs/run-control-dashboard.md) | Design decisions behind the dashboard |
| [Handover guide](docs/HANDOVER.md) | Project background from October 2025. Where it differs from the documents above, follow those. |

## Project layout

```
DGSPDR/
├── NCCUCrawl/                    # Scrapy project; run scrapy from here
│   ├── NCCUCrawl/
│   │   ├── spiders/              # one file per crawler
│   │   ├── test/
│   │   ├── items.py              # item definitions
│   │   ├── pipelines.py          # clean-up, table creation, upserts
│   │   ├── settings.py
│   │   ├── config.py             # .env loading and NCCU URLs
│   │   ├── auth_curl.py          # NCCU login
│   │   ├── client.py             # course tracking list client
│   │   ├── otel.py               # Discord and OpenTelemetry reporting
│   │   └── dashboard.py          # dashboard server
│   ├── quickfix.py               # converts the SQL export to upserts
│   └── data.db                   # crawled data (not in git)
├── docs/
├── requirements.txt
└── Makefile
```

## How it works

### Hierarchical search

```python
# priority
1. 3 (dp1-dp2-dp3)   priority=100
2. 2 (dp1-dp2-∅)     priority=90
3. 1 (dp1-∅-∅)       priority=80
4. 0 (∅-∅-∅)         priority=70
```


```log
[three_level] 02-A4-P65: Total=41, Missing=1, New=1, Scheduled=0
[three_level] 01-A1-138: Total=44, Missing=6, New=6, Scheduled=0
[two_level] 02-A4-∅: Total=449, Missing=8, New=0, Scheduled=8  # 全部已在三階層找到！
[one_level] 02-∅-∅: Total=489, Missing=8, New=0, Scheduled=8   # 完美去重
```

### Example statistics

```log
=== Smart Hierarchical Search Statistics ===
Database existing courses: 2820
Found missing courses: 50
Successfully processed: 50
Success rate: 100.0%
Deduplication efficiency: 98.3%
API requests: 377/500 (節省 123 個請求)
```


### Smart completion

`SmartCoursesSpider`:

1. Loads the course numbers in `course_legacy`.
2. Finds the ones in `CoursesList.csv` that are missing from it.
3. Looks for them with the hierarchical search.
4. Requests any that are still missing directly by course ID.

## Test

```bash
cd NCCUCrawl
python -m pytest -v

python -m pytest NCCUCrawl/test/spiders/test_courses_deprecated.py -v
```
