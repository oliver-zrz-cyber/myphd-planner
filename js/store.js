/**
 * MYPHD Planner — 数据、合并与 Dropbox 同步层。
 *
 * 设计要点：
 * 1. 一周一个 JSON，写入带 rev 校验；冲突时拉取远端按条合并再重试。
 * 2. presence.json 作为“单写者租约”：后打开的设备接管，旧设备变只读。
 * 3. 本地缓存 + 脏标记：断网照常记录，联网后自动补传。
 *
 * 本文件不依赖 DOM，可在浏览器与 Node 测试中运行。
 */

const CONTENT_API = 'https://content.dropboxapi.com/2';
const API_TIMEOUT = 20000;
const STALE_MS = 15 * 60 * 1000;
const TOMBSTONE_MS = 120 * 24 * 60 * 60 * 1000;
const PRESENCE_PATH = '/presence.json';

/* ------------------------------------------------------------------ */
/* 时间与日期                                                          */
/* ------------------------------------------------------------------ */

const CN_DATE = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });

export function chinaToday(now = new Date()) {
  return CN_DATE.format(now);
}

export function validDay(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('日期格式无效');
  const d = new Date(day + 'T00:00:00Z');
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== day) throw new Error('日期不存在');
  return day;
}

export function shiftDay(day, n) {
  const d = new Date(validDay(day) + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 一周从周四开始、到下周三结束。返回该周的周四。 */
export function weekStart(day) {
  const d = new Date(validDay(day) + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 3) % 7));
  return d.toISOString().slice(0, 10);
}

export function weekEnd(start) {
  return shiftDay(start, 6);
}

export function uid() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

/* ------------------------------------------------------------------ */
/* 数据结构与合并                                                      */
/* ------------------------------------------------------------------ */

function blankItem() {
  return { content: '', updated_at: '' };
}

function normItem(value) {
  if (typeof value === 'string') return { content: value, updated_at: '' };
  if (!value || typeof value !== 'object') return blankItem();
  return {
    content: typeof value.content === 'string' ? value.content : String(value.content ?? ''),
    updated_at: typeof value.updated_at === 'string' ? value.updated_at : '',
  };
}

function normSession(s) {
  const minutes = Number(s?.minutes);
  return {
    id: String(s?.id || ''),
    day: String(s?.day || ''),
    task: String(s?.task || ''),
    minutes: Number.isFinite(minutes) ? Math.min(240, Math.max(1, Math.round(minutes))) : 25,
    done: !!s?.done,
    notes: String(s?.notes || ''),
    created_at: String(s?.created_at || s?.updated_at || ''),
    updated_at: String(s?.updated_at || s?.created_at || ''),
    deleted: !!s?.deleted,
  };
}

export function emptyWeek(start) {
  const s = validDay(start);
  return {
    schema: 1,
    start: s,
    end: shiftDay(s, 6),
    plan: blankItem(),
    weekly: blankItem(),
    daily: {},
    sessions: [],
  };
}

export function normalizeWeek(doc, start) {
  const raw = doc && typeof doc === 'object' ? doc : {};
  const begin = start || (typeof raw.start === 'string' ? raw.start : '');
  const out = {
    schema: 1,
    start: begin,
    end: begin ? shiftDay(begin, 6) : '',
    plan: normItem(raw.plan),
    weekly: normItem(raw.weekly),
    daily: {},
    sessions: [],
  };
  const daily = raw.daily && typeof raw.daily === 'object' ? raw.daily : {};
  for (const [day, item] of Object.entries(daily)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    out.daily[day] = normItem(item);
  }
  const sessions = Array.isArray(raw.sessions) ? raw.sessions : [];
  out.sessions = sessions
    .filter((s) => s && typeof s === 'object' && s.id)
    .map(normSession);
  return out;
}

function sessionOrder(a, b) {
  return (
    a.day.localeCompare(b.day) ||
    String(a.created_at).localeCompare(String(b.created_at)) ||
    a.id.localeCompare(b.id)
  );
}

/** 稳定序列化：键排序、会话排序，便于比较与生成干净的 diff。 */
export function canonicalWeek(doc) {
  const n = normalizeWeek(doc);
  const daily = {};
  for (const day of Object.keys(n.daily).sort()) daily[day] = n.daily[day];
  const sessions = n.sessions.slice().sort(sessionOrder);
  return {
    schema: 1,
    start: n.start,
    end: n.end,
    plan: n.plan,
    weekly: n.weekly,
    daily,
    sessions,
  };
}

export function sameWeek(a, b) {
  return JSON.stringify(canonicalWeek(a)) === JSON.stringify(canonicalWeek(b));
}

function timeOf(item) {
  const t = Date.parse(item?.updated_at || item?.created_at || '');
  return Number.isFinite(t) ? t : 0;
}

/** 时间新的胜出；时间相同则按序列化结果取较大者，保证多端合并结果一致。 */
function pickNewer(a, b) {
  const ta = timeOf(a);
  const tb = timeOf(b);
  if (ta !== tb) return ta > tb ? a : b;
  return JSON.stringify(a) >= JSON.stringify(b) ? a : b;
}

function pruneWeek(doc, nowDate) {
  const cutoff = nowDate.getTime() - TOMBSTONE_MS;
  return {
    ...doc,
    sessions: (doc.sessions || []).filter((s) => !s.deleted || timeOf(s) > cutoff),
  };
}

/**
 * 合并同一周的本地与远端数据。
 * 计划/周总结/每日总结按 updated_at 取新；番茄钟按 id 取新；删除标记同样是普通记录。
 */
export function mergeWeeks(localDoc, remoteDoc) {
  const a = normalizeWeek(localDoc);
  const b = normalizeWeek(remoteDoc);
  const start = b.start || a.start;
  const out = emptyWeek(start);
  out.plan = pickNewer(a.plan, b.plan);
  out.weekly = pickNewer(a.weekly, b.weekly);
  const days = new Set([...Object.keys(a.daily), ...Object.keys(b.daily)]);
  for (const day of days) {
    out.daily[day] = pickNewer(a.daily[day] || blankItem(), b.daily[day] || blankItem());
  }
  const sessions = new Map();
  for (const s of [...a.sessions, ...b.sessions]) {
    const prev = sessions.get(s.id);
    sessions.set(s.id, prev ? pickNewer(prev, s) : s);
  }
  out.sessions = [...sessions.values()];
  return canonicalWeek(out);
}

/* ------------------------------------------------------------------ */
/* Markdown 导出                                                       */
/* ------------------------------------------------------------------ */

export function exportMarkdown(weekDoc, day) {
  const doc = canonicalWeek(weekDoc);
  const start = doc.start;
  const lines = [
    '# 工作周报',
    '',
    `${start} — ${doc.end}`,
    '',
    '## 本周预计完成',
    '',
    doc.plan.content,
    '',
  ];
  for (let i = 0; i < 7; i += 1) {
    const current = shiftDay(start, i);
    lines.push('## ' + current, '');
    for (const s of doc.sessions) {
      if (s.deleted || s.day !== current) continue;
      lines.push(`- [${s.done ? 'x' : ' '}] ${s.task}（${s.minutes} 分钟）`);
      if (s.notes) lines.push('  备注：' + s.notes.replace(/\n/g, '\n  '));
    }
    lines.push('', '### 每日总结', '', doc.daily[current]?.content || '', '');
  }
  lines.push('## 每周总结', '', doc.weekly.content, '');
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* 错误类型                                                            */
/* ------------------------------------------------------------------ */

export class DropboxError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'DropboxError';
    this.status = info.status || 0;
    this.summary = info.summary || '';
    this.offline = !!info.offline;
  }
}

export class AuthError extends DropboxError {
  constructor(message = 'Dropbox 授权失效', info = {}) {
    super(message, info);
    this.name = 'AuthError';
  }
}

export class ConflictError extends DropboxError {
  constructor(message = 'conflict', info = {}) {
    super(message, info);
    this.name = 'ConflictError';
  }
}

function parseErrorSummary(summary, status, tag) {
  if (status === 401 || tag === 'invalid_access_token' || summary.startsWith('invalid_access_token')) {
    return new AuthError('Dropbox 授权失效，请重新填写访问令牌', { status, summary });
  }
  if (summary.includes('conflict') || tag === 'conflict') {
    return new ConflictError(summary || 'conflict', { status, summary });
  }
  if (summary.startsWith('path/not_found') || (tag === 'path' && summary.includes('not_found'))) {
    return new ConflictError('not_found', { status, summary });
  }
  return new DropboxError(summary || `Dropbox 请求失败（${status}）`, { status, summary });
}

async function readError(response) {
  let summary = '';
  let tag = '';
  try {
    const body = await response.json();
    summary = body?.error_summary || '';
    tag = body?.error?.['.tag'] || '';
  } catch {
    /* 非 JSON 响应 */
  }
  return parseErrorSummary(summary, response.status, tag);
}

/* ------------------------------------------------------------------ */
/* Dropbox 客户端                                                      */
/* ------------------------------------------------------------------ */

export class DropboxClient {
  /**
   * @param {string|Function} token 访问令牌，或返回令牌的异步函数（OAuth 自动续期）。
   */
  constructor(token, { fetchImpl = globalThis.fetch, timeout = API_TIMEOUT } = {}) {
    if (typeof token === 'function') {
      this.getToken = token;
    } else if (typeof token === 'string' && token.trim()) {
      const value = token.trim();
      this.getToken = async () => value;
    } else {
      throw new Error('缺少访问令牌');
    }
    // 绑定到全局：直接把 window.fetch 存成实例方法调用会触发 Illegal invocation。
    this.fetch = fetchImpl.bind(globalThis);
    this.timeout = timeout;
  }

  async authHeader() {
    return { Authorization: 'Bearer ' + (await this.getToken()) };
  }

  async request(url, options) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);
    try {
      return await this.fetch(url, { ...options, signal: controller.signal });
    } catch (error) {
      throw new DropboxError('网络不可用，稍后自动重试', { offline: true });
    } finally {
      clearTimeout(timer);
    }
  }

  async download(path) {
    const response = await this.request(CONTENT_API + '/files/download', {
      method: 'POST',
      headers: {
        ...(await this.authHeader()),
        'Dropbox-API-Arg': JSON.stringify({ path }),
      },
    });
    if (!response.ok) {
      const error = await readError(response);
      if (error instanceof ConflictError && error.summary.includes('not_found')) return null;
      throw error;
    }
    const meta = JSON.parse(response.headers.get('Dropbox-API-Result') || '{}');
    return { text: await response.text(), rev: meta.rev || '', modified: meta.server_modified || '' };
  }

  async upload(path, text, { rev = null, mode = null } = {}) {
    const writeMode =
      mode === 'overwrite'
        ? { '.tag': 'overwrite' }
        : rev
          ? { '.tag': 'update', update: rev }
          : { '.tag': 'add' };
    const response = await this.request(CONTENT_API + '/files/upload', {
      method: 'POST',
      headers: {
        ...(await this.authHeader()),
        'Content-Type': 'application/octet-stream',
        'Dropbox-API-Arg': JSON.stringify({
          path,
          mode: writeMode,
          autorename: false,
          mute: true,
        }),
      },
      body: text,
    });
    if (!response.ok) throw await readError(response);
    const meta = await response.json();
    return { rev: meta.rev || '' };
  }

  /** 只验证令牌是否有效：文件不存在也算通过。 */
  async ping() {
    const response = await this.request(CONTENT_API + '/files/download', {
      method: 'POST',
      headers: {
        ...(await this.authHeader()),
        'Dropbox-API-Arg': JSON.stringify({ path: PRESENCE_PATH }),
      },
    });
    if (response.status === 401) throw new AuthError();
    return true;
  }
}

/* ------------------------------------------------------------------ */
/* 本地演示客户端（无需令牌）                                          */
/* ------------------------------------------------------------------ */

export class DemoClient {
  constructor(storage = globalThis.localStorage) {
    this.storage = storage;
    this.key = 'myphd.demo.files';
    if (!this.read().__seeded) this.seed();
  }

  read() {
    try {
      return JSON.parse(this.storage?.getItem(this.key) || '{}') || {};
    } catch {
      return {};
    }
  }

  write(files) {
    try {
      this.storage?.setItem(this.key, JSON.stringify(files));
    } catch {
      /* 存储不可用时忽略 */
    }
  }

  async download(path) {
    const file = this.read()[path];
    return file ? { text: file.text, rev: file.rev } : null;
  }

  async upload(path, text, { rev = null, mode = null } = {}) {
    const files = this.read();
    const current = files[path];
    if (mode !== 'overwrite') {
      if (current && !rev) throw new ConflictError('conflict');
      if (current && rev && current.rev !== rev) throw new ConflictError('conflict');
      if (!current && rev) throw new ConflictError('not_found');
    }
    const next = 'rev-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    files[path] = { rev: next, text };
    this.write(files);
    return { rev: next };
  }

  seed() {
    const start = weekStart(chinaToday());
    const doc = emptyWeek(start);
    const at = new Date().toISOString();
    const today = chinaToday();
    const days = [0, 1, 2].map((i) => shiftDay(start, i));
    doc.plan = {
      content: '完成实验数据分析；修改论文第三章；准备组会汇报。',
      updated_at: at,
    };
    doc.sessions = [
      { id: uid(), day: days[0], task: '整理实验数据', minutes: 50, done: true, notes: '已完成清洗', created_at: at, updated_at: at, deleted: false },
      { id: uid(), day: days[0], task: '读论文', minutes: 25, done: true, notes: '', created_at: at, updated_at: at, deleted: false },
      { id: uid(), day: days[1], task: '改第三章', minutes: 50, done: true, notes: '', created_at: at, updated_at: at, deleted: false },
      { id: uid(), day: days[1], task: '准备组会', minutes: 25, done: false, notes: '', created_at: at, updated_at: at, deleted: false },
      { id: uid(), day: today, task: '写第三章第二节', minutes: 50, done: true, notes: '完成初稿', created_at: at, updated_at: at, deleted: false },
      { id: uid(), day: today, task: '整理参考文献', minutes: 25, done: false, notes: '', created_at: at, updated_at: at, deleted: false },
    ];
    doc.daily[days[0]] = { content: '数据清洗完成，明天开始写第三章。', updated_at: at };
    doc.daily[today] = { content: '第二节写完，明天补图。', updated_at: at };
    doc.weekly = { content: '本周重点是把第三章的框架搭起来。', updated_at: at };
    const files = {
      [this.weekPath(start)]: { rev: 'rev-demo-1', text: JSON.stringify(canonicalWeek(doc)) },
      __seeded: true,
    };
    this.write(files);
  }

  weekPath(start) {
    return `/week-${start}.json`;
  }
}

/* ------------------------------------------------------------------ */
/* 本地缓存                                                            */
/* ------------------------------------------------------------------ */

export class StoreCache {
  constructor(storage = globalThis.localStorage) {
    this.storage = storage;
  }

  get(key) {
    try {
      return this.storage?.getItem('myphd.' + key) ?? null;
    } catch {
      return null;
    }
  }

  set(key, value) {
    try {
      this.storage?.setItem('myphd.' + key, value);
    } catch {
      /* 空间不足时忽略 */
    }
  }
}

/* ------------------------------------------------------------------ */
/* 核心 Store                                                          */
/* ------------------------------------------------------------------ */

export class PlannerStore {
  constructor({ client, cache = new StoreCache(), onEvent = () => {}, now = () => new Date() }) {
    this.client = client;
    this.cache = cache;
    this.onEvent = onEvent;
    this.now = now;
    this.sessionId = uid();
    this.device = deviceLabel();
    this.start = '';
    this.week = null;
    this.rev = null;
    this.dirty = false;
    this.passive = false;
    this.owner = null;
    this.online = true;
    this._pushTimer = null;
    this._retryDelay = 2000;
    this._chain = Promise.resolve();
    this._lastBeat = 0;
    this._channel =
      typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined'
        ? new BroadcastChannel('myphd-planner-presence')
        : null;
    if (this._channel) {
      this._channel.onmessage = (event) => {
        const msg = event.data || {};
        if (msg.type === 'claim' && msg.session_id && msg.session_id !== this.sessionId && this.start) {
          this.goPassive({ session_id: msg.session_id, device: msg.device || '其他设备', at: msg.at || '' });
        }
      };
    }
  }

  emit(type, detail) {
    try {
      this.onEvent({ type, detail });
    } catch {
      /* 监听器异常不影响数据层 */
    }
  }

  weekPath(start) {
    return `/week-${start}.json`;
  }

  get isPassive() {
    return this.passive;
  }

  get isDirty() {
    return this.dirty;
  }

  _serialize() {
    return canonicalWeek(pruneWeek(this.week, this.now()));
  }

  weekDoc() {
    return this.week ? this._serialize() : null;
  }

  saveCache() {
    if (!this.start || !this.week) return;
    this.cache.set('week:' + this.start, JSON.stringify(this._serialize()));
  }

  /* ---------------------------- 打开/读取 ---------------------------- */

  async open(day) {
    const start = weekStart(day);
    if (this.start === start && this.week) return this.state(day);
    if (this.start && this.week && this.dirty) await this.pushNow();

    const cachedRaw = this.cache.get('week:' + start);
    let remote = null;
    try {
      remote = await this.client.download(this.weekPath(start));
      this.online = true;
    } catch (error) {
      if (error instanceof AuthError) throw error;
      this.online = false;
      this.emit('status');
      if (!cachedRaw) throw error;
    }

    const remoteDoc = remote?.text ? safeParse(remote.text) : null;
    const base = remoteDoc ? normalizeWeek(remoteDoc, start) : emptyWeek(start);
    const cachedDoc = cachedRaw ? safeParse(cachedRaw) : null;
    const merged = cachedDoc ? mergeWeeks(cachedDoc, base) : base;

    this.start = start;
    this.week = merged;
    this.rev = remote?.rev || null;
    // 远端已有数据时，只有本地缓存带来了更新的内容才需要上传；远端没有文件时，有缓存就补建。
    this.dirty = remoteDoc ? !sameWeek(merged, base) : Boolean(cachedDoc);
    this.passive = false;
    this.owner = null;
    this.saveCache();
    this.emit('status');
    if (this.dirty) this.schedulePush(0);
    return this.state(day);
  }

  state(day) {
    const d = validDay(day);
    const start = this.start || weekStart(d);
    const end = shiftDay(start, 6);
    const sessions = this.week
      ? this.week.sessions.filter((s) => !s.deleted && s.day >= start && s.day <= end)
      : [];
    return {
      day: d,
      start,
      end,
      sessions,
      daily: this.week?.daily[d]?.content || '',
      weekly: this.week?.weekly?.content || '',
      plan: this.week?.plan?.content || '',
    };
  }

  exportMarkdown() {
    return this.week ? exportMarkdown(this.week, this.start) : '';
  }

  /* ------------------------------ 写入 ------------------------------ */

  markDirty(push = true) {
    if (!this.week) return;
    this.week = canonicalWeek(this.week);
    this.dirty = true;
    this.saveCache();
    this.emit('status');
    if (push && !this.passive) this.schedulePush(700);
  }

  saveReview(kind, content, { day, push = true } = {}) {
    if (!this.week) return;
    const at = this.now().toISOString();
    const text = String(content ?? '');
    if (kind === 'plan' || kind === 'weekly') {
      if (this.week[kind].content === text) return;
      this.week[kind] = { content: text, updated_at: at };
    } else if (kind === 'daily') {
      const d = validDay(day || chinaToday(this.now()));
      const current = this.week.daily[d] || blankItem();
      if (current.content === text) return;
      this.week.daily[d] = { content: text, updated_at: at };
    } else {
      throw new Error('未知的总结类型');
    }
    this.markDirty(push);
  }

  addSession(data, { push = true } = {}) {
    if (!this.week) return null;
    const at = this.now().toISOString();
    const session = normSession({
      ...data,
      id: data.id || uid(),
      created_at: at,
      updated_at: at,
      deleted: false,
    });
    this.week.sessions.push(session);
    this.markDirty(push);
    return this.week.sessions[this.week.sessions.length - 1];
  }

  updateSession(id, patch, { push = true } = {}) {
    if (!this.week) return;
    const session = this.week.sessions.find((s) => s.id === id);
    if (!session) throw new Error('记录不存在');
    Object.assign(session, patch, { updated_at: this.now().toISOString() });
    this.markDirty(push);
  }

  deleteSession(id, { push = true } = {}) {
    this.updateSession(id, { deleted: true }, { push });
  }

  /* ------------------------------ 同步 ------------------------------ */

  schedulePush(delay = 700) {
    clearTimeout(this._pushTimer);
    this._pushTimer = setTimeout(() => {
      this._pushTimer = null;
      this.pushNow();
    }, delay);
  }

  scheduleRetry() {
    if (this._pushTimer) return;
    const delay = this._retryDelay;
    this._retryDelay = Math.min(this._retryDelay * 2, 60000);
    this._pushTimer = setTimeout(() => {
      this._pushTimer = null;
      this.pushNow();
    }, delay);
  }

  pushNow() {
    const run = this._chain.catch(() => {}).then(() => this._pushLoop(0));
    this._chain = run.catch(() => {});
    return run;
  }

  /** 主动拉取远端并合并；返回数据是否有变化。 */
  async sync() {
    if (!this.start || this.passive) return false;
    if (this.dirty) await this.pushNow();
    let remote;
    try {
      remote = await this.client.download(this.weekPath(this.start));
      this.online = true;
    } catch (error) {
      if (error instanceof AuthError) throw error;
      this.online = false;
      this.emit('status');
      return false;
    }
    if (!remote) return false;
    const remoteDoc = safeParse(remote.text);
    if (!remoteDoc) return false;

    const before = this._serialize();
    const merged = mergeWeeks(this.week, remoteDoc);
    this.rev = remote.rev || this.rev;
    const changed = !sameWeek(merged, before);
    if (changed) this.week = merged;
    const behind = !sameWeek(merged, remoteDoc);
    this.dirty = behind;
    this.saveCache();
    this.emit('status');
    if (behind) this.schedulePush(0);
    return changed;
  }

  async _pushLoop(attempt) {
    if (!this.week || !this.dirty || this.passive) return true;
    const owner = await this.checkOwnership();
    if (!owner) return false;

    try {
      const meta = await this.client.upload(this.weekPath(this.start), JSON.stringify(this._serialize()), {
        rev: this.rev,
        mode: this.rev ? null : 'add',
      });
      this.rev = meta.rev || this.rev;
      this.dirty = false;
      this.online = true;
      this._retryDelay = 2000;
      this.saveCache();
      this.emit('status');
      return true;
    } catch (error) {
      if (error instanceof AuthError) {
        this.emit('auth', error);
        return false;
      }
      if (error instanceof ConflictError && attempt < 3) {
        await this._mergeRemote();
        return this._pushLoop(attempt + 1);
      }
      if (error instanceof ConflictError) {
        this.emit('error', error);
        return false;
      }
      this.online = false;
      this.emit('status');
      this.scheduleRetry();
      return false;
    }
  }

  async _mergeRemote() {
    const remote = await this.client.download(this.weekPath(this.start));
    if (!remote) {
      this.rev = null;
      this.dirty = true;
      this.saveCache();
      return;
    }
    const remoteDoc = safeParse(remote.text);
    if (remoteDoc) this.week = mergeWeeks(this.week, remoteDoc);
    this.rev = remote.rev || null;
    this.dirty = true;
    this.saveCache();
    this.emit('status');
  }

  /* --------------------------- 单写者租约 --------------------------- */

  async claim() {
    if (!this.start) return false;
    const at = this.now().toISOString();
    const info = { session_id: this.sessionId, device: this.device, at };
    try {
      await this.client.upload(PRESENCE_PATH, JSON.stringify(info), { mode: 'overwrite' });
      this.passive = false;
      this.owner = info;
      this._lastBeat = this.now().getTime();
      this._channel?.postMessage({ type: 'claim', ...info });
      this.emit('active');
      this.emit('status');
      return true;
    } catch (error) {
      if (error instanceof AuthError) this.emit('auth', error);
      return false;
    }
  }

  async checkOwnership() {
    if (!this.start) return true;
    let presence;
    try {
      presence = await this.client.download(PRESENCE_PATH);
    } catch (error) {
      if (error instanceof AuthError) {
        this.emit('auth', error);
        return false;
      }
      return true; // 网络不可用时先允许本地编辑，冲突由 rev + 合并兜底
    }
    if (!presence) return true;
    const info = safeParse(presence.text);
    if (!info?.session_id || info.session_id === this.sessionId) return true;
    const age = this.now().getTime() - Date.parse(info.at || '');
    if (Number.isFinite(age) && age > STALE_MS) {
      return this.claim();
    }
    this.goPassive(info);
    return false;
  }

  goPassive(info) {
    if (this.passive) return;
    this.passive = true;
    this.owner = info || null;
    clearTimeout(this._pushTimer);
    this._pushTimer = null;
    this.emit('passive', info);
    this.emit('status');
  }

  async takeOver() {
    const ok = await this.claim();
    if (ok) {
      this.passive = false;
      this.emit('active');
      await this.pushNow();
    }
    return ok;
  }

  async heartbeat() {
    if (this.passive || !this.start) return;
    const at = this.now().toISOString();
    try {
      await this.client.upload(
        PRESENCE_PATH,
        JSON.stringify({ session_id: this.sessionId, device: this.device, at }),
        { mode: 'overwrite' },
      );
      this._lastBeat = this.now().getTime();
    } catch {
      /* 心跳失败不影响使用 */
    }
  }

  async poll() {
    if (!this.start || this.passive) return;
    const owner = await this.checkOwnership();
    if (owner && this.now().getTime() - this._lastBeat > 4 * 60 * 1000) {
      await this.heartbeat();
    }
  }

  async flush() {
    return this.pushNow();
  }
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function deviceLabel() {
  if (typeof navigator === 'undefined') return '未知设备';
  const ua = navigator.userAgent || '';
  const os = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Macintosh/.test(ua)
          ? 'Mac'
          : /Windows/.test(ua)
            ? 'Windows'
            : /Linux/.test(ua)
              ? 'Linux'
              : '设备';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Chrome\//.test(ua)
      ? 'Chrome'
      : /Safari\//.test(ua)
        ? 'Safari'
        : /Firefox\//.test(ua)
          ? 'Firefox'
          : '浏览器';
  return `${os} · ${browser}`;
}
