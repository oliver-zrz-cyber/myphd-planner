#!/usr/bin/env python3
"""把旧的 SQLite 记录导入 Dropbox 版（一周一个 JSON）。

用法：
    python3 tools/migrate_sqlite.py --token <Dropbox 令牌>     # 直接写入 Dropbox
    python3 tools/migrate_sqlite.py --out ~/Dropbox/Apps/MYPHD-Planner
    python3 tools/migrate_sqlite.py --dry-run                  # 只统计，不写

原数据库与 Markdown 不会被修改。
"""
import argparse
import datetime as dt
import json
import sqlite3
import sys
import urllib.error
import urllib.request
from pathlib import Path

DEFAULT_DB = Path.home() / 'Dropbox' / 'MYPHD' / 'record&plan' / 'pomodoro' / 'data' / 'journal.sqlite3'
DEFAULT_OUT = Path.home() / 'Dropbox' / 'Apps' / 'MYPHD-Planner'
UPLOAD_URL = 'https://content.dropboxapi.com/2/files/upload'


def week_start(day):
    value = dt.date.fromisoformat(day)
    return (value - dt.timedelta(days=(value.weekday() - 3) % 7)).isoformat()


def empty_week(start):
    end = (dt.date.fromisoformat(start) + dt.timedelta(days=6)).isoformat()
    return {
        'schema': 1,
        'start': start,
        'end': end,
        'plan': {'content': '', 'updated_at': ''},
        'weekly': {'content': '', 'updated_at': ''},
        'daily': {},
        'sessions': [],
    }


def build(db_path):
    if not db_path.exists():
        sys.exit(f'找不到数据库：{db_path}')
    db = sqlite3.connect(str(db_path))
    db.row_factory = sqlite3.Row
    weeks = {}

    def week_for(day):
        start = week_start(day)
        if start not in weeks:
            weeks[start] = empty_week(start)
        return weeks[start]

    sessions = db.execute('SELECT * FROM sessions ORDER BY day, id').fetchall()
    for row in sessions:
        week = week_for(row['day'])
        week['sessions'].append({
            'id': f"mig-{row['id']}",
            'day': row['day'],
            'task': row['task'],
            'minutes': max(1, min(240, int(row['minutes'] or 25))),
            'done': bool(row['done']),
            'notes': row['notes'] or '',
            'created_at': row['created_at'] or '',
            'updated_at': row['created_at'] or '',
            'deleted': False,
        })

    daily = weekly = 0
    for row in db.execute('SELECT * FROM reviews'):
        week = week_for(row['day'])
        item = {'content': row['content'] or '', 'updated_at': row['updated_at'] or ''}
        if row['kind'] == 'weekly':
            week['weekly'] = item
            weekly += 1
        else:
            week['daily'][row['day']] = item
            daily += 1

    plans = 0
    for row in db.execute('SELECT * FROM weekly_plans'):
        week = week_for(row['day'])
        week['plan'] = {'content': row['content'] or '', 'updated_at': row['updated_at'] or ''}
        plans += 1

    for week in weeks.values():
        week['sessions'].sort(key=lambda s: (s['day'], s['created_at'], s['id']))
        week['daily'] = dict(sorted(week['daily'].items()))

    db.close()
    return weeks, {'sessions': len(sessions), 'daily': daily, 'weekly': weekly, 'plans': plans}


def upload(token, path, text):
    body = text.encode('utf-8')
    request = urllib.request.Request(
        UPLOAD_URL,
        data=body,
        method='POST',
        headers={
            'Authorization': f'Bearer {token}',
            'Content-Type': 'application/octet-stream',
            'Dropbox-API-Arg': json.dumps({
                'path': path,
                'mode': {'.tag': 'overwrite'},
                'autorename': False,
                'mute': True,
            }),
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.loads(response.read().decode('utf-8'))
    except urllib.error.HTTPError as error:
        detail = error.read().decode('utf-8', 'replace')
        raise SystemExit(f'上传 {path} 失败：HTTP {error.code} {detail}') from error


def main():
    parser = argparse.ArgumentParser(description='把旧 SQLite 记录迁移成 Dropbox 版 JSON')
    parser.add_argument('--db', type=Path, default=DEFAULT_DB)
    parser.add_argument('--out', type=Path, default=DEFAULT_OUT)
    parser.add_argument('--token', default='', help='Dropbox 访问令牌；提供后直接上传，忽略 --out')
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--force', action='store_true', help='覆盖已存在的本地文件')
    args = parser.parse_args()

    weeks, counts = build(args.db)
    print(f"读取：{counts['sessions']} 条番茄钟、{counts['daily']} 篇每日总结、"
          f"{counts['weekly']} 篇周总结、{counts['plans']} 份周计划，共 {len(weeks)} 周。")
    if args.dry_run:
        for start in sorted(weeks):
            print(f'  {start}: {len(weeks[start]["sessions"])} 条记录')
        return

    for start in sorted(weeks):
        data = json.dumps(weeks[start], ensure_ascii=False, indent=2)
        name = f'week-{start}.json'
        if args.token:
            upload(args.token, '/' + name, data)
            print(f'已上传 {name}')
        else:
            args.out.mkdir(parents=True, exist_ok=True)
            target = args.out / name
            if target.exists() and not args.force:
                sys.exit(f'已存在 {target}；确认覆盖请加 --force')
            target.write_text(data, encoding='utf-8')
            print(f'已写入 {target}')

    if not args.token:
        print('提示：确认该目录就是 Dropbox App 的目录（/Apps/<应用名>），等待同步完成即可。')


if __name__ == '__main__':
    main()
