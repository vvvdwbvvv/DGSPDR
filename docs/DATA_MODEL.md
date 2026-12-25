# Data model

Crawled data is stored in SQLite at `NCCUCrawl/data.db`. The tables are created in `NCCUCrawl/NCCUCrawl/pipelines.py`, which has the full column lists. The item classes are in `NCCUCrawl/NCCUCrawl/items.py`.

Each item is saved as an upsert, so running a spider again updates existing rows instead of duplicating them.

## Tables

| Table | Key | Filled by | Status |
|---|---|---|---|
| `course` | `id` | `courses` | Works on a new database; [fails on the current one](#the-gap-between-course_legacy-and-course) |
| `course_legacy` | `id` | `courses_deprecated`, `smart_courses` | In use |
| `course_remain` | `course_id` | `remain`, `remain_deprecated` | In use |
| `teacher_legacy` | `id` | `teacher_legacy` | In use |
| `rate_legacy` | `courseId`, `rowId` | `rate_legacy` | In use |
| `teacher` | `id` | nothing | No spider produces it |
| `rate` | none | nothing | Saving fails: the item fields do not match the SQL parameters |
| `remain_legacy` | `id` | nothing | Saving fails: `no such column: rogramRegistered`, a typo in the SQL |
| `result` | `courseId` | nothing | The pipeline has no active code for it |

## Identifiers

- **Course ID** = semester + course number. `1151` + `000211011` gives `1151000211011`.
- **Semester** = ROC year + semester. `1151` is year 115, semester 1.
- **`rate_legacy.rowId`** is the comment's position in the source page, not a stable ID. If the page order changes, a new crawl overwrites different rows.

## `course_legacy`

```python
{
    "id": "1141123456789",           # semester + course number
    "y": "114", "s": "1",            # year, semester
    "subNum": "123456789",           # course number
    "name": "課程名稱",
    "nameEn": "Course Name",
    "teacher": "教師姓名",
    "teacherEn": "Teacher Name",
    "dp1": "02", "dp2": "A4", "dp3": "P15",  # three-level category
    "point": 3.0,                    # credits
    "classroom": "商學院101",
    "time": "一34",
    "kind": 1,                       # see the table below
    "core": 1,                       # core general education (1 yes, 0 no)
    "lang": "中文",
    "syllabus": "課程大綱內容...",
    "objective": "教學目標..."
}
```

This is a selection; the table also has unit, note, URL and enrolment-rule columns.

### Course type (`kind`)

| Value | `course_legacy` | `course` |
|---|---|---|
| 1 | 必修 (required) | 必修 (required) |
| 2 | 選修 (elective) | 選修 (elective) |
| 3 | 群修 (group elective) | 群修 (group elective) |
| 4 | 通識 (general education) | not used |
| 0 | anything else | anything else, including 通識 |

## The gap between `course_legacy` and `course`

The code defines `course` with modern columns (`year`, `sub_num`, `name_en`). In the `data.db` inspected on 2026-12-25, `course` has the **legacy** columns instead (`y`, `subNum`, `nameEn`), and `course_legacy` does not exist. `RATE` likewise has the `rate_legacy` columns.

The likely explanation is that the legacy tables were copied or renamed by hand. Nothing in the repo records that step, so **confirm it with whoever maintains the database**.

It matters because different parts of the project expect different versions of `course`:

| Part | Needs `course` to have |
|---|---|
| `make courses` | modern columns |
| `make teacher` | legacy columns |
| `make courses_export_upsert` | the rows you want to export, in either form |

So one database cannot currently serve both `make courses` and `make teacher`. Back up `data.db` before renaming or replacing either table.

SQLite table names ignore case: `RATE` and `rate` are the same table, and so are `COURSE` and `course`.
