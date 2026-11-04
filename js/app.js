import {
  PlannerStore,
  DropboxClient,
  DemoClient,
  AuthError,
  chinaToday,
  shiftDay,
} from './store.js';
import { DropboxAuth, currentRedirectUri, getAppKey, setAppKey } from './auth.js';

const $ = (id) => document.getElementById(id);
const TOKEN_KEY = 'myphd.dropbox.token';

let store = null;
let state = null;
let loadedDay = '';
let editing = null;
let generation = 0;
let readOnly = false;

const dirty = { daily: false, weekly: false, plan: false };
const saveTimers = {};

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function message(text, error = false) {
  const el = $('message');
  el.textContent = text || '';
  el.classList.toggle('error', !!error);
  if (text) {
    clearTimeout(message.timer);
    message.timer = setTimeout(() => {
      el.textContent = '';
    }, 6000);
  }
}

function guard(fn) {
  return async (...args) => {
    try {
      await fn(...args);
    } catch (error) {
      message(error?.message || '操作失败', true);
    }
  };
}

function download(filename, text, type) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function formatTime(iso) {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return '刚才';
  return d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

async function boot() {
  const params = new URLSearchParams(location.search);
  if (params.has('demo')) {
    start(new DemoClient(), true);
    return;
  }

  const appKey = getAppKey();
  if (appKey) {
    const auth = new DropboxAuth({ clientId: appKey });
    if (params.has('code') || params.has('error')) {
      try {
        await auth.complete();
      } catch (error) {
        openSettings({ firstRun: true, error: error.message });
        return;
      }
    }
    if (auth.hasSession()) {
      start(new DropboxClient(() => auth.getToken()), false);
      return;
    }
  }

  const token = localStorage.getItem(TOKEN_KEY);
  if (token) {
    start(new DropboxClient(token), false);
    return;
  }
  openSettings({ firstRun: true });
}

function hasOAuthSession() {
  const appKey = getAppKey();
  return Boolean(appKey && new DropboxAuth({ clientId: appKey }).hasSession());
}

function initialDay() {
  let saved = null;
  try {
    saved = localStorage.getItem('myphd.lastDay');
  } catch {
    saved = null;
  }
  if (saved && /^\d{4}-\d{2}-\d{2}$/.test(saved)) {
    const parsed = new Date(saved + 'T00:00:00Z');
    if (!Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === saved) return saved;
  }
  return chinaToday();
}

async function start(client, demo) {
  store = new PlannerStore({ client, onEvent: handleEvent });
  $('demoBadge').hidden = !demo;
  try {
    await load(initialDay());
  } catch (error) {
    if (error instanceof AuthError) {
      openSettings({ firstRun: true, error: '访问令牌失效，请重新填写。' });
      return;
    }
    message(error?.message || '读取失败，请检查网络。', true);
  }
  if (document.visibilityState === 'visible') store.claim();

  setInterval(() => {
    if (document.visibilityState === 'visible') store.poll().catch(() => {});
  }, 90000);

  document.addEventListener('visibilitychange', () => {
    if (!store) return;
    if (document.visibilityState === 'hidden') {
      flushEditors().catch(() => {});
      store.pushNow();
    } else {
      store.poll().catch(() => {});
    }
  });

  window.addEventListener('online', () => {
    store.online = true;
    renderSync();
    store.pushNow();
  });
  window.addEventListener('offline', () => {
    store.online = false;
    renderSync();
  });
}

function handleEvent(event) {
  if (!store) return;
  switch (event.type) {
    case 'status':
      renderSync();
      break;
    case 'passive':
      onPassive(event.detail);
      break;
    case 'active':
      onActive();
      break;
    case 'auth':
      openSettings({ firstRun: true, error: 'Dropbox 授权失效，请重新填写访问令牌。' });
      break;
    case 'error':
      message('同步失败：' + (event.detail?.message || '未知错误'), true);
      break;
    default:
      break;
  }
}

function renderSync() {
  if (!store) return;
  let text = '已同步';
  let kind = 'ok';
  if (store.isPassive) {
    text = '已暂停';
    kind = 'warn';
  } else if (!store.online) {
    text = '离线';
    kind = 'warn';
  } else if (store.isDirty) {
    text = '待同步';
    kind = 'wait';
  }
  $('syncText').textContent = text;
  $('sync').dataset.state = kind;
}

/* ------------------------------------------------------------------ */
/* 单写者：被动/接管                                                   */
/* ------------------------------------------------------------------ */

function captureEditors() {
  for (const kind of ['daily', 'weekly', 'plan']) {
    clearTimeout(saveTimers[kind]);
    if (!dirty[kind]) continue;
    try {
      store.saveReview(kind, $(kind).value, { day: loadedDay, push: false });
    } catch {
      /* 忽略，等待接管后再保存 */
    }
    dirty[kind] = false;
  }
}

function onPassive(owner) {
  captureEditors();
  setReadOnly(true);
  $('bannerText').textContent = `${owner?.device || '另一台设备'} 在 ${formatTime(owner?.at)} 打开了这个页面，这里已暂停保存。`;
  renderSync();
}

function onActive() {
  setReadOnly(false);
  if (store) {
    state = store.state(loadedDay);
    render();
  }
  renderSync();
}

function setReadOnly(on) {
  readOnly = on;
  document.body.classList.toggle('readonly', on);
  $('banner').hidden = !on;
  applyDisabled();
}

function applyDisabled() {
  document.querySelectorAll('main input, main textarea, main button').forEach((el) => {
    el.disabled = readOnly;
  });
  if (readOnly) {
    // 计时器和表单按钮统一禁用；接管后由 render/paintTimer 恢复。
    ['start', 'pause', 'reset', 'finish', 'submitEntry', 'cancelEdit', 'saveDaily', 'savePlan', 'saveWeekly'].forEach((id) => {
      const el = $(id);
      if (el) el.disabled = true;
    });
  }
}

/* ------------------------------------------------------------------ */
/* 加载与保存                                                          */
/* ------------------------------------------------------------------ */

let queue = Promise.resolve();
function queued(fn) {
  const next = queue.then(fn);
  queue = next.catch(() => {});
  return next;
}

async function load(day) {
  const token = ++generation;
  const next = await store.open(day);
  if (token !== generation) return;
  state = next;
  loadedDay = day;
  localStorage.setItem('myphd.lastDay', day);
  $('date').value = day;
  for (const kind of ['daily', 'weekly', 'plan']) {
    $(kind).value = state[kind];
    dirty[kind] = false;
  }
  render();
}

async function saveReview(kind) {
  if (!dirty[kind]) return;
  const content = $(kind).value;
  dirty[kind] = false;
  try {
    store.saveReview(kind, content, { day: loadedDay });
  } catch (error) {
    dirty[kind] = true;
    throw error;
  }
}

async function flushEditors() {
  for (const kind of ['daily', 'weekly', 'plan']) {
    clearTimeout(saveTimers[kind]);
    await saveReview(kind);
  }
}

async function navigate(day) {
  await queued(async () => {
    await flushEditors();
    await load(day);
    cancelEdit();
  });
}

/* ------------------------------------------------------------------ */
/* 渲染                                                                */
/* ------------------------------------------------------------------ */

function render() {
  if (!state) return;
  const rows = state.sessions.filter((r) => r.day === loadedDay);
  const complete = rows.filter((r) => r.done);
  $('count').textContent = complete.length + ' / 8';
  $('minutes').textContent = complete.reduce((n, r) => n + r.minutes, 0);
  $('weekLabel').textContent = state.start + ' — ' + state.end;

  const entries = $('entries');
  entries.replaceChildren();
  for (const row of rows) {
    const el = document.createElement('div');
    el.className = 'entry' + (row.done ? ' done' : '');
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = !!row.done;
    check.setAttribute('aria-label', '完成 ' + row.task);
    check.onchange = guard(async () => {
      try {
        store.updateSession(row.id, { done: check.checked });
        refresh();
      } catch (error) {
        check.checked = !!row.done;
        throw error;
      }
    });

    const text = document.createElement('div');
    text.className = 'text';
    const title = document.createElement('div');
    title.className = 'task';
    title.textContent = row.task;
    const meta = document.createElement('div');
    meta.className = 'notes';
    meta.textContent = row.minutes + ' 分钟' + (row.notes ? ' · ' + row.notes : '');
    text.append(title, meta);

    const edit = document.createElement('button');
    edit.textContent = '编辑';
    edit.onclick = () => {
      editing = row.id;
      $('task').value = row.task;
      $('duration').value = row.minutes;
      $('done').checked = !!row.done;
      $('notes').value = row.notes;
      $('submitEntry').textContent = '保存修改';
      $('cancelEdit').hidden = false;
      $('task').focus();
    };

    const del = document.createElement('button');
    del.textContent = '删除';
    del.onclick = guard(async () => {
      if (!confirm('删除这条记录？')) return;
      store.deleteSession(row.id);
      if (editing === row.id) cancelEdit();
      refresh();
    });

    el.append(check, text, edit, del);
    entries.append(el);
  }
  if (!rows.length) {
    const empty = document.createElement('p');
    empty.className = 'sub';
    empty.textContent = '这一天还没有记录。如果是在找旧数据，点上面的「← 上一周」；或者直接把日期改成 2026-10-08。';
    entries.append(empty);
  }

  const days = $('days');
  days.replaceChildren();
  for (let i = 0; i < 7; i += 1) {
    const day = shiftDay(state.start, i);
    const count = state.sessions.filter((r) => r.day === day && r.done).length;
    const b = document.createElement('button');
    b.className = 'day' + (day === loadedDay ? ' selected' : '');
    b.textContent = ['四', '五', '六', '日', '一', '二', '三'][i];
    const num = document.createElement('b');
    num.textContent = count;
    const date = document.createElement('span');
    date.textContent = day.slice(5);
    b.append(num, date);
    b.onclick = guard(() => navigate(day));
    days.append(b);
  }
  const all = state.sessions.filter((r) => r.done);
  $('weekStats').textContent =
    '本周完成 ' + all.length + ' 个番茄钟，共 ' + all.reduce((n, r) => n + r.minutes, 0) + ' 分钟。';
  applyDisabled();
  renderSync();
}

async function refresh() {
  const day = loadedDay;
  state = store.state(day);
  render();
}

/* ------------------------------------------------------------------ */
/* 表单与导航                                                          */
/* ------------------------------------------------------------------ */

function cancelEdit() {
  editing = null;
  $('entryForm').reset();
  $('submitEntry').textContent = '添加记录';
  $('cancelEdit').hidden = true;
}

$('entryForm').onsubmit = (event) => {
  event.preventDefault();
  guard(async () => {
    if (readOnly) return;
    const task = $('task').value.trim();
    const minutes = Number($('duration').value);
    if (!task) throw new Error('请填写工作内容');
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 240) throw new Error('时长须为 1–240 分钟');
    const done = $('done').checked;
    const notes = $('notes').value;
    if (editing) {
      store.updateSession(editing, { task, minutes, done, notes, day: loadedDay });
    } else {
      store.addSession({ day: loadedDay, task, minutes, done, notes });
    }
    cancelEdit();
    await refresh();
    message('记录已保存');
  })();
};

$('cancelEdit').onclick = cancelEdit;

for (const kind of ['daily', 'weekly', 'plan']) {
  $(kind).oninput = () => {
    dirty[kind] = true;
    clearTimeout(saveTimers[kind]);
    saveTimers[kind] = setTimeout(guard(() => queued(() => saveReview(kind))), 900);
  };
  const buttonId = 'save' + kind[0].toUpperCase() + kind.slice(1);
  $(buttonId).onclick = guard(() => queued(() => saveReview(kind)));
}

$('date').onchange = guard(async () => {
  const day = $('date').value;
  if (!day) {
    $('date').value = loadedDay;
    return;
  }
  try {
    await navigate(day);
  } catch (error) {
    $('date').value = loadedDay;
    throw error;
  }
});

$('prev').onclick = guard(() => navigate(shiftDay(loadedDay, -1)));
$('next').onclick = guard(() => navigate(shiftDay(loadedDay, 1)));
$('prevWeek').onclick = guard(() => navigate(shiftDay(loadedDay, -7)));
$('nextWeek').onclick = guard(() => navigate(shiftDay(loadedDay, 7)));
$('today').onclick = guard(() => navigate(chinaToday()));
$('jump').onclick = guard(async () => {
  const day = $('date').value;
  if (day) await navigate(day);
});
$('date').onkeydown = (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    $('jump').click();
  }
};

$('export').onclick = (event) => {
  event.preventDefault();
  guard(async () => {
    await queued(flushEditors);
    const text = store.exportMarkdown();
    download(`week-${state.start}.md`, text, 'text/markdown;charset=utf-8');
  })();
};

$('backup').onclick = guard(async () => {
  await queued(flushEditors);
  const text = JSON.stringify(store.weekDoc(), null, 2);
  download(`week-${state.start}.json`, text, 'application/json');
});

$('syncNow').onclick = guard(async () => {
  await queued(flushEditors);
  const changed = await store.sync();
  if (changed) {
    state = store.state(loadedDay);
    render();
  }
  message(changed ? '已拉取最新数据' : '已是最新');
});

$('takeover').onclick = guard(async () => {
  const ok = await store.takeOver();
  if (!ok) throw new Error('接管失败，请检查网络后重试');
  state = store.state(loadedDay);
  render();
  message('已在这台设备继续，其他页面将暂停保存');
});

/* ------------------------------------------------------------------ */
/* 计时器                                                              */
/* ------------------------------------------------------------------ */

let running = false;
let deadline = 0;
let remaining = 25 * 60;
let timerRecord = null;

function persistTimer() {
  if (timerRecord) localStorage.setItem('workTimer', JSON.stringify({ running, deadline, remaining, timerRecord }));
  else localStorage.removeItem('workTimer');
}

function paintTimer() {
  const seconds = running ? Math.max(0, Math.ceil((deadline - Date.now()) / 1000)) : remaining;
  $('timer').textContent =
    String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
  $('start').disabled = readOnly || running || (!!timerRecord && seconds === 0);
  $('start').textContent = timerRecord ? '继续' : '开始';
  $('pause').disabled = readOnly || !running;
  $('timerTask').disabled = readOnly || !!timerRecord;
  $('timerDuration').disabled = readOnly || !!timerRecord;
  $('finish').hidden = !timerRecord || seconds > 0;
  if (timerRecord) {
    $('timerHint').textContent = '任务：' + timerRecord.task + ' · 记录日期：' + timerRecord.day;
  } else if (!readOnly) {
    $('timerHint').textContent = '计时结束后，确认完成即可记入当天。';
  }
  if (running && seconds === 0) {
    running = false;
    remaining = 0;
    persistTimer();
    $('start').disabled = true;
    $('pause').disabled = true;
    $('finish').hidden = false;
    message('番茄钟结束！确认完成后保存记录。');
  }
}

$('start').onclick = () => {
  if (readOnly) return;
  if (!timerRecord) {
    const task = $('timerTask').value.trim();
    const minutes = Number($('timerDuration').value);
    if (!task) return message('请先填写本次专注任务', true);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 240) return message('时长须为 1–240 分钟', true);
    timerRecord = { day: chinaToday(), task, minutes, done: true };
    remaining = minutes * 60;
  }
  deadline = Date.now() + remaining * 1000;
  running = true;
  persistTimer();
  paintTimer();
};

$('pause').onclick = () => {
  if (readOnly) return;
  remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  running = false;
  persistTimer();
  paintTimer();
};

$('reset').onclick = () => {
  if (readOnly) return;
  if (timerRecord && !confirm('放弃本次计时？已有工作记录不受影响。')) return;
  running = false;
  timerRecord = null;
  remaining = Number($('timerDuration').value || 25) * 60;
  persistTimer();
  paintTimer();
};

$('timerDuration').oninput = () => {
  if (!timerRecord) {
    remaining = Math.max(1, Number($('timerDuration').value) || 25) * 60;
    paintTimer();
  }
};

$('finish').onclick = guard(async () => {
  if (!timerRecord || readOnly) return;
  $('finish').disabled = true;
  try {
    store.addSession({ ...timerRecord });
    running = false;
    timerRecord = null;
    remaining = Number($('timerDuration').value) * 60;
    persistTimer();
    paintTimer();
    await refresh();
    message('本次番茄钟已保存');
  } finally {
    $('finish').disabled = false;
  }
});

try {
  const saved = JSON.parse(localStorage.getItem('workTimer'));
  if (saved && saved.timerRecord) {
    ({ running, deadline, remaining, timerRecord } = saved);
    $('timerTask').value = timerRecord.task;
    $('timerDuration').value = timerRecord.minutes;
  }
} catch {
  localStorage.removeItem('workTimer');
}

setInterval(paintTimer, 500);
paintTimer();

window.addEventListener('beforeunload', (event) => {
  if (dirty.daily || dirty.weekly || dirty.plan) {
    event.preventDefault();
    event.returnValue = '';
  }
});

/* ------------------------------------------------------------------ */
/* 设置                                                                */
/* ------------------------------------------------------------------ */

function openSettings({ firstRun = false, error = '' } = {}) {
  $('appKey').value = getAppKey();
  $('redirectUri').value = currentRedirectUri();
  $('token').value = localStorage.getItem(TOKEN_KEY) || '';
  $('settingsError').textContent = error || '';
  $('closeSettings').hidden = firstRun;
  $('demoBtn').hidden = !firstRun;
  const oauth = hasOAuthSession();
  $('connectedInfo').textContent = oauth
    ? '已通过 Dropbox 账号连接，访问令牌会自动续期。'
    : localStorage.getItem(TOKEN_KEY)
      ? '当前使用手动粘贴的访问令牌。'
      : '';
  $('connectDropbox').textContent = oauth ? '重新授权' : '连接 Dropbox';
  $('redirectHint').textContent =
    location.hostname === '127.0.0.1'
      ? '提示：Dropbox 的 HTTP 回调只认 localhost。请改用 http://localhost:8787 打开，再复制这里的回调地址。'
      : location.protocol === 'http:' && location.hostname !== 'localhost'
        ? '提示：当前是 HTTP 且非 localhost，Dropbox 会拒绝回调。请改用 HTTPS，或在本机用 http://localhost:8787。'
        : '';
  $('settings').showModal();
}

$('settingsBtn').onclick = () => openSettings();
$('closeSettings').onclick = () => $('settings').close();

$('copyRedirect').onclick = async () => {
  const value = $('redirectUri').value;
  try {
    await navigator.clipboard.writeText(value);
    message('回调地址已复制');
  } catch {
    $('redirectUri').select();
    message('请手动复制选中的地址', true);
  }
};

$('connectDropbox').onclick = async () => {
  const appKey = $('appKey').value.trim();
  if (!appKey) {
    $('settingsError').textContent = '请先填写 Dropbox App key。';
    return;
  }
  setAppKey(appKey);
  $('settingsError').textContent = '';
  if (location.hostname === '127.0.0.1') {
    $('settingsError').textContent = '请改用 http://localhost:8787 打开本页再连接：Dropbox 的 HTTP 回调只认 localhost，不认 127.0.0.1。';
    return;
  }
  const button = $('connectDropbox');
  button.disabled = true;
  try {
    await new DropboxAuth({ clientId: appKey }).begin();
  } catch (error) {
    $('settingsError').textContent = error.message;
    button.disabled = false;
  }
};

$('saveToken').onclick = async () => {
  const token = $('token').value.trim();
  if (!token) {
    $('settingsError').textContent = '请先粘贴访问令牌。';
    return;
  }
  const button = $('saveToken');
  button.disabled = true;
  button.textContent = '验证中…';
  try {
    await new DropboxClient(token).ping();
    localStorage.setItem(TOKEN_KEY, token);
    location.href = location.pathname;
  } catch (error) {
    $('settingsError').textContent = '连接失败：' + (error?.message || '请检查令牌与网络');
  } finally {
    button.disabled = false;
    button.textContent = '保存令牌';
  }
};

$('demoBtn').onclick = () => {
  location.href = location.pathname + '?demo=1';
};

$('signOut').onclick = () => {
  if (!confirm('断开本机的 Dropbox 连接？')) return;
  const auth = new DropboxAuth({ clientId: getAppKey() });
  auth.forget();
  localStorage.removeItem(TOKEN_KEY);
  location.href = location.pathname;
};

boot().catch((error) => {
  message(error?.message || '启动失败', true);
});

if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}
