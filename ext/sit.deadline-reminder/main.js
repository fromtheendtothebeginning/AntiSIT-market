/*! 学习通截止提醒 for AntiSIT — Cordis extension.
 *  Copyright (C) 2026 AntiSIT contributors
 *  SPDX-License-Identifier: GPL-3.0-only
 *
 *  原创实现：数据只存在本机（ctx.storage），不联网、不读取任何账号信息。
 *  职责只有两件事：按截止时间陈列未完成的作业/考试，并在到点前推送提醒。
 */

const STORE_KEY = 'items.v1';
const CX_OFFSETS_KEY = 'chaoxing.offsets';
const CX_COURSES_KEY = 'chaoxing.courses';
const CX_COURSE_MODE_KEY = 'chaoxing.courseMode';
const CX_COURSE_SEL_KEY = 'chaoxing.courseSel';
const COURSE_MODES = ['all', 'white', 'black'];
const DEFAULT_OFFSETS = [1440, 180];
const OFFSET_CHOICES = [
  { m: 10080, label: '提前 1 周' },
  { m: 1440, label: '提前 1 天' },
  { m: 180, label: '提前 3 小时' },
  { m: 30, label: '提前 30 分钟' },
  { m: 10, label: '提前 10 分钟' },
];
const KIND_LABEL = { homework: '作业', exam: '考试', other: '其他' };

/** 无页面后台刷新时不弹任何提示；可见页照旧。 */
function toast(text) {
  if (ctx && ctx.ui && ctx.ui.headless) return;
  ctx.ui.toast(text);
}

let ctx = null;
let rootEl = null;
let listEl = null;
let summaryEl = null;
let warnEl = null;
let schoolEl = null;
let popupEl = null;
let settingsPage = null;
let items = [];
let lastOverdue = '';
let popupShown = false;
let ticker = null;
let scheduledKeys = [];
let notifyWarn = '';
let chaoxing = {
  hasCookie: false,
  syncing: false,
  error: '',
  lastSync: 0,
  step: '',
  armedClear: false,
  background: false,
  timer: null,
  popup: false,
  offsets: [1440, 180],
  signedOut: false,
  courses: [],
  courseMode: 'all',
  courseSel: [],
};

export default {
  name: 'deadline-reminder',
  inject: ['ui', 'storage', 'notify', 'secrets', 'net', 'clipboard', 'login', 'background', 'permissions'],
  async apply(host) {
    ctx = host;
    rootEl = ctx.ui.root;
    rootEl.innerHTML = `
      <div class="dl">
        <header class="dl-head">
          <div class="dl-heading">
            <h1>学习通截止提醒</h1>
            <p id="dl-summary">正在读取…</p>
          </div>
          <div class="dl-head-actions">
            <button id="dl-settings" class="dl-head-link" type="button">同步设置</button>
            <button id="dl-add" class="dl-primary" type="button">＋ 添加</button>
          </div>
        </header>
        <p id="dl-warn" class="dl-warn hidden"></p>
        <div class="dl-tools">
          <button id="dl-import" type="button">粘贴导入</button>
          <button id="dl-done" type="button">已完成</button>
        </div>
        <div id="dl-list" class="dl-list"></div>
      </div>`;

    summaryEl = rootEl.querySelector('#dl-summary');
    warnEl = rootEl.querySelector('#dl-warn');
    listEl = rootEl.querySelector('#dl-list');
    ctx.effect(() => {
      const onAdd = () => openEditor(null);
      const onImport = () => openImport();
      const onDone = () => openCompleted();
      const onSettings = () => openSettings();
      rootEl.querySelector('#dl-add').addEventListener('click', onAdd);
      rootEl.querySelector('#dl-import').addEventListener('click', onImport);
      rootEl.querySelector('#dl-done').addEventListener('click', onDone);
      rootEl.querySelector('#dl-settings').addEventListener('click', onSettings);
      listEl.addEventListener('click', onListClick);
      return () => {
        rootEl.querySelector('#dl-add').removeEventListener('click', onAdd);
        rootEl.querySelector('#dl-import').removeEventListener('click', onImport);
        rootEl.querySelector('#dl-done').removeEventListener('click', onDone);
        rootEl.querySelector('#dl-settings').removeEventListener('click', onSettings);
        listEl.removeEventListener('click', onListClick);
      };
    });

    ctx.effect(() => {
      ticker = setInterval(tick, 30000);
      return () => {
        clearInterval(ticker);
        ticker = null;
      };
    });

    // 关掉拓展页时停止定时器与前台保活（无页面刷新不碰前台服务）
    ctx.effect(() => () => {
      stopBackgroundTimer();
      if (!ctx.ui.headless && chaoxing.background) {
        ctx.background.keepAlive({ enabled: false }).catch(() => {});
      }
    });

    items = await loadInventory();
    const storedKeys = await ctx.storage.get('notifiedKeys');
    if (Array.isArray(storedKeys)) scheduledKeys = storedKeys.map(String);
    await loadSchoolState();
    await loadPopupState();
    if (chaoxing.background && !ctx.ui.headless) {
      try {
        await ctx.background.keepAlive({
          enabled: true,
          title: '学习通截止提醒',
          text: '正在后台刷新学习通',
        });
      } catch (_) {}
      startBackgroundTimer();
    }
    renderList();
    await syncNotifications();
    if (!ctx.ui.headless) maybePopup();
    // 可见页每次进入都检查一次同步：后台无页面刷新可能刚写过 lastSync，
    // 不能再被 10 分钟节流挡住而显示旧的「全部完成」。headless 仍按间隔节流。
    const autoSync = chaoxing.hasCookie && (ctx.ui.headless
      ? Date.now() - (chaoxing.lastSync || 0) > 10 * 60 * 1000
      : true);
    if (autoSync) {
      if (ctx.ui.headless) await syncChaoxing();
      else syncChaoxing();
    }
  },
};

// ==================== 列表 ====================

function onListClick(event) {
  const toggle = event.target.closest('[data-act="toggle"]');
  if (toggle) {
    const row = toggle.closest('[data-id]');
    if (row) toggleDone(row.getAttribute('data-id'));
    return;
  }
  const row = event.target.closest('[data-id]');
  if (!row) return;
  const item = items.find((it) => it.id === row.getAttribute('data-id'));
  if (!item) return;
  if (item.readonly) {
    openSyncedDetail(item);
    return;
  }
  openEditor(item);
}

// ==================== 学习通（拓展自己对接，App 不参与）====================

const CX_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const CX_COOKIE_KEY = 'chaoxing.cookie';
const CX_HOST = 'https://mooc1.chaoxing.com';
const CX_COURSE_URL = 'https://mooc1-api.chaoxing.com/mycourse/backclazzdata'
  + '?view=json&getTchClazzType=1&mcode=';
const CX_EXAM_URL = 'https://mooc1-api.chaoxing.com/exam-ans/exam/test/examcode/examlist';
const CX_COOKIE_URLS = [
  'https://chaoxing.com',
  'https://passport2.chaoxing.com',
  'https://i.chaoxing.com',
  'https://mooc1.chaoxing.com',
  'https://mooc1-api.chaoxing.com',
  'https://mooc2-ans.chaoxing.com',
];

function onSchoolClick(event) {
  const bulk = event.target.closest('[data-course-bulk]')?.getAttribute('data-course-bulk');
  if (bulk) {
    selectAllCourses(bulk === 'all');
    return;
  }
  const action = event.target.closest('[data-school]')?.getAttribute('data-school');
  if (!action) return;
  if (action === 'login') loginChaoxing();
  else if (action === 'paste') pasteCookie();
  else if (action === 'manual') openCookieEditor();
  else if (action === 'sync') syncChaoxing();
  else if (action === 'background') toggleBackground();
  else if (action === 'clear') clearCookie();
}

async function onSchoolChange(event) {
  const raw = event.target.getAttribute && event.target.getAttribute('data-school-offset');
  if (raw != null) {
    const minutes = Number(raw);
    if (!Number.isFinite(minutes) || minutes <= 0) return;
    const set = new Set(chaoxing.offsets);
    if (event.target.checked) set.add(minutes);
    else set.delete(minutes);
    chaoxing.offsets = [...set].sort((a, b) => b - a);
    await ctx.storage.set(CX_OFFSETS_KEY, chaoxing.offsets);
    // 用户改默认值就是想统一改：已同步进来的未完成条目一起换
    for (const item of items) {
      if (item.source === 'chaoxing' && !item.done) item.offsets = [...chaoxing.offsets];
    }
    await persist();
    await syncNotifications();
    toast(chaoxing.offsets.length
      ? '学习通默认提醒：' + chaoxing.offsets.map(offsetLabel).join(' / ')
      : '已关闭学习通同步条目的提醒');
    return;
  }

  const mode = event.target.getAttribute && event.target.getAttribute('data-course-mode');
  if (mode != null) {
    chaoxing.courseMode = COURSE_MODES.includes(mode) ? mode : 'all';
    await saveCourseScope();
    renderSchool();
    toast(chaoxing.courseMode === 'all'
      ? '同步范围：全部课程'
      : chaoxing.courseMode === 'white'
        ? '同步范围：只看所选课程'
        : '同步范围：排除所选课程');
    return;
  }

  const key = event.target.getAttribute && event.target.getAttribute('data-course-key');
  if (key == null) return;
  const picked = new Set(chaoxing.courseSel);
  if (event.target.checked) picked.add(key);
  else picked.delete(key);
  chaoxing.courseSel = [...picked];
  await saveCourseScope();
  refreshCourseHint();
}

async function loadSchoolState() {
  try {
    const value = await ctx.secrets.get(CX_COOKIE_KEY);
    chaoxing.hasCookie = !!(value && value.trim());
    chaoxing.lastSync = Number(await ctx.storage.get('chaoxing.lastSync')) || 0;
    chaoxing.background = !!(await ctx.storage.get('chaoxing.background'));
    const stored = await ctx.storage.get(CX_OFFSETS_KEY);
    if (Array.isArray(stored)) {
      const list = stored.map(Number).filter((n) => Number.isFinite(n) && n > 0);
      if (list.length) chaoxing.offsets = list;
    }
    chaoxing.courses = normalizeCourses(await ctx.storage.get(CX_COURSES_KEY));
    const mode = await ctx.storage.get(CX_COURSE_MODE_KEY);
    chaoxing.courseMode = COURSE_MODES.includes(mode) ? mode : 'all';
    const sel = await ctx.storage.get(CX_COURSE_SEL_KEY);
    chaoxing.courseSel = Array.isArray(sel)
      ? [...new Set(sel.map(String).filter(Boolean))]
      : [];
  } catch (_) {
    chaoxing.hasCookie = false;
  }
}

/** 课程 key：一次选课 = 课程 id + 班级 id；cpi 会随发布变化，不参与比对。 */
function courseKey(course) {
  return String(course && course.id || '') + ':' + String(course && course.classId || '');
}

function normalizeCourses(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const course of raw) {
    if (!course) continue;
    const id = String(course.id || '');
    const classId = String(course.classId || '');
    if (!id || !classId) continue;
    const item = {
      id,
      classId,
      cpi: String(course.cpi || ''),
      name: String(course.name || '未知课程'),
    };
    const key = courseKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/** 按黑白名单分出「本轮要查的课程」与「本轮跳过的课程」。 */
function selectCourses(courses, mode, sel) {
  const list = Array.isArray(courses) ? courses : [];
  if (mode !== 'white' && mode !== 'black') return { chosen: list.slice(), skipped: [] };
  const picked = new Set((Array.isArray(sel) ? sel : []).map(String));
  const chosen = [];
  const skipped = [];
  for (const course of list) {
    const hit = picked.has(courseKey(course));
    if (mode === 'white' ? hit : !hit) chosen.push(course);
    else skipped.push(course);
  }
  return { chosen, skipped };
}

async function saveCourseScope() {
  await ctx.storage.set(CX_COURSES_KEY, chaoxing.courses.map((course) => ({
    id: course.id,
    classId: course.classId,
    cpi: course.cpi,
    name: course.name,
  })));
  await ctx.storage.set(CX_COURSE_MODE_KEY, chaoxing.courseMode);
  await ctx.storage.set(CX_COURSE_SEL_KEY, [...chaoxing.courseSel]);
}

async function loadPopupState() {
  try {
    chaoxing.popup = !!(await ctx.storage.get('chaoxing.popup'));
    if (chaoxing.popup) {
      const status = await ctx.permissions.status({ name: 'notification.popup' });
      if (!status || status.granted !== true) {
        chaoxing.popup = false;
        await ctx.storage.set('chaoxing.popup', false);
      }
    }
  } catch (_) {
    chaoxing.popup = false;
  }
}

function onPopupClick(event) {
  const action = event.target.closest('[data-popup]')?.getAttribute('data-popup');
  if (action === 'toggle') togglePopup();
}

function renderPopup() {
  if (!popupEl) return;
  popupEl.innerHTML = `
    <div class="dl-popup-row">
      <span class="dl-popup-title">弹窗通知</span>
      <button class="dl-link" type="button" data-popup="toggle">${chaoxing.popup ? '关闭' : '开启'}</button>
      <span class="dl-hint">到点用系统横幅弹出；首次开启会申请权限，可在拓展「权限」里关闭。</span>
    </div>`;
}

function openSettings() {
  if (settingsPage) return;
  const page = ctx.ui.push({
    onPop: () => {
      if (settingsPage === page) {
        settingsPage = null;
        schoolEl = null;
        popupEl = null;
      }
      renderList();
    },
  });
  settingsPage = page;
  page.root.innerHTML = `
    <div class="dl-page">
      <header class="dl-page-head">
        <button class="dl-back" type="button" data-close aria-label="返回">‹</button>
        <h1>同步设置</h1>
      </header>
      <div class="dl-form">
        <div id="dl-school" class="dl-school"></div>
        <div id="dl-popup" class="dl-popup"></div>
      </div>
    </div>`;
  schoolEl = page.root.querySelector('#dl-school');
  popupEl = page.root.querySelector('#dl-popup');
  page.root.querySelector('[data-close]').addEventListener('click', () => page.close());
  schoolEl.addEventListener('click', onSchoolClick);
  schoolEl.addEventListener('change', onSchoolChange);
  popupEl.addEventListener('click', onPopupClick);
  renderSchool();
  renderPopup();
}

async function togglePopup() {
  if (chaoxing.popup) {
    chaoxing.popup = false;
    await ctx.storage.set('chaoxing.popup', false);
    renderPopup();
    await syncNotifications();
    toast('已改为普通通知');
    return;
  }
  try {
    const result = await ctx.permissions.request({ name: 'notification.popup' });
    if (!result || result.granted !== true) {
      toast('没有开启弹窗通知权限');
      return;
    }
    chaoxing.popup = true;
    await ctx.storage.set('chaoxing.popup', true);
    renderPopup();
    await syncNotifications();
    toast('已开启弹窗通知');
  } catch (e) {
    const message = errText(e);
    if (message) toast(message);
  }
}

function renderSchool() {
  if (!schoolEl) return;
  let body;
  if (!chaoxing.hasCookie) {
    body = `
      <div class="dl-school-row">
        <span class="dl-school-title">学习通</span>
        <span class="dl-hint">${chaoxing.signedOut
          ? '已退出学习通账号。重新登录后才会继续同步作业与考试。'
          : '登录后自动同步作业与考试；也可以从剪贴板导入 Cookie。'}</span>
      </div>
      <div class="dl-school-actions">
        <button class="dl-school-btn" type="button" data-school="login">登录学习通</button>
        <button class="dl-link dl-quiet-link" type="button" data-school="paste">从剪贴板导入</button>
        <button class="dl-link dl-quiet-link" type="button" data-school="manual">手动粘贴</button>
      </div>`;
  } else {
    const when = chaoxing.lastSync ? agoText(chaoxing.lastSync) : '尚未同步';
    body = `
      <div class="dl-school-row">
        <span class="dl-school-dot${chaoxing.syncing ? ' is-busy' : ''}"></span>
        <span class="dl-school-title">学习通</span>
        <span class="dl-school-text">${chaoxing.syncing ? esc(chaoxing.step || '同步中…') : when}</span>
      </div>
      <div class="dl-school-actions">
        <button class="dl-school-btn" type="button" data-school="sync"${chaoxing.syncing ? ' disabled' : ''}>同步</button>
        <button class="dl-link" type="button" data-school="login">重新登录</button>
        <button class="dl-link" type="button" data-school="paste">从剪贴板更新</button>
        <button class="dl-link dl-quiet-link" type="button" data-school="clear">${chaoxing.armedClear ? '再点一次清除' : '清除'}</button>
      </div>
      <div class="dl-school-offsets">
        <span class="dl-school-offset-title">默认提醒</span>
        <div class="dl-offsets">
          ${OFFSET_CHOICES.map((o) => `
            <label class="dl-chip">
              <input type="checkbox" data-school-offset="${o.m}"${chaoxing.offsets.includes(o.m) ? ' checked' : ''}>
              <span>${o.label}</span>
            </label>`).join('')}
        </div>
        <p class="dl-hint">同步进来的作业 / 考试按这里排提醒；改一次会同时更新已有的未完成条目。</p>
      </div>
      ${courseScopeHtml()}
      <div class="dl-school-bg">
        <button class="dl-link" type="button" data-school="background">${chaoxing.background ? '关闭后台刷新' : '开启后台刷新'}</button>
        <span class="dl-hint">保持本页打开并退到后台，每 30 分钟同步；会显示常驻通知。</span>
      </div>`;
  }
  schoolEl.innerHTML = body
    + (chaoxing.error ? `<p class="dl-warn-text">${esc(chaoxing.error)}</p>` : '');
}

function courseScopeHtml() {
  const modes = [
    ['all', '全部'],
    ['white', '只看所选'],
    ['black', '排除所选'],
  ];
  const chips = modes.map((item) => '<label class="dl-chip">'
    + '<input type="radio" name="dl-course-mode" data-course-mode="' + item[0] + '"'
    + (chaoxing.courseMode === item[0] ? ' checked' : '') + '>'
    + '<span>' + item[1] + '</span>'
    + '</label>').join('');
  let html = '<div class="dl-school-courses">'
    + '<div class="dl-school-courses-head">'
    + '<span class="dl-school-offset-title">同步课程</span>'
    + '<div class="dl-modes">' + chips + '</div>'
    + '</div>';

  if (chaoxing.courseMode !== 'all') {
    if (!chaoxing.courses.length) {
      html += '<p class="dl-hint">同步一次学习通后，这里会列出课程。</p>';
    } else {
      const picked = new Set(chaoxing.courseSel);
      const rows = chaoxing.courses.map((course) => {
        const key = courseKey(course);
        return '<label class="dl-course-row">'
          + '<input type="checkbox" data-course-key="' + esc(key) + '"'
          + (picked.has(key) ? ' checked' : '') + '>'
          + '<span>' + esc(course.name) + '</span>'
          + '</label>';
      }).join('');
      html += '<div class="dl-course-list">' + rows + '</div>'
        + '<div class="dl-course-foot">'
        + '<button class="dl-link" type="button" data-course-bulk="all">全选</button>'
        + '<button class="dl-link" type="button" data-course-bulk="none">全不选</button>'
        + '<span class="dl-course-count" id="dl-course-count">' + courseCountText() + '</span>'
        + '</div>';
    }
  }

  html += '<p class="dl-hint dl-course-hint' + (courseScopeEmpty() ? ' is-warn' : '')
    + '" id="dl-course-hint">' + esc(courseHint()) + '</p>'
    + '</div>';
  return html;
}

function courseScopeEmpty() {
  return chaoxing.courseMode === 'white' && !chaoxing.courseSel.length;
}

function courseCountText() {
  const total = chaoxing.courses.length;
  if (chaoxing.courseMode === 'white') return '已选 ' + chaoxing.courseSel.length + ' / ' + total;
  if (chaoxing.courseMode === 'black') return '已跳过 ' + chaoxing.courseSel.length + ' / ' + total;
  return '共 ' + total + ' 门课程';
}

function courseHint() {
  if (chaoxing.courseMode === 'white') {
    return chaoxing.courseSel.length
      ? '只同步勾选的课程；没勾的课程这次不查，已有条目保留。'
      : '白名单为空：先勾选要同步的课程，同步才会执行。';
  }
  if (chaoxing.courseMode === 'black') return '跳过勾选的课程，其余照常同步。';
  return '每次同步读取全部课程。';
}

/** 勾选课程时只就地刷新计数与提示，避免整块重渲染把列表滚动位置带回顶部。 */
function refreshCourseHint() {
  if (!schoolEl) return;
  const count = schoolEl.querySelector('#dl-course-count');
  if (count) count.textContent = courseCountText();
  const hint = schoolEl.querySelector('#dl-course-hint');
  if (hint) {
    hint.textContent = courseHint();
    hint.classList.toggle('is-warn', courseScopeEmpty());
  }
}

async function selectAllCourses(all) {
  chaoxing.courseSel = all ? chaoxing.courses.map(courseKey) : [];
  await saveCourseScope();
  renderSchool();
}

function agoText(ms) {
  const diff = Date.now() - ms;
  if (diff < 60000) return '刚刚同步';
  if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前同步';
  if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前同步';
  return Math.floor(diff / 86400000) + ' 天前同步';
}

function normalizeCookie(raw) {
  let text = String(raw || '').trim();
  text = text.replace(/^cookie\s*:\s*/i, '');
  text = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join('; ');
  return text.includes('=') ? text : '';
}

async function saveCookie(raw) {
  const cookie = normalizeCookie(raw);
  if (!cookie) {
    toast('没有识别到 Cookie，请复制形如 a=1; b=2 的文本');
    return false;
  }
  await ctx.secrets.set(CX_COOKIE_KEY, cookie);
  chaoxing.hasCookie = true;
  chaoxing.error = '';
  renderSchool();
  return true;
}

async function loginChaoxing() {
  try {
    // 先清一遍 CookieStore：不然上次登录留下的会话还在，
    // 登录页一打开就是已登录状态、直接跳成功页，看起来像「不用登录就自动登上了」。
    try {
      await ctx.login.clear({ cookieUrls: CX_COOKIE_URLS });
    } catch (_) {}
    const result = await ctx.login.open({
      url: 'https://passport2.chaoxing.com/login?fid=&refer=http://i.chaoxing.com',
      cookieUrls: CX_COOKIE_URLS,
      title: '连接学习通',
      successCookie: '_uid',
      successUrlPrefix: 'https://i.chaoxing.com',
    });
    const header = (result && result.cookieHeader) || '';
    if (!header) {
      toast('没有拿到学习通 Cookie');
      return;
    }
    await ctx.secrets.set(CX_COOKIE_KEY, header);
    chaoxing.hasCookie = true;
    chaoxing.signedOut = false;
    chaoxing.error = '';
    renderSchool();
    toast('已登录学习通');
    await syncChaoxing();
  } catch (e) {
    const message = errText(e);
    if (message) toast(message);
  }
}

async function pasteCookie() {
  try {
    const text = await ctx.clipboard.read();
    if (!(await saveCookie(text))) return;
    toast('已从剪贴板保存 Cookie');
    await syncChaoxing();
  } catch (e) {
    const message = errText(e);
    if (message) toast(message);
  }
}

function openCookieEditor() {
  const page = ctx.ui.push({ onPop: () => renderSchool() });
  page.root.innerHTML = `
    <div class="dl-page">
      <header class="dl-page-head">
        <button class="dl-back" type="button" data-close aria-label="返回">‹</button>
        <h1>粘贴学习通 Cookie</h1>
      </header>
      <div class="dl-form">
        <p class="dl-hint">在浏览器登录学习通后，从开发者工具 Network 里复制请求头
          <code>Cookie</code> 的值，或用 Cookie 导出扩展复制。整段粘贴即可。</p>
        <textarea id="f-cookie" rows="8" placeholder="_uid=...; _d=...; uf=...; fid=..."></textarea>
        <div class="dl-actions">
          <button id="f-save" class="dl-primary" type="button">保存并同步</button>
        </div>
      </div>
    </div>`;
  page.root.querySelector('[data-close]').addEventListener('click', () => page.close());
  page.root.querySelector('#f-save').addEventListener('click', async () => {
    const text = page.root.querySelector('#f-cookie').value;
    if (!(await saveCookie(text))) return;
    page.close();
    await syncChaoxing();
  });
}

async function clearCookie() {
  if (!chaoxing.armedClear) {
    chaoxing.armedClear = true;
    renderSchool();
    setTimeout(() => {
      if (!chaoxing.armedClear) return;
      chaoxing.armedClear = false;
      renderSchool();
    }, 3000);
    return;
  }
  chaoxing.armedClear = false;
  try {
    await ctx.secrets.remove(CX_COOKIE_KEY);
  } catch (_) {}
  // 关键：登录页与所有 WebView 共用同一个 CookieStore。只删本地加密凭据的话，
  // 下次点「重新登录」打开的还是已登录状态，用户会以为「退出不了账号」。
  //
  // 这里还要**多清一遍**：Android 的 CookieManager.setCookie 是异步排队的，
  // 刚下发完就打开登录页，可能读到的还是旧 Cookie。所以清完等一下、再清一次，
  // 取最后一次的结果——否则用户点「登录」会看到「又是原来的账号」。
  let cookieOk = true;
  let scoped = true;
  for (let i = 0; i < 2; i += 1) {
    try {
      const result = await ctx.login.clear({ cookieUrls: CX_COOKIE_URLS });
      cookieOk = !(result && result.ok === false);
      scoped = !(result && result.scoped === false);
    } catch (_) {
      cookieOk = false;
    }
    if (cookieOk) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  items = items.filter((it) => it.source !== 'chaoxing');
  chaoxing.hasCookie = false;
  chaoxing.signedOut = true;
  chaoxing.lastSync = 0;
  chaoxing.error = '';
  await ctx.storage.remove('chaoxing.lastSync');
  await persist();
  renderList();
  await syncNotifications();
  renderSchool();
  if (!cookieOk) {
    toast('已清除本机凭据，但浏览器 Cookie 没清干净：请到系统设置里清除 AntiSIT 的应用数据');
  } else if (!scoped) {
    toast('已退出学习通账号（浏览器 Cookie 是一并清空整个存储的）');
  } else {
    toast('已退出学习通账号');
  }
}

async function toggleBackground() {
  if (chaoxing.background) {
    chaoxing.background = false;
    await ctx.storage.set('chaoxing.background', false);
    stopBackgroundTimer();
    try {
      await ctx.background.keepAlive({ enabled: false });
    } catch (_) {}
    renderSchool();
    toast('已关闭后台刷新');
    return;
  }
  try {
    await ctx.background.keepAlive({
      enabled: true,
      title: '学习通截止提醒',
      text: '正在后台刷新学习通',
    });
    chaoxing.background = true;
    await ctx.storage.set('chaoxing.background', true);
    startBackgroundTimer();
    renderSchool();
    toast('已开启后台刷新');
  } catch (e) {
    const message = errText(e);
    if (message) toast(message);
  }
}

function startBackgroundTimer() {
  stopBackgroundTimer();
  chaoxing.timer = setInterval(() => {
    if (!chaoxing.syncing) syncChaoxing();
  }, 30 * 60 * 1000);
}

function stopBackgroundTimer() {
  if (chaoxing.timer) {
    clearInterval(chaoxing.timer);
    chaoxing.timer = null;
  }
}

async function syncChaoxing() {
  if (chaoxing.syncing) return;
  // 还没有课程列表时不能挡：第一轮同步就是去拿列表的，挡了就没法选了。
  if (chaoxing.courseMode === 'white' && !chaoxing.courseSel.length && chaoxing.courses.length) {
    toast('白名单为空：先勾选要同步的课程');
    return;
  }
  let cookie = '';
  try {
    cookie = (await ctx.secrets.get(CX_COOKIE_KEY)) || '';
  } catch (_) {}
  if (!cookie.trim()) {
    toast('先导入学习通 Cookie');
    return;
  }
  chaoxing.syncing = true;
  chaoxing.error = '';
  chaoxing.step = '读取课程…';
  renderSchool();
  renderStatus();
  try {
    const result = await fetchChaoxingDeadlines(cookie.trim(), (step) => {
      chaoxing.step = step;
      renderSchool();
    });
    mergeSynced(result.items, result.preserveIds, result.preserveExams);
    const partial = result.errors.length > 0;
    if (partial) {
      chaoxing.error = '部分课程没同步成功：'
        + result.errors.slice(0, 2)
          .map((e) => (e.course ? e.course + '：' : '') + e.message).join('；');
    } else {
      chaoxing.lastSync = Date.now();
      await ctx.storage.set('chaoxing.lastSync', chaoxing.lastSync);
    }
    await persist();
    renderList();
    await syncNotifications();
    if (!partial) {
      if (result.listOnly) {
        toast('已读取 ' + chaoxing.courses.length + ' 门课程，勾选后点同步');
      } else {
        const scope = result.skipped ? '（跳过 ' + result.skipped + ' 门课程）' : '';
        toast('已同步 ' + result.items.length + ' 条' + scope);
      }
    } else {
      toast('部分同步失败：' + chaoxing.error);
    }
  } catch (e) {
    chaoxing.error = errText(e);
    toast('同步失败：' + chaoxing.error);
  } finally {
    chaoxing.syncing = false;
    chaoxing.step = '';
    renderSchool();
    renderStatus();
  }
}

async function fetchChaoxingDeadlines(cookie, onStep) {
  async function get(url) {
    const res = await ctx.net.request({
      method: 'GET',
      url,
      headers: {
        Cookie: cookie,
        'User-Agent': CX_UA,
        Referer: CX_HOST + '/',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
    });
    const text = res && typeof res.text === 'string' ? res.text : '';
    if (res.status === 401 || res.status === 403
        || text.includes('passport2.chaoxing.com/login')) {
      throw new Error('学习通登录已失效，请重新导入 Cookie');
    }
    if (res.status >= 400) throw new Error('学习通返回 HTTP ' + res.status);
    return text;
  }

  const found = [];
  const errors = [];
  onStep('读取课程…');
  const courses = parseCourseList(await get(CX_COURSE_URL));
  // 解析出空课程列表时不能直接拿空结果去清旧条目：可能是接口临时异常或页面结构变了。
  if (!courses.length
      && (chaoxing.courses.length
        || items.some((it) => it.source === 'chaoxing' && !it.done))) {
    throw new Error('课程列表为空，已保留上次同步结果');
  }
  // 课程列表就是这次同步的产物：先落盘，后面哪一步失败都不影响下次选课。
  await rememberCourses(courses);
  const listOnly = chaoxing.courseMode === 'white'
    && !chaoxing.courseSel.length
    && chaoxing.courses.length > 0;
  const { chosen, skipped } = selectCourses(courses, chaoxing.courseMode, chaoxing.courseSel);
  const preserveIds = new Set(skipped.map((course) => course.id));

  for (let i = 0; i < chosen.length; i += 1) {
    const course = chosen[i];
    onStep('作业 ' + (i + 1) + '/' + chosen.length + '：' + course.name);
    try {
      const result = await fetchCourseHomework(course, get);
      if (result.incomplete) {
        preserveIds.add(course.id);
        errors.push({ course: course.name, message: '部分作业未能读取截止时间，已保留旧条目' });
      }
      found.push(...result.items);
    } catch (e) {
      if (/登录已失效/.test(errText(e))) throw e;
      preserveIds.add(course.id);
      errors.push({ course: course.name, message: errText(e) });
    }
    await sleep(150);
  }

  onStep('考试…');
  let preserveExams = false;
  try {
    found.push(...(await fetchExams(get)));
  } catch (e) {
    if (/登录已失效/.test(errText(e))) throw e;
    preserveExams = true;
    errors.push({ course: '考试', message: errText(e) });
  }

  const byId = new Map();
  for (const item of found) byId.set(item.id, item);
  const sorted = [...byId.values()].sort((a, b) => a.due - b.due);
  return {
    items: sorted,
    errors,
    skipped: skipped.length,
    preserveIds: [...preserveIds],
    preserveExams,
    listOnly,
  };
}

/** 记下这次读到的课程列表，并把已失效的勾选 key 清掉。 */
async function rememberCourses(courses) {
  chaoxing.courses = normalizeCourses(courses);
  const alive = new Set(chaoxing.courses.map(courseKey));
  const kept = chaoxing.courseSel.filter((key) => alive.has(key));
  const changed = kept.length !== chaoxing.courseSel.length;
  chaoxing.courseSel = kept;
  if (changed) await saveCourseScope();
  else await ctx.storage.set(CX_COURSES_KEY, chaoxing.courses);
}

async function fetchCourseHomework(course, get) {
  const middle = await get(CX_HOST + '/visit/stucoursemiddle?courseid='
    + encodeURIComponent(course.id)
    + '&clazzid=' + encodeURIComponent(course.classId)
    + '&cpi=' + encodeURIComponent(course.cpi)
    + '&ismooc2=1&v=2');
  const hidden = hiddenInputs(middle);
  const workEnc = (hidden.workEnc || '').trim();
  const prefix = 'cx-w-' + course.id + '-';
  const hadOld = items.some((it) => it.source === 'chaoxing' && !it.done && it.id.startsWith(prefix));
  if (!workEnc) return { items: [], incomplete: hadOld };

  const params = new URLSearchParams({
    courseId: course.id,
    classId: course.classId,
    cpi: course.cpi,
    ut: 's',
    openc: hidden.openc || '',
    enc: workEnc,
    t: String(Date.now()),
    stuenc: hidden.enc || '',
    isdisplaytable: '2',
  });
  const html = await get(CX_HOST + '/mooc2/work/list?' + params.toString());
  if (html.includes('没有此页面访问权限')) {
    throw new Error('作业列表签名被拒');
  }

  const out = [];
  let incomplete = false;
  const rows = parseWorkList(html);
  if (!rows.length && hadOld) incomplete = true;
  for (const row of rows) {
    if (!isWorkPending(row.status)) continue;
    try {
      const due = parseWorkDeadline(await get(row.url));
      if (!due) {
        incomplete = true;
        continue;
      }
      const workId = paramOf(row.url, 'workId') || hash(row.url);
      out.push({
        id: 'cx-w-' + course.id + '-' + workId,
        title: row.title || '未命名作业',
        course: course.name,
        kind: 'homework',
        due,
        source: 'chaoxing',
        url: row.url,
      });
    } catch (e) {
      if (/登录已失效/.test(errText(e))) throw e;
      incomplete = true;
    }
    await sleep(120);
  }
  return { items: out, incomplete };
}

async function fetchExams(get) {
  const html = await get(CX_EXAM_URL);
  const out = [];
  for (const row of parseExamRows(html)) {
    if (row.done) continue;
    out.push({
      id: 'cx-e-' + hash(row.name + '|' + row.start),
      title: row.name || '未命名考试',
      course: '',
      kind: 'exam',
      due: row.end,
      source: 'chaoxing',
      url: '',
    });
  }
  return out;
}

// ---------- 学习通页面解析 ----------

function parseDoc(html) {
  return new DOMParser().parseFromString(html, 'text/html');
}

function hiddenInputs(html) {
  const out = {};
  for (const el of parseDoc(html).querySelectorAll('input')) {
    const id = el.getAttribute('id');
    const value = el.getAttribute('value');
    if (id && value != null) out[id] = value;
  }
  return out;
}

function parseCourseList(text) {
  let root;
  try {
    root = JSON.parse(text);
  } catch (_) {
    throw new Error('课程列表不是 JSON（可能 Cookie 失效）');
  }
  const body = root && root.channelList ? root : ((root && root.data) || {});
  const channels = Array.isArray(body.channelList) ? body.channelList : [];
  const out = [];
  const seen = new Set();
  for (const channel of channels) {
    const content = channel && channel.content;
    if (!content || !content.course) continue;
    const data = content.course.data;
    if (!Array.isArray(data) || !data.length) continue;
    const first = data[0] || {};
    if (content.state !== undefined && content.state !== 0) continue;
    const id = String(first.id || '');
    const classId = String(content.id || '');
    if (!id || !classId) continue;
    const key = id + ':' + classId + ':' + String(content.cpi || '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id,
      classId,
      cpi: String(content.cpi || ''),
      name: String(first.name || content.name || '未知课程'),
    });
  }
  return out;
}

function parseWorkList(html) {
  const doc = parseDoc(html);
  const out = [];
  const push = (rawUrl, title, status) => {
    let url = String(rawUrl || '').trim();
    if (!url || url === '#' || url.startsWith('javascript')) return;
    if (url.startsWith('//')) url = 'https:' + url;
    else if (url.startsWith('/')) url = CX_HOST + url;
    if (!url.includes('work/task')) return;
    if (out.some((it) => it.url === url)) return;
    out.push({
      url,
      title: String(title || '').trim(),
      status: String(status || '').trim(),
    });
  };

  // 结构一：<li onclick="goTask(...)" data="/work/task?...">（老版）
  for (const li of doc.querySelectorAll('li')) {
    const onclick = li.getAttribute('onclick') || '';
    const inner = li.querySelector('[onclick*="goTask"]');
    if (!onclick.includes('goTask') && !inner) continue;
    push(
      li.getAttribute('data') || inner?.getAttribute('data') || '',
      li.querySelector('.overHidden2')?.textContent
        || li.querySelector('.title')?.textContent,
      li.querySelector('.status')?.textContent,
    );
  }

  // 结构二：新版直接给 <a href="/work/task?…">标题</a>，状态在同一行的 .status 里
  for (const a of doc.querySelectorAll('a[href*="work/task"]')) {
    const row = a.closest('li,tr,div');
    push(
      a.getAttribute('href'),
      a.textContent || a.getAttribute('title'),
      row?.querySelector('.status, .state, .colorRed, .colorGreen')?.textContent,
    );
  }
  return out;
}

const WORK_DONE = ['已完成', '已提交', '待批阅', '已批阅', '已批改', '已交', '已过期', '已结束'];
const EXAM_DONE = /已完成|已提交|待批阅|已批阅|已批改|已交卷|已结束/;

/** 状态列为空时按「未完成」处理：宁可多显示一条，也别把真作业漏掉。 */
function isWorkPending(status) {
  const text = String(status || '').trim();
  if (!text) return true;
  return !WORK_DONE.some((mark) => text.includes(mark));
}

function htmlText(html) {
  const doc = parseDoc(html);
  doc.querySelectorAll('script,style').forEach((el) => el.remove());
  return (doc.body?.textContent || '').replace(/\s+/g, ' ').trim();
}

function parseWorkDeadline(html) {
  const text = htmlText(html);
  // 完整日期的几种写法（「截止时间：2026-11-20 23:59」「至 2026/11/20 23:59」）
  const fulls = [
    /(?:截止时间|作业截止|截止日期|结束时间|答题时限)\s*[:：]?\s*(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\s+\d{1,2}:\d{2})/,
    /至\s*(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\s+\d{1,2}:\d{2})/,
  ];
  for (const re of fulls) {
    const match = text.match(re);
    if (!match) continue;
    const value = fullDate(match[1].replace(/[/.]/g, '-'));
    if (value) return value;
  }
  // 没有年份的写法（「截止时间 11-20 23:59」）
  const short = [
    /(?:截止时间|作业截止|截止日期|结束时间)\s*[:：]?\s*(\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2})/,
    /至\s*(\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2})/,
  ];
  for (const re of short) {
    const match = text.match(re);
    if (!match) continue;
    const value = nearestYear(match[1]);
    if (value) return value;
  }
  return 0;
}

function parseExamRows(html) {
  const doc = parseDoc(html);
  const out = [];
  for (const tr of doc.querySelectorAll('tr.dataTr, tr[class*="dataTr"]')) {
    const cells = [...tr.querySelectorAll('td')]
      .map((td) => (td.textContent || '').replace(/\s+/g, ' ').trim());
    if (cells.length < 4) continue;
    // 不同版本列序不同（名称有的在第 1 列、有的第 2 列），
    // 所以按内容定位：第一个带完整日期的格子当时间列，第一个非空非纯数字当名称。
    let timeIndex = -1;
    for (let i = 0; i < cells.length; i += 1) {
      if (/\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/.test(cells[i])) {
        timeIndex = i;
        break;
      }
    }
    if (timeIndex < 0) continue;
    const name = cells.find((c, i) => i !== timeIndex && c && !/^\d+$/.test(c))
      || '未命名考试';
    const durationCell = cells.slice(timeIndex + 1)
      .find((c) => /小时|分钟|^\d+$/.test(c)) || '';
    const times = examTime(cells[timeIndex].replace(/[/.]/g, '-'), durationCell);
    if (!times) continue;
    const statusText = cells.slice(timeIndex + 1).join(' ');
    out.push({
      name,
      start: times[0],
      end: times[1],
      done: EXAM_DONE.test(statusText),
    });
  }
  return out;
}

function examTime(timeCell, durationCell) {
  const startMatch = String(timeCell || '')
    .match(/(\d{4}-\d{1,2}-\d{1,2})\s+(\d{1,2}:\d{2})/);
  if (!startMatch) return null;
  const start = fullDate(startMatch[1] + ' ' + startMatch[2]);
  if (!start) return null;
  const endMatch = String(timeCell || '')
    .match(/至\s*(\d{4}-\d{1,2}-\d{1,2})\s+(\d{1,2}:\d{2})/);
  let end = endMatch ? fullDate(endMatch[1] + ' ' + endMatch[2]) : 0;
  if (!end) end = start + (durationMinutes(durationCell) || 0) * 60000;
  return [start, end];
}

function durationMinutes(value) {
  const text = String(value || '');
  const hours = text.match(/(\d+)\s*小时/);
  const minutes = text.match(/(\d+)\s*分钟/);
  if (hours || minutes) {
    return (parseInt(hours ? hours[1] : '0', 10) || 0) * 60
      + (parseInt(minutes ? minutes[1] : '0', 10) || 0);
  }
  const n = parseInt(text.trim(), 10);
  return Number.isFinite(n) ? n : 0;
}

function fullDate(raw) {
  const match = String(raw || '')
    .match(/(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})/);
  if (!match) return 0;
  const year = +match[1];
  const month = +match[2];
  const day = +match[3];
  const hour = +match[4];
  const minute = +match[5];
  const value = new Date(year, month - 1, day, hour, minute, 0, 0);
  if (value.getFullYear() !== year || value.getMonth() !== month - 1
      || value.getDate() !== day || value.getHours() !== hour
      || value.getMinutes() !== minute) return 0;
  return value.getTime();
}

function nearestYear(raw) {
  const match = String(raw || '')
    .match(/(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})/);
  if (!match) return 0;
  const now = Date.now();
  const current = new Date().getFullYear();
  let best = 0;
  let bestDiff = Infinity;
  for (const year of [current - 1, current, current + 1]) {
    const value = new Date(year, +match[1] - 1, +match[2], +match[3], +match[4], 0, 0);
    if (value.getMonth() !== +match[1] - 1 || value.getDate() !== +match[2]) continue;
    const diff = Math.abs(value.getTime() - now);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = value.getTime();
    }
  }
  return best;
}

function paramOf(url, key) {
  try {
    return new URL(url, CX_HOST).searchParams.get(key) || '';
  } catch (_) {
    return '';
  }
}

function hash(value) {
  let out = 0x811c9dc5;
  const text = String(value || '');
  for (let i = 0; i < text.length; i += 1) {
    out ^= text.charCodeAt(i);
    out = Math.imul(out, 0x01000193) >>> 0;
  }
  return out.toString(16).padStart(8, '0');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mergeSynced(list, preservedCourseIds, preserveExams) {
  const byId = new Map(items.map((it) => [it.id, it]));
  const seen = new Set();
  for (const raw of list) {
    const id = String((raw && raw.id) || '');
    const due = Number(raw && raw.due);
    if (!id || !Number.isFinite(due) || due <= 0) continue;
    seen.add(id);
    const old = byId.get(id);
    if (old) {
      old.title = String(raw.title || old.title);
      old.course = String(raw.course || '');
      old.kind = raw.kind === 'exam' ? 'exam' : 'homework';
      old.due = due;
      old.source = 'chaoxing';
      old.readonly = true;
      old.url = String(raw.url || '');
      continue;
    }
    const item = {
      id,
      title: String(raw.title || '未命名'),
      course: String(raw.course || ''),
      kind: raw.kind === 'exam' ? 'exam' : 'homework',
      due,
      done: false,
      offsets: [...chaoxing.offsets],
      source: 'chaoxing',
      readonly: true,
      url: String(raw.url || ''),
    };
    items.push(item);
    byId.set(id, item);
  }
  // 本轮按名单跳过、请求失败或详情解析失败的课程都要保留旧条目，
  // 否则切一次白名单 / 一次网络抖动就会把旧作业全删掉（没看到不等于没了）。
  const preserved = new Set((preservedCourseIds || []).map(String));
  items = items.filter((it) => {
    if (it.source !== 'chaoxing' || seen.has(it.id) || it.done) return true;
    if (it.id.startsWith('cx-e-')) return !!preserveExams;
    const match = String(it.id).match(/^cx-w-([^-]+)-/);
    return !!(match && preserved.has(match[1]));
  });
}

function errText(error) {
  if (!error) return '';
  return String(error.message || error)
    .replace(/^Error:\s*/, '')
    .replace(/^Invalid argument\(s\):\s*/, '')
    .replace(/^Bad state:\s*/, '');
}

async function toggleDone(id) {
  const item = items.find((it) => it.id === id);
  if (!item) return;
  item.done = !item.done;
  await persist();
  renderList();
  await syncNotifications();
  toast(item.done ? '已完成：' + clip(item.title, 24) : '已恢复：' + clip(item.title, 24));
}

function renderList() {
  if (!listEl) return;
  const now = Date.now();
  const open = items.filter((it) => !it.done).sort((a, b) => a.due - b.due);
  const overdue = open.filter((it) => it.due < now);
  const upcoming = open.filter((it) => it.due >= now);

  listEl.innerHTML = '';
  if (!open.length) {
    listEl.appendChild(emptyEl());
  } else {
    if (overdue.length) listEl.appendChild(sectionEl('已逾期', overdue, now));
    if (upcoming.length) listEl.appendChild(sectionEl('待完成', upcoming, now));
  }
  summaryEl.textContent = summaryText(open, overdue);
  lastOverdue = open.map((it) => (it.due < now ? '1' : '0')).join('');
  renderWarn();
}

/** 同步开始 / 结束 / 出错时只更新摘要、空态和警告条，不重画已有列表。 */
function renderStatus() {
  if (!listEl) return;
  const now = Date.now();
  const open = items.filter((it) => !it.done).sort((a, b) => a.due - b.due);
  if (summaryEl) summaryEl.textContent = summaryText(open, open.filter((it) => it.due < now));
  if (!open.length) {
    listEl.innerHTML = '';
    listEl.appendChild(emptyEl());
  }
  renderWarn();
}

function sectionEl(title, list, now) {
  const box = document.createElement('section');
  box.className = 'dl-section';
  const head = document.createElement('h2');
  head.textContent = title + ' · ' + list.length;
  box.appendChild(head);
  for (const item of list) box.appendChild(rowEl(item, now));
  return box;
}

function rowEl(item, now) {
  const el = document.createElement('div');
  el.className = 'dl-item'
    + (item.due < now ? ' is-overdue' : '')
    + (item.kind === 'exam' ? ' is-exam' : '');
  el.setAttribute('data-id', item.id);
  el.innerHTML = `
    <button class="dl-check" type="button" data-act="toggle" aria-label="标记完成"></button>
    <div class="dl-body">
      <div class="dl-line">
        <span class="dl-badge ${esc(item.kind)}">${esc(KIND_LABEL[item.kind] || '其他')}</span>
        <span class="dl-title">${esc(item.title)}</span>
        ${item.source === 'chaoxing' ? '<span class="dl-sync-tag">学习通</span>' : ''}
      </div>
      <div class="dl-meta">${item.course ? esc(item.course) + ' · ' : ''}截止 ${fmtDue(item.due)}</div>
    </div>
    <div class="dl-remain" data-remain="${esc(item.id)}">${remainText(item.due, now)}</div>`;
  return el;
}

function emptyEl() {
  const el = document.createElement('div');
  el.className = 'dl-empty';
  let mark = '✓';
  let tone = '';
  let title = '没有未完成的作业或考试';
  let hint = '点右上角「添加」，或从学习通 / 雨课堂复制一段带截止时间的文字来「粘贴导入」。';
  if (chaoxing.syncing) {
    mark = '…';
    tone = ' is-muted';
    title = '正在同步学习通…';
    hint = '正在读取课程、作业与考试，请稍候。';
  } else if (chaoxing.error) {
    mark = '!';
    tone = ' is-warn';
    title = '学习通同步失败';
    hint = '已有条目已保留；可到「同步设置」重新同步或查看原因。';
  } else if (!chaoxing.hasCookie && !items.length) {
    mark = 'i';
    tone = ' is-muted';
    title = '尚未连接学习通';
    hint = '点右上角「同步设置」登录学习通后，会自动同步作业与考试。';
  } else if (!chaoxing.lastSync && !items.length) {
    mark = '…';
    tone = ' is-muted';
    title = '尚未同步';
    hint = '点右上角「同步设置」可登录学习通并手动同步。';
  }
  el.innerHTML = '<div class="dl-empty-mark' + tone + '">' + esc(mark) + '</div>'
    + '<p>' + esc(title) + '</p>'
    + '<p class="dl-hint">' + esc(hint) + '</p>';
  return el;
}

function summaryText(open, overdue) {
  if (chaoxing.syncing) {
    return open.length ? open.length + ' 项未完成 · 正在同步…' : '正在同步…';
  }
  if (chaoxing.error) {
    return open.length ? open.length + ' 项未完成 · 同步失败' : '同步失败';
  }
  if (!open.length) {
    if (!chaoxing.hasCookie) return '尚未连接学习通';
    if (!chaoxing.lastSync) return '尚未同步';
    return '全部完成';
  }
  const parts = [open.length + ' 项未完成'];
  if (overdue.length) parts.push(overdue.length + ' 项已逾期');
  const next = open.find((it) => it.due >= Date.now());
  if (next) parts.push('最近 ' + fmtDue(next.due));
  return parts.join(' · ');
}

/** 每 30 秒只改剩余时间文本；逾期状态变了才重画列表，避免打断滚动。 */
function tick() {
  if (!ctx || ctx.ui.depth > 0 || !listEl) return;
  const now = Date.now();
  const open = items.filter((it) => !it.done).sort((a, b) => a.due - b.due);
  const sig = open.map((it) => (it.due < now ? '1' : '0')).join('');
  if (sig !== lastOverdue) {
    renderList();
    return;
  }
  for (const el of listEl.querySelectorAll('[data-remain]')) {
    const item = items.find((it) => it.id === el.getAttribute('data-remain'));
    if (item) el.textContent = remainText(item.due, now);
  }
  summaryEl.textContent = summaryText(open, open.filter((it) => it.due < now));
}

// ==================== 添加 / 编辑 ====================

function openSyncedDetail(item) {
  const page = ctx.ui.push({ onPop: () => renderList() });
  page.root.innerHTML = `
    <div class="dl-page">
      <header class="dl-page-head">
        <button class="dl-back" type="button" data-close aria-label="返回">‹</button>
        <h1>${esc(item.title)}</h1>
      </header>
      <div class="dl-form">
        <p class="dl-meta">${item.course ? esc(item.course) + ' · ' : ''}截止 ${fmtDue(item.due)}</p>
        <p class="dl-hint">这条来自学习通同步，内容不能在这里修改；标记完成后下次同步会保留。</p>
        <div class="dl-actions">
          <button id="f-toggle" class="dl-primary" type="button">${item.done ? '恢复为未完成' : '标记完成'}</button>
        </div>
      </div>
    </div>`;
  page.root.querySelector('[data-close]').addEventListener('click', () => page.close());
  page.root.querySelector('#f-toggle').addEventListener('click', async () => {
    item.done = !item.done;
    await persist();
    renderList();
    await syncNotifications();
    page.close();
  });
}

function openEditor(item) {
  const editing = !!item;
  const due = item ? item.due : defaultDue();
  const offsets = item ? [...(item.offsets || [])] : [...DEFAULT_OFFSETS];
  const page = ctx.ui.push({ onPop: () => renderList() });
  page.root.innerHTML = `
    <div class="dl-page">
      <header class="dl-page-head">
        <button class="dl-back" type="button" data-close aria-label="返回">‹</button>
        <h1>${editing ? '编辑' : '添加'}截止</h1>
      </header>
      <div class="dl-form">
        <label class="dl-field">标题
          <input id="f-title" maxlength="80" autocomplete="off" placeholder="例：第三章作业">
        </label>
        <label class="dl-field">课程（可选）
          <input id="f-course" maxlength="40" autocomplete="off" placeholder="例：高等数学">
        </label>
        <label class="dl-field">类型
          <select id="f-kind">
            <option value="homework">作业</option>
            <option value="exam">考试</option>
            <option value="other">其他</option>
          </select>
        </label>
        <label class="dl-field">截止时间
          <input id="f-due" type="datetime-local">
        </label>
        <div class="dl-field">
          <span>提醒</span>
          <div class="dl-offsets">
            ${OFFSET_CHOICES.map((o) => `
              <label class="dl-chip">
                <input type="checkbox" data-offset="${o.m}"${offsets.includes(o.m) ? ' checked' : ''}>
                <span>${o.label}</span>
              </label>`).join('')}
          </div>
          <p class="dl-hint">不勾就不提醒；提醒走系统通知，App 没开也会弹。</p>
        </div>
        <div class="dl-actions">
          <button id="f-save" class="dl-primary" type="button">保存</button>
        </div>
        ${editing ? '<button id="f-delete" class="dl-delete" type="button">删除这条</button>' : ''}
      </div>
    </div>`;

  const $ = (sel) => page.root.querySelector(sel);
  $('#f-title').value = item ? item.title : '';
  $('#f-course').value = item ? item.course : '';
  $('#f-kind').value = item ? item.kind : 'homework';
  $('#f-due').value = toLocalInput(due);

  page.root.querySelector('[data-close]').addEventListener('click', () => page.close());
  $('#f-save').addEventListener('click', async () => {
    const title = $('#f-title').value.trim();
    const course = $('#f-course').value.trim();
    const kind = $('#f-kind').value;
    const dueRaw = $('#f-due').value;
    const nextDue = dueRaw ? new Date(dueRaw).getTime() : NaN;
    const nextOffsets = Array.from(page.root.querySelectorAll('input[data-offset]:checked'))
      .map((el) => Number(el.getAttribute('data-offset')));

    if (!title) {
      toast('先写个标题');
      $('#f-title').focus();
      return;
    }
    if (!Number.isFinite(nextDue)) {
      toast('截止时间没填对');
      return;
    }

    const next = {
      id: item ? item.id : genId(),
      title: title.slice(0, 80),
      course: course.slice(0, 40),
      kind: KIND_LABEL[kind] ? kind : 'other',
      due: nextDue,
      done: item ? item.done : false,
      offsets: nextOffsets,
      source: 'manual',
      readonly: false,
      url: '',
    };
    const index = items.findIndex((it) => it.id === next.id);
    if (index >= 0) items[index] = next;
    else items.push(next);

    await persist();
    renderList();
    await syncNotifications();
    page.close();
  });

  const del = $('#f-delete');
  if (del) {
    let armed = false;
    let timer = null;
    del.addEventListener('click', async () => {
      if (!armed) {
        armed = true;
        del.textContent = '再点一次确认删除';
        del.classList.add('is-armed');
        timer = setTimeout(() => {
          armed = false;
          del.textContent = '删除这条';
          del.classList.remove('is-armed');
        }, 3000);
        return;
      }
      clearTimeout(timer);
      items = items.filter((it) => it.id !== item.id);
      await persist();
      renderList();
      await syncNotifications();
      page.close();
    });
  }
}

// ==================== 粘贴导入 ====================

function openImport() {
  const page = ctx.ui.push({ onPop: () => renderList() });
  page.root.innerHTML = `
    <div class="dl-page">
      <header class="dl-page-head">
        <button class="dl-back" type="button" data-close aria-label="返回">‹</button>
        <h1>粘贴导入</h1>
      </header>
      <div class="dl-form">
        <p class="dl-hint">每行一条，例如：<br>
          <code>高等数学 第三章作业 2026-11-20 23:59</code><br>
          <code>线性代数｜期末考试｜12月1日 09:00</code><br>
          没写时间按 23:59 算；没写年份按最近的日期推断。</p>
        <textarea id="f-paste" rows="8" placeholder="把学习通 / 雨课堂里的作业、考试列表复制到这里"></textarea>
        <div class="dl-actions">
          <button id="f-parse" type="button">解析</button>
          <button id="f-import" class="dl-primary" type="button" disabled>导入</button>
        </div>
        <div id="f-preview" class="dl-preview"></div>
      </div>
    </div>`;

  const $ = (sel) => page.root.querySelector(sel);
  const preview = $('#f-preview');
  const importBtn = $('#f-import');
  let parsed = [];

  page.root.querySelector('[data-close]').addEventListener('click', () => page.close());

  $('#f-parse').addEventListener('click', () => {
    const result = parsePaste($('#f-paste').value);
    parsed = result.items;
    importBtn.disabled = parsed.length === 0;
    importBtn.textContent = parsed.length ? '导入 ' + parsed.length + ' 条' : '导入';
    if (!parsed.length) {
      preview.innerHTML = '<p class="dl-warn-text">没识别到截止时间。每行一条，日期写成 '
        + '2026-11-20 23:59 或 11月20日 23:59。</p>'
        + (result.skipped.length
          ? '<p class="dl-hint">跳过的行：' + result.skipped.slice(0, 4).map(esc).join('；') + '</p>'
          : '');
      return;
    }
    preview.innerHTML = '<p class="dl-ok">识别到 ' + parsed.length + ' 条：</p>'
      + parsed.slice(0, 8).map((it) =>
        '<p class="dl-preview-line">'
        + '<span class="dl-badge ' + esc(it.kind) + '">' + esc(KIND_LABEL[it.kind]) + '</span> '
        + esc(it.course ? it.course + ' · ' : '') + esc(it.title)
        + ' <span class="dl-quiet">' + fmtDue(it.due) + '</span></p>').join('')
      + (parsed.length > 8 ? '<p class="dl-hint">还有 ' + (parsed.length - 8) + ' 条…</p>' : '')
      + (result.skipped.length
        ? '<p class="dl-hint">另跳过 ' + result.skipped.length + ' 行（没找到日期）</p>'
        : '');
  });

  importBtn.addEventListener('click', async () => {
    const known = new Set(items.map(keyOf));
    let added = 0;
    for (const item of parsed) {
      const key = keyOf(item);
      if (known.has(key)) continue;
      known.add(key);
      items.push(item);
      added += 1;
    }
    if (!added) {
      toast('这些条目已经在列表里了');
      return;
    }
    await persist();
    renderList();
    await syncNotifications();
    toast('已导入 ' + added + ' 条');
    page.close();
  });
}

// ==================== 已完成 ====================

function openCompleted() {
  const done = items.filter((it) => it.done).sort((a, b) => b.due - a.due);
  const page = ctx.ui.push({ onPop: () => renderList() });
  page.root.innerHTML = `
    <div class="dl-page">
      <header class="dl-page-head">
        <button class="dl-back" type="button" data-close aria-label="返回">‹</button>
        <h1>已完成 · ${done.length}</h1>
      </header>
      <div class="dl-form">
        <div id="f-done" class="dl-list"></div>
      </div>
    </div>`;

  const $ = (sel) => page.root.querySelector(sel);
  page.root.querySelector('[data-close]').addEventListener('click', () => page.close());
  const box = $('#f-done');

  if (!done.length) {
    box.innerHTML = '<p class="dl-hint">还没有标记完成的条目。在主列表点左边的圆圈就能完成一条。</p>';
    return;
  }

  for (const item of done) {
    const row = document.createElement('div');
    row.className = 'dl-item is-done';
    row.innerHTML = `
      <button class="dl-check is-on" type="button" data-act="restore" aria-label="恢复">✓</button>
      <div class="dl-body">
        <div class="dl-line">
          <span class="dl-badge ${esc(item.kind)}">${esc(KIND_LABEL[item.kind] || '其他')}</span>
          <span class="dl-title">${esc(item.title)}</span>
        </div>
        <div class="dl-meta">${item.course ? esc(item.course) + ' · ' : ''}截止 ${fmtDue(item.due)}</div>
      </div>
      <button class="dl-link" type="button" data-act="remove"${item.source === 'chaoxing' ? ' hidden' : ''}>删除</button>`;
    row.addEventListener('click', async (event) => {
      const act = event.target.closest('[data-act]');
      if (!act) return;
      if (act.getAttribute('data-act') === 'restore') {
        item.done = false;
      } else {
        items = items.filter((it) => it.id !== item.id);
      }
      await persist();
      renderList();
      await syncNotifications();
      page.close();
    });
    box.appendChild(row);
  }
}

// ==================== 提醒 ====================

async function syncNotifications() {
  let failed = false;
  const now = Date.now();
  if (chaoxing.popup) {
    try {
      const status = await ctx.permissions.status({ name: 'notification.popup' });
      if (!status || status.granted !== true) {
        chaoxing.popup = false;
        await ctx.storage.set('chaoxing.popup', false);
        renderPopup();
      }
    } catch (_) {}
  }
  // 先算出这一轮想要的排期，再差量同步：只撤不在目标里的旧键，
  // 排期过程中出错时旧提醒仍在，不会把用户已有的提醒一次清空。
  const entries = [];
  for (const item of items) {
    if (item.done || item.due <= now) continue;
    for (const offset of item.offsets || []) {
      const at = item.due - offset * 60000;
      // 刚过提醒点不久也补一条（到点前一刻才打开 App 的情况）；再早就不打扰。
      if (at <= now - 5 * 60000) continue;
      const key = 'dl:' + item.id + ':' + offset;
      entries.push({
        key,
        title: '还有 ' + offsetLabel(offset) + '：' + clip(item.title, 60),
        body: (item.course ? item.course + ' · ' : '') + '截止 ' + fmtDue(item.due),
        // 接口只接受未来时间：已经过了提醒点就尽快补发
        at: at > now + 30000 ? at : now + 30000,
        popup: chaoxing.popup,
      });
    }
  }
  const wanted = new Set(entries.map((e) => e.key));
  const previous = new Set(scheduledKeys);
  // 只撤自己排过的键，避免误伤同一条拓展下别处排的通知。
  for (const key of previous) {
    if (wanted.has(key)) continue;
    try {
      await ctx.notify.cancel(key);
    } catch (_) {}
  }
  const nextKeys = [];
  for (const entry of entries) {
    try {
      await ctx.notify.schedule({
        key: entry.key,
        title: entry.title,
        body: entry.body,
        at: entry.at,
        popup: entry.popup,
      });
      nextKeys.push(entry.key);
    } catch (e) {
      failed = true;
      // 旧排期还在：保留 key，下一轮继续尝试重排。
      if (previous.has(entry.key)) nextKeys.push(entry.key);
    }
  }
  scheduledKeys = [...new Set(nextKeys)];
  try {
    await ctx.storage.set('notifiedKeys', scheduledKeys);
  } catch (_) {}
  setWarn(failed ? '提醒没能排上：请确认 App 已允许通知，再到系统设置里打开后重新进入本页。' : '');
}

function setWarn(text) {
  notifyWarn = text || '';
  renderWarn();
}

function renderWarn() {
  if (!warnEl) return;
  const parts = [];
  if (chaoxing.error) parts.push('学习通同步失败：' + chaoxing.error + '（已有条目已保留）');
  if (notifyWarn) parts.push(notifyWarn);
  const text = parts.join(' ');
  warnEl.textContent = text;
  warnEl.classList.toggle('hidden', !text);
}

function offsetLabel(minutes) {
  const choice = OFFSET_CHOICES.find((o) => o.m === minutes);
  if (choice) return choice.label.replace('提前 ', '');
  if (minutes % 10080 === 0) return (minutes / 10080) + ' 周';
  if (minutes % 1440 === 0) return (minutes / 1440) + ' 天';
  if (minutes % 60 === 0) return (minutes / 60) + ' 小时';
  return minutes + ' 分钟';
}

/** 打开页面时弹一次：逾期和 24 小时内到期的先提醒，不打扰时就点「知道了」。 */
function maybePopup() {
  if (popupShown || !rootEl || !rootEl.isConnected || ctx.ui.depth > 0) return;
  const now = Date.now();
  const overdue = items.filter((it) => !it.done && it.due < now).sort((a, b) => a.due - b.due);
  const soon = items.filter((it) => !it.done && it.due >= now && it.due - now <= 86400000)
    .sort((a, b) => a.due - b.due);
  if (!overdue.length && !soon.length) return;
  popupShown = true;

  const rows = [...overdue.slice(0, 3), ...soon.slice(0, 4)].slice(0, 5);
  const title = overdue.length && soon.length
    ? overdue.length + ' 项已逾期，' + soon.length + ' 项 24 小时内截止'
    : overdue.length
      ? overdue.length + ' 项已逾期'
      : soon.length + ' 项 24 小时内截止';

  const box = document.createElement('div');
  box.className = 'dl-modal';
  box.innerHTML = `
    <div class="dl-modal-card">
      <h2>${esc(title)}</h2>
      <ul>${rows.map((it) => `
        <li>
          <span class="dl-badge ${esc(it.kind)}">${esc(KIND_LABEL[it.kind] || '其他')}</span>
          <span class="dl-modal-name">${esc(it.title)}</span>
          <span class="dl-quiet">${remainText(it.due, now)}</span>
        </li>`).join('')}</ul>
      <button class="dl-primary" type="button">知道了</button>
    </div>`;
  rootEl.appendChild(box);
  const close = () => box.remove();
  box.querySelector('button').addEventListener('click', close);
  box.addEventListener('click', (event) => {
    if (event.target === box) close();
  });
}

// ==================== 解析 ====================

const RE_FULL_DATE = /(20\d{2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/;
const RE_MONTH_DAY = /(\d{1,2})\s*月\s*(\d{1,2})\s*日/;
const RE_TIME = /(\d{1,2})\s*[:时点]\s*(\d{1,2})?/;
const RE_LEADING = /^(?:作业|考试|测验|截止时间|截止日期|截止|ddl|due)\s*[:：\-]?\s*/i;
const RE_TRAILING = /\s*(?:截止时间|截止日期|截止|ddl)\s*[:：]?\s*$/i;
const RE_DATE_CELL = new RegExp(
  '^\\s*(?:' + RE_FULL_DATE.source + '|' + RE_MONTH_DAY.source + ')'
  + '(?:\\s+\\d{1,2}\\s*[:时点]\\s*\\d{1,2}?)?\\s*$');

function parsePaste(text) {
  const now = new Date();
  const out = [];
  const skipped = [];
  const seen = new Set();
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    const item = parseLine(line, now);
    if (!item) {
      skipped.push(line.trim());
      continue;
    }
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return { items: out, skipped };
}

function parseLine(rawLine, now) {
  const raw = normalize(rawLine).trim();
  if (!raw) return null;

  const full = RE_FULL_DATE.exec(raw);
  const monthDay = full ? null : RE_MONTH_DAY.exec(raw);
  if (!full && !monthDay) return null;

  const matched = full || monthDay;
  const year = full ? Number(full[1]) : 0;
  const month = Number(full ? full[2] : monthDay[1]);
  const day = Number(full ? full[3] : monthDay[2]);
  const dateText = matched[0];

  const after = raw.slice(matched.index + dateText.length);
  let hour = 23;
  let minute = 59;
  let timeText = '';
  const time = RE_TIME.exec(after);
  if (time && time.index <= 12) {
    hour = Number(time[1]);
    minute = time[2] ? Number(time[2]) : 0;
    if (hour > 23 || minute > 59) return null;
    timeText = time[0];
  }

  let due;
  if (year) {
    due = new Date(year, month - 1, day, hour, minute, 0, 0);
  } else {
    due = new Date(now.getFullYear(), month - 1, day, hour, minute, 0, 0);
    // 没写年份：过去超过 45 天的按明年算
    if (due.getTime() < now.getTime() - 45 * 86400000) {
      due = new Date(now.getFullYear() + 1, month - 1, day, hour, minute, 0, 0);
    }
  }
  if (!Number.isFinite(due.getTime()) || due.getMonth() !== month - 1 || due.getDate() !== day) {
    return null;
  }

  const kind = detectKind(raw);
  const cells = raw.split('\t').map((cell) => cell.trim()).filter(Boolean);
  let course = '';
  let title = '';

  // 表格粘贴：单独的日期列 ⇒ 左边是课程、右边是标题
  const dateCell = cells.findIndex((cell) => RE_DATE_CELL.test(cell));
  if (dateCell >= 0 && cells.length >= 2) {
    const rest = cells.filter((_, index) => index !== dateCell);
    if (rest.length >= 2) {
      course = rest[0];
      title = rest.slice(1).join(' ');
    } else {
      title = rest[0] || '';
    }
  }

  if (!title) {
    let label = raw.replace(dateText, ' ');
    if (timeText) label = label.replace(timeText, ' ');
    // ISO 写法里日期和时间之间那个 T 也去掉
    label = label.replace(/(^|\s)[Tt](?=\s|$)/g, ' ');
    label = label.replace(/\s+/g, ' ').trim();

    // 只有剥掉标签后还剩内容才剥，别把「考试」这种整行就一个词剥成空
    const withoutLeading = label.replace(RE_LEADING, '').trim();
    if (withoutLeading) label = withoutLeading;
    const withoutTrailing = label.replace(RE_TRAILING, '').trim();
    if (withoutTrailing) label = withoutTrailing;

    const parts = label.split(/\s*(?:[|｜·•]|\s-\s)\s*/).map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2) {
      course = parts[0];
      title = parts.slice(1).join(' ');
    } else {
      title = parts[0] || label;
    }
  }

  title = title.replace(/^[\s:：,，、.。;\-|｜]+|[\s:：,，、.。;\-|｜]+$/g, '');
  course = course.replace(/^[\s:：,，、.。;\-|｜]+|[\s:：,，、.。;\-|｜]+$/g, '');
  if (!title) title = course || '未命名';

  return {
    id: genId(),
    title: title.slice(0, 80),
    course: course.slice(0, 40),
    kind,
    due: due.getTime(),
    done: false,
    offsets: [...DEFAULT_OFFSETS],
  };
}

function detectKind(line) {
  if (/(考试|期末|期中|补考|机考|考核|测评)/.test(line)) return 'exam';
  if (/(作业|实验|报告|论文|作文|写作|测验|习题)/.test(line)) return 'homework';
  return 'other';
}

function normalize(text) {
  return String(text)
    .replace(/\r/g, '')
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[：]/g, ':')
    .replace(/[／]/g, '/')
    .replace(/[．]/g, '.')
    .replace(/[－—–]/g, '-')
    .replace(/\u3000/g, ' ');
}

// ==================== 存储 / 杂项 ====================

async function loadInventory() {
  try {
    const raw = await ctx.storage.get(STORE_KEY);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((it) => it && Number(it.due) > 0)
      .map((it) => ({
        id: typeof it.id === 'string' && it.id ? it.id : genId(),
        title: String(it.title || '未命名').slice(0, 80),
        course: String(it.course || '').slice(0, 40),
        kind: KIND_LABEL[it.kind] ? it.kind : 'other',
        due: Number(it.due),
        done: !!it.done,
        offsets: Array.isArray(it.offsets)
          ? it.offsets.map(Number).filter((n) => n > 0)
          : [...DEFAULT_OFFSETS],
        source: it.source === 'chaoxing' ? 'chaoxing' : 'manual',
        readonly: it.source === 'chaoxing',
        url: String(it.url || ''),
      }));
  } catch (e) {
    return [];
  }
}

function persist() {
  return ctx.storage.set(STORE_KEY, items);
}

function keyOf(item) {
  return item.title + '|' + item.due + '|' + item.course;
}

function genId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function fmtDue(ms) {
  const d = new Date(ms);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  const date = (sameYear ? '' : d.getFullYear() + '-') + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  return date + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function toLocalInput(ms) {
  const d = new Date(ms);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
    + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function defaultDue() {
  const d = new Date(Date.now() + 2 * 3600000);
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

function remainText(due, now) {
  const diff = due - (now || Date.now());
  const abs = Math.abs(diff);
  const days = Math.floor(abs / 86400000);
  const hours = Math.floor((abs % 86400000) / 3600000);
  const minutes = Math.floor((abs % 3600000) / 60000);
  let span;
  if (days > 0) span = hours > 0 ? days + ' 天 ' + hours + ' 小时' : days + ' 天';
  else if (hours > 0) span = minutes > 0 ? hours + ' 小时 ' + minutes + ' 分' : hours + ' 小时';
  else span = Math.max(1, minutes) + ' 分钟';
  return diff >= 0 ? '剩 ' + span : '已逾期 ' + span;
}

function clip(text, max) {
  const s = String(text || '');
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function esc(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
