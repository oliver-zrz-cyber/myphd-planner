import {
  CATEGORIES,
  PlannerStore,
  DropboxClient,
  DemoClient,
  AuthError,
  chinaToday,
  shiftDay,
} from './store.js?v=20261214';
import { DropboxAuth, currentRedirectUri, getAppKey, setAppKey } from './auth.js?v=20261214';

const $ = (id) => document.getElementById(id);
const TOKEN_KEY = 'myphd.dropbox.token';

let store = null;
let state = null;
let loadedDay = '';
let editing = null;
let generation = 0;
let readOnly = false;
let loading = false;

const dirty = { daily: false, weekly: false };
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
  if (location.protocol === 'file:' || params.has('demo')) {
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
    saved = localStorage.getItem('myphd.tasks.lastDay');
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
  $('options').hidden = demo;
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
  $('syncText').textContent = !$('demoBadge').hidden && !store.isPassive ? (store.isDirty ? '保存中' : '本地保存') : text;
  $('sync').dataset.state = kind;
}

/* ------------------------------------------------------------------ */
/* 单写者：被动/接管                                                   */
/* ------------------------------------------------------------------ */

function captureEditors() {
  for (const kind of ['daily', 'weekly']) {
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
    el.disabled = readOnly || loading || (!state && el.closest('section') !== null);
  });
  $('editCategory').disabled = readOnly;
  if (readOnly) $('editor').close();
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
  localStorage.setItem('myphd.tasks.lastDay', day);
  $('date').value = day;
  for (const kind of ['daily', 'weekly']) {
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
    state[kind] = content;
  } catch (error) {
    dirty[kind] = true;
    throw error;
  }
}

async function flushEditors() {
  for (const kind of ['daily', 'weekly']) {
    clearTimeout(saveTimers[kind]);
    await saveReview(kind);
  }
}

async function navigate(day) {
  await queued(async () => {
    loading = true;
    applyDisabled();
    try {
      await flushEditors();
      await load(day);
      cancelEdit();
    } finally {
      loading = false;
      applyDisabled();
    }
  });
}

/* ------------------------------------------------------------------ */
/* 渲染                                                                */
/* ------------------------------------------------------------------ */


const paths = [
  'M4 12l5 5L20 6',
  'M12 3a9 9 0 1 0 .01 0 M16 8l-2.5 5.5L8 16l2.5-5.5Z',
  'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
  'M2 12Q12 -3 22 12Q12 27 2 12Z M15 12a3 3 0 1 0-6 0 3 3 0 1 0 6 0'
];
const groups = CATEGORIES.map((category,i)=>{
  const card = document.createElement('section');
  card.innerHTML = `<h2><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[i]}"/></svg>${category}<small></small></h2>
    <div class="list"></div><form><button aria-label="添加到${category}">＋</button><input aria-label="${category}任务" placeholder="添加任务" maxlength="500" autocomplete="off" required></form>`;
  $('groups').append(card);
  $('editCategory').add(new Option(category,category));
  const field = card.querySelector('input');
  card.querySelector('form').onsubmit = guard(async event=>{
    event.preventDefault();
    const task = field.value.trim();
    if (!task || !state || readOnly) return;
    store.addSession({day:loadedDay,category,task,done:false});
    field.value = '';
    refresh();
    field.focus();
  });
  return card;
});

function render() {
  if (!state) return;
  $('weekLabel').textContent = [state.start,state.end].map(d=>d.slice(5).replace('-','/')).join(' – ');
  for (const kind of ['daily','weekly']) {
    if (!dirty[kind] && $(kind).value !== state[kind]) $(kind).value = state[kind];
  }
  groups.forEach((card,i)=>{
    const rows = state.sessions.filter(r=>r.day===loadedDay && r.category===CATEGORIES[i]);
    card.querySelector('small').textContent = rows.filter(r=>r.done).length+' / '+rows.length;
    const list = card.querySelector('.list');
    list.replaceChildren();
    for (const row of rows) {
      const line = document.createElement('div');
      line.className = 'task';
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = row.done;
      check.setAttribute('aria-label','完成 '+row.task);
      check.onchange = guard(()=>{
        if (readOnly) return;
        store.updateSession(row.id,{done:check.checked});
        refresh();
      });
      const edit = document.createElement('button');
      edit.textContent = row.task;
      edit.title = '编辑任务';
      edit.onclick = ()=>{
        editing = row.id;
        $('editText').value = row.task;
        $('editCategory').value = row.category;
        $('editor').showModal();
      };
      line.append(check,edit);
      list.append(line);
    }
  });
  applyDisabled();
}

function refresh() {
  state = store.state(loadedDay);
  render();
}
function cancelEdit() {
  editing = null;
  $('editor').close();
  for (const card of groups) card.querySelector('form').reset();
}
$('cancel').onclick = ()=>$('editor').close();
$('editForm').onsubmit = guard(event=>{
  event.preventDefault();
  const task = $('editText').value.trim();
  if (readOnly || !editing || !task) return;
  store.updateSession(editing,{task,category:$('editCategory').value});
  $('editor').close();
  refresh();
});
$('remove').onclick = guard(()=>{
  if (readOnly || !editing || !confirm('删除这条任务？')) return;
  store.deleteSession(editing);
  $('editor').close();
  refresh();
});

for (const kind of ['daily', 'weekly']) {
  $(kind).oninput = () => {
    dirty[kind] = true;
    clearTimeout(saveTimers[kind]);
    guard(() => saveReview(kind))();
  };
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
$('today').onclick = guard(() => navigate(chinaToday()));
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


window.addEventListener('beforeunload', (event) => {
  if (dirty.daily || dirty.weekly) {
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

applyDisabled();
boot().catch((error) => {
  message(error?.message || '启动失败', true);
});

if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

