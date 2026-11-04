import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PlannerStore,
  DemoClient,
  StoreCache,
  weekStart,
  shiftDay,
  mergeWeeks,
  emptyWeek,
  canonicalWeek,
  exportMarkdown,
} from '../js/store.js';

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

const NOW = () => new Date('2026-11-05T02:00:00Z');

function session(id, day, task, updated = '2026-11-05T01:00:00Z') {
  return {
    id,
    day,
    task,
    minutes: 25,
    done: false,
    notes: '',
    created_at: updated,
    updated_at: updated,
    deleted: false,
  };
}

test('一周从周四开始', () => {
  assert.equal(weekStart('2026-11-05'), '2026-11-05');
  assert.equal(weekStart('2026-11-11'), '2026-11-05');
  assert.equal(weekStart('2026-11-04'), '2026-10-29');
  assert.equal(shiftDay('2026-11-05', 6), '2026-11-11');
});

test('合并：按更新时间取新，保留双方记录', () => {
  const a = emptyWeek('2026-11-05');
  const b = emptyWeek('2026-11-05');
  a.plan = { content: '本地计划', updated_at: '2026-11-05T02:00:00Z' };
  b.plan = { content: '远端计划', updated_at: '2026-11-05T01:00:00Z' };
  a.sessions = [session('1', '2026-11-05', '本地任务')];
  b.sessions = [session('2', '2026-11-05', '远端任务')];

  const merged = mergeWeeks(a, b);
  assert.equal(merged.plan.content, '本地计划');
  assert.deepEqual(
    merged.sessions.map((s) => s.task).sort(),
    ['本地任务', '远端任务'].sort(),
  );
});

test('合并：较新的删除标记会生效', () => {
  const a = emptyWeek('2026-11-05');
  const b = emptyWeek('2026-11-05');
  a.sessions = [session('1', '2026-11-05', '任务', '2026-11-05T01:00:00Z')];
  b.sessions = [{ ...session('1', '2026-11-05', '任务', '2026-11-05T03:00:00Z'), deleted: true }];

  const merged = mergeWeeks(a, b);
  assert.equal(merged.sessions.length, 1);
  assert.equal(merged.sessions[0].deleted, true);
});

test('合并结果稳定（同一输入顺序无关）', () => {
  const a = emptyWeek('2026-11-05');
  const b = emptyWeek('2026-11-05');
  a.sessions = [session('1', '2026-11-05', 'A')];
  b.sessions = [session('2', '2026-11-05', 'B')];
  assert.equal(
    JSON.stringify(canonicalWeek(mergeWeeks(a, b))),
    JSON.stringify(canonicalWeek(mergeWeeks(b, a))),
  );
});

test('写入后换一台设备能读到', async () => {
  const client = new DemoClient(memoryStorage());
  const day = '2026-11-05';
  const first = new PlannerStore({ client, cache: new StoreCache(memoryStorage()), now: NOW });
  await first.open(day);
  first.addSession({ day, task: '写第三章', minutes: 50, done: true, notes: '完成一半' });
  await first.pushNow();

  const second = new PlannerStore({ client, cache: new StoreCache(memoryStorage()), now: NOW });
  const state = await second.open(day);
  assert.equal(state.sessions.length, 1);
  assert.equal(state.sessions[0].task, '写第三章');
  assert.equal(state.sessions[0].minutes, 50);
});

test('两台设备各自新增，冲突后自动合并且不丢记录', async () => {
  const client = new DemoClient(memoryStorage());
  const day = '2026-11-05';
  const a = new PlannerStore({ client, cache: new StoreCache(memoryStorage()), now: NOW });
  const b = new PlannerStore({ client, cache: new StoreCache(memoryStorage()), now: NOW });
  await a.open(day);
  await b.open(day);

  a.addSession({ day, task: 'A 的任务', minutes: 25, done: false, notes: '' });
  await a.pushNow();
  b.addSession({ day, task: 'B 的任务', minutes: 25, done: false, notes: '' });
  await b.pushNow();

  const c = new PlannerStore({ client, cache: new StoreCache(memoryStorage()), now: NOW });
  const state = await c.open(day);
  assert.deepEqual(
    state.sessions.map((s) => s.task).sort(),
    ['A 的任务', 'B 的任务'].sort(),
  );
});

test('后打开的设备接管，旧设备变只读；可以再接管回来', async () => {
  const client = new DemoClient(memoryStorage());
  const day = '2026-11-05';
  const a = new PlannerStore({ client, cache: new StoreCache(memoryStorage()), now: NOW });
  const b = new PlannerStore({ client, cache: new StoreCache(memoryStorage()), now: NOW });

  await a.open(day);
  await a.claim();
  await b.open(day);
  await b.claim();

  assert.equal(await a.checkOwnership(), false);
  assert.equal(a.isPassive, true);

  await a.takeOver();
  assert.equal(a.isPassive, false);
  assert.equal(await b.checkOwnership(), false);
  assert.equal(b.isPassive, true);
});

test('被动期间不写远端，接管后能把本地修改合并上传', async () => {
  const client = new DemoClient(memoryStorage());
  const day = '2026-11-05';
  const a = new PlannerStore({ client, cache: new StoreCache(memoryStorage()), now: NOW });
  const b = new PlannerStore({ client, cache: new StoreCache(memoryStorage()), now: NOW });
  await a.open(day);
  await a.claim();
  await b.open(day);
  await b.claim();

  a.saveReview('daily', '被动时写的内容', { day, push: false });
  assert.equal(await a.pushNow(), false);
  assert.equal(a.isDirty, true);

  await a.takeOver();
  const c = new PlannerStore({ client, cache: new StoreCache(memoryStorage()), now: NOW });
  const state = await c.open(day);
  assert.equal(state.daily, '被动时写的内容');
});

test('导出 Markdown 包含计划、记录与总结', () => {
  const week = emptyWeek('2026-11-05');
  week.plan.content = '本周计划内容';
  week.weekly.content = '本周总结内容';
  week.daily['2026-11-05'] = { content: '当天总结', updated_at: '2026-11-05T01:00:00Z' };
  week.sessions = [session('1', '2026-11-05', '写论文')];

  const md = exportMarkdown(week);
  assert.match(md, /本周计划内容/);
  assert.match(md, /写论文/);
  assert.match(md, /当天总结/);
  assert.match(md, /本周总结内容/);
});
