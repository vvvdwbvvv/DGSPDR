# DGSPDR

![Python](https://img.shields.io/badge/python-311+-blue.svg)
![Scrapy](https://img.shields.io/badge/scrapy-2.0+-green.svg)
![License](https://img.shields.io/badge/license-MIT-blue.svg)

New scrapy in NCCU, support hierarchical search and smart complete

For the full project handover and architecture guide, see docs/HANDOVER.md.

## Skeleton

```
DGSPDR/
├── NCCUCrawl/                    
│   ├── NCCUCrawl/
│   │   ├── spiders/
│   │   │   ├── courses_deprecated.py      
│   │   │   ├── courses_deprecated_patch.py 
│   │   │   └── teacher_deprecated.py      
│   │   ├── items.py              
│   │   ├── pipelines.py          
│   │   └── settings.py           
│   ├── test/                     
│   └── data.db                   
├── requirements.txt              
├── Makefile                     
└── README.md                    
```

## Installation

### 1. Setup

```bash
git clone <repository-url>
cd DGSPDR

pip install -r requirements.txt
pip install scrapy pytest
```

### 2. Usage

#### fetch all class
```bash
make courses
```
```bash
make courses_legacy
```

#### complete workflow
```bash
make courses_complete_it
```

#### with upsert preparation
```bash
make courses_export_upsert
```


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

## Stat

```log
=== Smart Hierarchical Search Statistics ===
Database existing courses: 2820
Found missing courses: 50
Successfully processed: 50
Success rate: 100.0%
Deduplication efficiency: 98.3%
API requests: 377/500 (節省 123 個請求)
```


### DB comparison

`SmartCoursesSpider` Automatically：
1. compare DB
2. recognize mssing in csv
3. hierarchichal search
4. fetch-remain

### Control-plane dashboard

Start the local Flink-style run dashboard with:

```bash
make dashboard
```

Open `http://127.0.0.1:8787/` to see allow-listed crawler jobs, active runs,
bounded logs, the descriptive stage graph, recent run history, and SQLite
table counts. The dashboard runs locally by default and stores its own run
metadata in `NCCUCrawl/dashboard.db`; it does not alter the crawler schema.

Useful overrides are `DASHBOARD_HOST`, `DASHBOARD_PORT`, and `DASHBOARD_DB`.
`CRAWLER_DB` (or `--crawler-db`) changes only the read-only catalog path shown
by the dashboard; crawler jobs continue to use their existing `data.db` path.
Non-loopback binding is rejected unless `DASHBOARD_ALLOW_REMOTE=1` is set; the
MVP has no authentication.

## Test

```bash
cd NCCUCrawl
python -m pytest -v

python -m pytest NCCUCrawl/test/spiders/test_courses_deprecated.py -v
```

### Data model (CourseLegacyItem)
```python
{
    "id": "1141123456789",           # 學期+課程編號
    "y": "114", "s": "1",            # 學年、學期
    "subNum": "123456789",           # 課程編號
    "name": "課程名稱",               # 中文課程名
    "nameEn": "Course Name",         # 英文課程名
    "teacher": "教師姓名",           # 中文教師名
    "teacherEn": "Teacher Name",     # 英文教師名
    "dp1": "02", "dp2": "A4", "dp3": "P15",  # 三層分類
    "point": 3.0,                    # 學分數
    "classroom": "商學院101",        # 教室
    "time": "一34",                  # 上課時間
    "kind": 1,                       # 課程類別 (1:必修 2:選修 3:群修 4:通識)
    "core": 1,                       # 核心能力 (1:是 0:否)
    "lang": "中文",                  # 授課語言
    "syllabus": "課程大綱內容...",   # 課程大綱
    "objective": "教學目標..."       # 教學目標
}
```

## Auto linting / formatting
```bash
make checkstyle
```
