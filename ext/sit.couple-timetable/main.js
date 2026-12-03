// 情侣课表：Cordis 拓展（市场条目 sit.couple-timetable）。
//
// 数据只来自宿主注入的服务：ctx.couple（配对 / 同步）、ctx.timetable（本机课表与
// 考试日程）、ctx.scan（相机扫码）和 ctx.ui.qr（二维码 SVG）。CSP 禁网，页面不发
// 任何网络请求。
//
// 界面与 App 原生课表同一套几何：节次轴（节次号 + 上课时间）、上午 / 下午 / 晚上
// 色带、11:55 午休分隔、课程按课名哈希取色；每张卡片按真实像素决定放几行字
// （课名 → 教室号 → 时间 → 楼名 → 教师），放不下就不放，不再出现文字叠在一起。
// 点课程 / 考试打开详情，不再是转瞬即逝的 toast。

const CODE_RE = /^[23456789A-HJ-NP-Z]{6}$/;
const DAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const DAY_SHORT = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const SLOT_COUNT = 11;
const INVITE_POLL_MS = 3000;
const STATUS_POLL_MS = 20000;

// 与 packages/plugin_timetable/assets/config.json 的默认值一致：
// 左侧节次轴宽 / 单节高 / 时段色带高 / 午休 / 晚饭空档 / 表头。
const AXIS_W = 30;
const SLOT_H = 56;
const BAND_H = 20;
const NOON_H = 12;
const GAP_H = 48;
const HEAD_H = 44;
const MIN_BLOCK_H = 26;

const DEFAULT_STARTS = ['08:20', '09:10', '10:15', '11:05', '13:00', '13:50', '14:55', '15:45', '18:00', '18:50', '19:40'];
const DEFAULT_ENDS = ['09:05', '09:55', '11:00', '11:50', '13:45', '14:35', '15:40', '16:30', '18:45', '19:35', '20:25'];

// 与原生 courseBlockColor 同一组色相（蓝紫 / 青绿 / 橙 / 绿 / 粉）。
const COURSE_HUES = [258, 174, 25, 145, 335];

let ctx = null;
let S = null;

// ==================== 小工具 ====================

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function pad2(value) {
  return value < 10 ? '0' + value : String(value);
}

function num(value, fallback) {
  const n = Number(value);
  return isFinite(n) ? n : fallback;
}

function isoOfDate(d) {
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

function todayIso() {
  return isoOfDate(new Date());
}

function parseIso(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value == null ? '' : value));
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return isNaN(d.getTime()) ? null : d;
}

function addDays(d, n) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() + n);
  return x;
}

function dayDiff(a, b) {
  const x = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
  const y = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((x - y) / 86400000);
}

function weekdayIndex(d) {
  return (d.getDay() + 6) % 7;
}

function mondayOf(d) {
  return addDays(d, -weekdayIndex(d));
}

function minutesOf(hhmm) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm == null ? '' : hhmm));
  return m ? Number(m[1]) * 60 + Number(m[2]) : -1;
}

function nowRoundedHHMM() {
  const now = new Date();
  const total = Math.min(23 * 60 + 55, Math.ceil((now.getHours() * 60 + now.getMinutes()) / 5) * 5);
  return pad2(Math.floor(total / 60)) + ':' + pad2(total % 60);
}

function firstChar(text) {
  const chars = Array.from(String(text == null ? '' : text).trim());
  return chars.length ? chars[0] : 'TA';
}

function normalizeCode(raw) {
  return String(raw == null ? '' : raw).toUpperCase().replace(/[\s\-]/g, '');
}

function cleanCodeInput(raw) {
  return String(raw == null ? '' : raw).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

function extractCode(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return null;
  const direct = normalizeCode(text);
  if (CODE_RE.test(direct)) return direct;
  try {
    const url = new URL(text);
    const fromQuery = url.searchParams.get('code');
    if (fromQuery) {
      const code = normalizeCode(fromQuery);
      if (CODE_RE.test(code)) return code;
    }
  } catch (_) {}
  const match = text.toUpperCase().match(/(?:^|[^A-Z0-9])([23456789A-HJ-NP-Z]{6})(?:[^A-Z0-9]|$)/);
  return match ? match[1] : null;
}

function humanError(error) {
  const raw = String((error && error.message) || error || '').trim();
  if (!raw) return '操作失败，请稍后重试。';
  if (/配对码格式/.test(raw)) {
    return '配对码是 6 位大写字母或数字（不含 0、1、I、O）。';
  }
  if (/没找到这个配对码|配对码无效|找不到.*配对码/.test(raw)) {
    return '没找到这个配对码：确认两台手机连的是同一个 Wi-Fi / 热点，且路由器没有开启设备隔离。';
  }
  if (/连不上对方|连接失败|refused|HTTP 403/i.test(raw)) {
    return '连不上对方：确认两台手机在同一个 Wi-Fi / 热点下，并允许 App 访问局域网。';
  }
  if (/局域网|Wi-Fi|热点/.test(raw)) {
    return raw;
  }
  if (/相机|摄像头|camera|权限/.test(raw)) {
    return '没有相机权限，可以改为手动输入配对码。';
  }
  if (/超时|timeout|Socket|network|连接/i.test(raw)) {
    return '连接超时：确认两台手机在同一个 Wi-Fi / 热点下，再试一次。';
  }
  return raw;
}

function toMs(value) {
  if (typeof value === 'number' && isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return 0;
    if (/^\d+$/.test(text)) {
      const n = Number(text);
      return n < 1e12 ? n * 1000 : n;
    }
    const parsed = Date.parse(text);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

function fmtUpdated(value) {
  const time = toMs(value);
  if (!time) return '还没同步';
  const diff = Date.now() - time;
  if (diff <= 0 || diff < 60e3) return '刚刚更新';
  if (diff < 3600e3) return Math.floor(diff / 60e3) + ' 分钟前更新';
  if (diff < 86400e3) return Math.floor(diff / 3600e3) + ' 小时前更新';
  const date = new Date(time);
  return (date.getMonth() + 1) + ' 月 ' + date.getDate() + ' 日更新';
}

function fmtCountdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return pad2(Math.floor(total / 60)) + ':' + pad2(total % 60);
}

// ==================== 网格几何（与原生一致）====================

function rowY(slot) {
  if (slot <= 3) return BAND_H + slot * SLOT_H;
  if (slot <= 7) return BAND_H + 4 * SLOT_H + NOON_H + BAND_H + (slot - 4) * SLOT_H;
  return BAND_H + 4 * SLOT_H + NOON_H + BAND_H + 4 * SLOT_H + GAP_H + BAND_H + (slot - 8) * SLOT_H;
}

const GRID_H = rowY(10) + SLOT_H;

function yOfMinute(minute, starts, ends) {
  for (let s = 0; s < SLOT_COUNT; s++) {
    const st = minutesOf(starts[s]);
    const en = minutesOf(ends[s]);
    if (st < 0 || en < 0) continue;
    if (minute <= st) return rowY(s);
    if (minute <= en) return rowY(s) + ((minute - st) / (en - st)) * SLOT_H;
    if (s < SLOT_COUNT - 1) {
      const next = minutesOf(starts[s + 1]);
      if (next > en && minute < next) {
        const segTop = rowY(s) + SLOT_H;
        const segBottom = rowY(s + 1);
        return segTop + ((minute - en) / (next - en)) * (segBottom - segTop);
      }
    }
  }
  return rowY(SLOT_COUNT - 1) + SLOT_H;
}

function hueOf(name) {
  let h = 0;
  const text = String(name || '');
  for (let i = 0; i < text.length; i++) {
    h = (h * 31 + text.charCodeAt(i)) % 100000;
  }
  return COURSE_HUES[h % COURSE_HUES.length];
}

// 地点拆成「楼名 + 教室号」：「第二教学楼 A301」→（第二教学楼, A301）。
function splitPlace(place) {
  const p = String(place || '').trim();
  if (!p) return ['', ''];
  const re = /[A-Za-z]*\d[A-Za-z0-9-]*/g;
  let last = null;
  let match;
  while ((match = re.exec(p))) last = match;
  if (!last) return [p, ''];
  const code = last[0];
  if (code.length < 2 && !/[A-Za-z]/.test(code)) return [p, ''];
  const prefix = p.slice(0, last.index).replace(/[\s·,，、/|-]+$/, '').trim();
  return [prefix, code];
}

// ==================== 状态 ====================

function createState() {
  return {
    alive: true,
    ready: false,
    loading: true,
    paired: false,
    partnerName: '',
    partnerSnap: null,
    partnerUpdatedAt: '',
    mine: null,
    invite: null,
    busy: '',
    banner: '',
    bannerKind: '',
    retry: null,
    view: 'mine',
    weekOffset: 0,
    joinInput: '',
    pollTimer: null,
    pollMs: 0,
    tickTimer: null,
    refreshing: false,
    pairedLoading: false,
    expiredCode: '',
    disposers: [],
    page: null,
    body: null,
    sub: null,
    blocks: [],
  };
}

function signature() {
  return [
    S.ready ? 1 : 0,
    S.paired ? 1 : 0,
    S.partnerName,
    S.partnerSnap ? 1 : 0,
    String(S.partnerUpdatedAt || ''),
    S.invite ? S.invite.code : '',
    S.banner || '',
  ].join('\u0001');
}

// ==================== 学期 / 周 / 日期对齐 ====================

function semesterOf() {
  if (S.mine && S.mine.semester) return S.mine.semester;
  if (S.partnerSnap && S.partnerSnap.semester) return S.partnerSnap.semester;
  return null;
}

function weekCount() {
  const sem = semesterOf();
  const value = sem ? Number(sem.weekCount) : 0;
  return isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** 我当前所在的周（1 起）：优先按学期起点和今天算，算不出再用宿主给的 week。 */
function baseWeek() {
  const sem = semesterOf();
  if (!sem) return 1;
  const start = parseIso(sem.startDate);
  const today = parseIso((S.mine && S.mine.today) || todayIso());
  if (start && today) {
    const w = Math.floor(dayDiff(today, start) / 7) + 1;
    const total = weekCount();
    if (w >= 1 && (!total || w <= total)) return w;
    // 假期里今天可能落在学期外：显示最近的边界周，而不是跳回第 1 周。
    if (total && w > total) return total;
    if (w < 1) return 1;
  }
  const declared = Number(sem.week);
  return isFinite(declared) && declared > 0 ? Math.floor(declared) : 1;
}

function targetWeek() {
  const total = weekCount();
  let week = baseWeek() + (Number(S.weekOffset) || 0);
  if (week < 1) week = 1;
  if (total && week > total) week = total;
  return week;
}

/** 某一周周一：以我的学期起点为准（没有则用 TA 的）。 */
function weekMonday(week) {
  const sem = semesterOf();
  const start = parseIso(sem && sem.startDate);
  if (!start) return null;
  return addDays(start, (week - 1) * 7);
}

function weekMondayFor(snapshot, week) {
  const start = parseIso(snapshot && snapshot.semester && snapshot.semester.startDate);
  if (!start) return null;
  return addDays(start, (week - 1) * 7);
}

/** 同一自然周里，这个人的课表算第几周（按各自的学期起点对齐，而不是硬套周号）。 */
function personWeek(snapshot, week) {
  if (!snapshot) return 0;
  const sem = snapshot.semester || {};
  const start = parseIso(sem.startDate);
  const monday = weekMonday(week);
  if (start && monday) {
    const w = Math.floor(dayDiff(monday, start) / 7) + 1;
    const total = Number(sem.weekCount) || 0;
    if (w >= 1 && (!total || w <= total)) return w;
    return 0;
  }
  const declared = Number(sem.week);
  if (isFinite(declared) && declared > 0) return Math.floor(declared);
  return week;
}

function slotsOf(snapshot) {
  const source = (snapshot && snapshot.slots) || {};
  const starts = Array.isArray(source.starts) && source.starts.length === SLOT_COUNT ? source.starts : DEFAULT_STARTS;
  const ends = Array.isArray(source.ends) && source.ends.length === SLOT_COUNT ? source.ends : DEFAULT_ENDS;
  return { starts, ends };
}

// ==================== 课表计算 ====================

function coversWeek(course, week) {
  const from = num(course.weekStart, 1) > 0 ? num(course.weekStart, 1) : 1;
  const to = num(course.weekEnd, 0) > 0 ? num(course.weekEnd, 0) : 999;
  if (week < from || week > to) return false;
  const type = String(course.weekType || 'all').toLowerCase();
  if (type === 'odd' && week % 2 === 0) return false;
  if (type === 'even' && week % 2 === 1) return false;
  return true;
}

function coursesOf(snapshot, week) {
  if (!snapshot || !week || !Array.isArray(snapshot.courses)) return [];
  const out = [];
  for (const raw of snapshot.courses) {
    if (!raw) continue;
    const name = String(raw.name || '').trim();
    if (!name) continue;
    const day = Math.floor(num(raw.day, -1));
    if (!(day >= 0 && day < 7)) continue;
    if (!coversWeek(raw, week)) continue;
    let start = Math.floor(num(raw.slotStart, 0));
    let end = Math.floor(num(raw.slotEnd, start));
    start = Math.max(0, Math.min(SLOT_COUNT - 1, start));
    end = Math.max(start, Math.min(SLOT_COUNT - 1, end));
    out.push({
      name: name,
      place: String(raw.place || '').trim(),
      teachers: String(raw.teachers || '').trim(),
      code: String(raw.code || '').trim(),
      clazz: String(raw.clazz || '').trim(),
      day: day,
      slotStart: start,
      slotEnd: end,
      hue: hueOf(name),
    });
  }
  out.sort((a, b) => a.slotStart - b.slotStart || a.slotEnd - b.slotEnd);
  return out;
}

function overlapsAny(course, list) {
  return list.some((other) => other.day === course.day &&
    other.slotStart <= course.slotEnd && other.slotEnd >= course.slotStart);
}

// ==================== 日程 / 考试 ====================

/** 日程在「这一周的哪一列」是否发生；返回当天时刻或 null。 */
function occurrenceOf(snapshot, event, dayIndex, date) {
  const repeat = String(event.repeat || '').trim();
  const repeating = !!repeat && repeat !== 'none';
  if (!repeating) {
    return date && isoOfDate(date) === String(event.date || '') ?
      { start: event.start, end: event.end } : null;
  }
  const segments = Array.isArray(event.segments) && event.segments.length ? event.segments : null;
  if (repeat === 'custom' || segments) {
    const semesterStart = parseIso(snapshot && snapshot.semester && snapshot.semester.startDate);
    const list = segments || [{
      weekdays: [Math.floor(num(event.day, 0))],
      start: event.start,
      end: event.end,
      parity: 'all',
      from: event.repeatStart,
      to: event.repeatEnd,
    }];
    for (const seg of list) {
      const weekdays = (Array.isArray(seg.weekdays) ? seg.weekdays : []).map((w) => Math.floor(num(w, -1)));
      if (weekdays.length && weekdays.indexOf(dayIndex) < 0) continue;
      if (date) {
        const from = parseIso(seg.from);
        const to = parseIso(seg.to);
        if (from && date < from) continue;
        if (to && date > to) continue;
      }
      const parity = String(seg.parity || 'all');
      if (parity !== 'all') {
        const anchor = parseIso(seg.from) || semesterStart;
        if (!anchor || !date) continue;
        const odd = Math.floor(dayDiff(mondayOf(date), mondayOf(anchor)) / 7) % 2 === 0;
        if (parity === 'odd' ? !odd : odd) continue;
      }
      return { start: seg.start || event.start, end: seg.end || event.end };
    }
    return null;
  }
  if (!date) {
    // 没设学期起点：判不出日期，只有每周还能按星期几显示。
    if (repeat === 'monthly') return null;
    return Math.floor(num(event.day, 0)) === dayIndex ?
      { start: event.start, end: event.end } : null;
  }
  const anchor = parseIso(event.repeatStart) ||
    parseIso(snapshot && snapshot.semester && snapshot.semester.startDate);
  const from = parseIso(event.repeatStart);
  const to = parseIso(event.repeatEnd);
  if (from && date < from) return null;
  if (to && date > to) return null;
  const wd = weekdayIndex(date);
  if (repeat === 'weekly') {
    return wd === Math.floor(num(event.day, 0)) ? { start: event.start, end: event.end } : null;
  }
  if (repeat === 'biweekly') {
    if (wd !== Math.floor(num(event.day, 0)) || !anchor) return null;
    const odd = Math.floor(dayDiff(mondayOf(date), mondayOf(anchor)) / 7) % 2 === 0;
    return odd ? { start: event.start, end: event.end } : null;
  }
  if (repeat === 'monthly') {
    if (!anchor) return null;
    const lastDay = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
    const want = Math.min(anchor.getDate(), lastDay);
    return date.getDate() === want ? { start: event.start, end: event.end } : null;
  }
  return null;
}

function eventsForWeek(snapshot, week) {
  const out = [];
  if (!snapshot || !week || !Array.isArray(snapshot.events)) return out;
  const monday = weekMondayFor(snapshot, week);
  for (const event of snapshot.events) {
    if (!event || !String(event.name || '').trim()) continue;
    for (let d = 0; d < 7; d++) {
      const date = monday ? addDays(monday, d) : null;
      const hit = occurrenceOf(snapshot, event, d, date);
      if (!hit) continue;
      out.push({
        name: String(event.name || '').trim(),
        place: String(event.place || '').trim(),
        seat: String(event.seat || '').trim(),
        note: String(event.note || '').trim(),
        kind: String(event.kind || ''),
        day: d,
        date: date ? isoOfDate(date) : String(event.date || ''),
        start: String(hit.start || ''),
        end: String(hit.end || ''),
      });
    }
  }
  return out;
}

function isPastOn(date, hhmm) {
  const minute = minutesOf(hhmm);
  if (minute < 0) return false;
  const at = new Date(date.getFullYear(), date.getMonth(), date.getDate(),
    Math.floor(minute / 60), minute % 60);
  return at.getTime() < Date.now();
}

function nextOccurrenceOf(snapshot, event, fromDate, days) {
  const base = new Date(fromDate.getFullYear(), fromDate.getMonth(), fromDate.getDate());
  for (let i = 0; i <= days; i++) {
    const date = addDays(base, i);
    const hit = occurrenceOf(snapshot, event, weekdayIndex(date), date);
    if (hit) return { date: isoOfDate(date), start: hit.start, end: hit.end };
  }
  return null;
}

// ==================== 邀请码 ====================

function inviteDeadline(invite) {
  const at = toMs(invite && invite.expires_at);
  if (at > Date.now()) return at;
  const seconds = Number(invite && invite.expires_in);
  if (isFinite(seconds) && seconds > 0) return Date.now() + seconds * 1000;
  return Date.now() + 5 * 60 * 1000;
}

function adoptInvite(invite, options) {
  const force = !!(options && options.force);
  const code = normalizeCode(invite && invite.code);
  if (!CODE_RE.test(code)) return false;
  const deadline = inviteDeadline(invite);
  if (code === S.expiredCode) {
    const serverExpiry = toMs(invite && invite.expires_at);
    if (!(serverExpiry > Date.now())) return false;
    S.expiredCode = '';
  }
  if (S.invite && S.invite.code === code && !force) {
    if (!S.invite.deepLink && invite && invite.deep_link) {
      S.invite.deepLink = String(invite.deep_link);
    }
    if (S.invite.deadline <= Date.now()) return false;
    ensureTicker();
    return true;
  }
  if (deadline <= Date.now()) return false;
  S.invite = {
    code: code,
    deadline: deadline,
    deepLink: String((invite && invite.deep_link) || ('antisit://couple?code=' + code)),
  };
  ensureTicker();
  return true;
}

function inviteTimerText() {
  if (!S.invite) return '';
  const left = S.invite.deadline - Date.now();
  return left > 0 ? '有效期剩余 ' + fmtCountdown(left) : '配对码已过期';
}

function ensureTicker() {
  if (S.tickTimer) {
    tickInvite();
    return;
  }
  S.tickTimer = setInterval(tickInvite, 1000);
  tickInvite();
}

function stopTicker() {
  if (S.tickTimer) {
    clearInterval(S.tickTimer);
    S.tickTimer = null;
  }
}

function tickInvite() {
  if (!S || !S.alive) return;
  if (!S.invite) {
    stopTicker();
    return;
  }
  const left = S.invite.deadline - Date.now();
  const node = S.body ? S.body.querySelector('[data-ref="invite-timer"]') : null;
  if (node) {
    node.textContent = left > 0 ? '有效期剩余 ' + fmtCountdown(left) : '配对码已过期';
  }
  if (left > 0) return;
  const expired = S.invite.code;
  S.expiredCode = expired;
  S.invite = null;
  stopTicker();
  if (!S.paired) {
    ensurePoll(STATUS_POLL_MS);
    render();
    if (ctx && ctx.ui) ctx.ui.toast('配对码已过期，请重新生成');
  }
}

function ensurePoll(ms) {
  if (!S || !S.alive) return;
  if (S.pollTimer && S.pollMs === ms) return;
  if (S.pollTimer) clearInterval(S.pollTimer);
  S.pollMs = ms;
  S.pollTimer = setInterval(function () {
    refreshStatus({ silent: true });
  }, ms);
}

// ==================== 渲染 ====================

function subtitleText() {
  if (!S.ready) return S.banner ? '暂时读不到配对状态' : '正在读取配对状态';
  if (S.paired) return S.partnerName ? '已和 ' + S.partnerName + ' 配对' : '已配对';
  if (S.invite) return '正在等待对方加入';
  return '未配对';
}

function render() {
  if (!S || !S.alive || !S.page) return;
  S.sub.textContent = subtitleText();
  const refreshBtn = S.page.querySelector('[data-act="refresh"]');
  if (refreshBtn) refreshBtn.hidden = !S.ready || !S.paired;

  S.blocks = [];
  let html = '';
  if (S.banner) html += bannerHtml();
  if (!S.ready) {
    if (!S.banner && S.loading) {
      html += loadingHtml();
    } else {
      html += '<div class="ct-note ct-note--center">暂时读不到配对状态，' +
        (S.banner ? '点上方「重试」再试一次。'
          : '<button type="button" class="ct-link" data-act="retry">重试</button>') +
        '</div>';
    }
  } else if (!S.paired) {
    html += unpairedHtml();
  } else {
    html += pairedHtml();
  }

  S.body.innerHTML = html;
  fitAllBlocks();
  if (S.ready && S.paired) mountSegmented();
  if (S.ready && !S.paired && S.invite) mountQr();
}

function bannerHtml() {
  return '<div class="ct-banner" role="alert">' +
    '<div class="ct-banner-text">' + esc(S.banner) + '</div>' +
    (S.retry ? '<button type="button" class="ct-banner-btn" data-act="retry">重试</button>' : '') +
    '<button type="button" class="ct-banner-btn ct-banner-close" data-act="dismiss-banner" aria-label="关闭提示">×</button>' +
    '</div>';
}

function loadingHtml() {
  return '<div class="ct-loading"><span class="au-spinner"></span><span>正在读取配对状态</span></div>';
}

function unpairedHtml() {
  const busy = !!S.busy;
  const code = cleanCodeInput(S.joinInput);
  const codeOk = CODE_RE.test(code);
  return '<section class="au-card ct-hero">' +
    '<div class="ct-hero-title">把两个人的课表放在一起</div>' +
    '<div class="ct-hero-desc">两台手机连同一个 Wi-Fi / 热点，生成配对码让 TA 扫码，或输入 TA 的配对码。配对后互看课表与考试安排，自动找出双方都没课的时段；课表只在两台手机之间传输。</div>' +
    '<div class="ct-hero-actions">' +
      '<button type="button" class="au-btn au-btn--primary au-btn--block" data-act="invite"' +
        (busy ? ' disabled' : '') + '>' +
        (S.busy === 'invite' ? '正在生成…' : (S.invite ? '重新生成配对码' : '生成配对码')) +
      '</button>' +
      '<button type="button" class="au-btn au-btn--soft au-btn--block" data-act="scan"' +
        (busy ? ' disabled' : '') + '>' +
        (S.busy === 'scan' ? '正在打开相机…' : '扫码配对') +
      '</button>' +
    '</div>' +
    '</section>' +
    (S.invite ? inviteHtml() : '') +
    '<section class="au-card ct-manual">' +
      '<div class="au-card-title">手动输入配对码</div>' +
      '<div class="ct-join">' +
        '<input class="au-input ct-code-input" data-ref="code" type="text" inputmode="text" ' +
          'autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="6" ' +
          'placeholder="6 位配对码" value="' + esc(code) + '">' +
        '<button type="button" class="au-btn au-btn--primary ct-join-btn" data-act="join"' +
          (busy || !codeOk ? ' disabled' : '') + '>' +
          (S.busy === 'join' ? '加入中…' : '加入') +
        '</button>' +
      '</div>' +
      '<div class="au-hint">不区分大小写；粘贴时会自动去掉空格和横线。</div>' +
    '</section>';
}

function inviteHtml() {
  return '<section class="au-card ct-invite">' +
    '<div class="ct-invite-head">' +
      '<div class="au-card-title">配对码</div>' +
      '<button type="button" class="ct-link" data-act="invite"' +
        (S.busy ? ' disabled' : '') + '>换个码</button>' +
    '</div>' +
    '<div class="ct-invite-code" data-ref="invite-code">' + esc(S.invite.code) + '</div>' +
    '<div class="ct-invite-timer" data-ref="invite-timer">' + inviteTimerText() + '</div>' +
    '<div class="ct-qr" data-ref="qr"></div>' +
    '<div class="ct-invite-tip">让 TA 打开「情侣课表」扫这个码</div>' +
    '<div class="ct-invite-links">' +
      '<button type="button" class="ct-link" data-act="copy-link">复制配对链接</button>' +
    '</div>' +
    '</section>';
}

function pairedHtml() {
  const week = targetWeek();
  const data = buildWeekData(week);
  const name = S.partnerName || 'TA';
  const blocks = [];
  const board = buildBoardHtml(data, blocks);
  const examStrip = buildExamStrip(blocks);
  const freeCard = buildFreeCard(data);
  S.blocks = blocks;

  return '<section class="au-card ct-partner">' +
    '<div class="ct-partner-avatar" aria-hidden="true">' + esc(firstChar(name)) + '</div>' +
    '<div class="ct-partner-main">' +
      '<div class="ct-partner-title">和 ' + esc(name) + ' 配对中</div>' +
      '<div class="ct-partner-sub">' + esc(partnerSubText()) + '</div>' +
    '</div>' +
    '<div class="ct-partner-actions">' +
      '<button type="button" class="au-btn au-btn--sm au-btn--soft" data-act="refresh"' +
        (S.busy ? ' disabled' : '') + '>' +
        (S.busy === 'refresh' ? '刷新中…' : '刷新') +
      '</button>' +
      '<button type="button" class="au-btn au-btn--sm au-btn--danger" data-act="leave"' +
        (S.busy ? ' disabled' : '') + '>解除</button>' +
    '</div>' +
    '</section>' +
    weekCardHtml(week, data) +
    board +
    examStrip +
    freeCard;
}

function partnerSubText() {
  if (!S.partnerSnap) return 'TA 打开情侣课表后会自动同步';
  const when = fmtUpdated(S.partnerUpdatedAt);
  return when === '还没同步' ? 'TA 的课表已同步' : 'TA 的课表 · ' + when;
}

function buildWeekData(week) {
  const slots = slotsOf(S.mine || S.partnerSnap);
  const monday = weekMonday(week);
  const dates = [];
  for (let d = 0; d < 7; d++) dates.push(monday ? addDays(monday, d) : null);
  const myWeek = personWeek(S.mine, week);
  const taWeek = personWeek(S.partnerSnap, week);
  return {
    week: week,
    slots: slots,
    monday: monday,
    dates: dates,
    myWeek: myWeek,
    taWeek: taWeek,
    myCourses: coursesOf(S.mine, myWeek),
    taCourses: coursesOf(S.partnerSnap, taWeek),
    myEvents: eventsForWeek(S.mine, myWeek),
    taEvents: eventsForWeek(S.partnerSnap, taWeek),
  };
}

function weekCardHtml(week, data) {
  const count = weekCount();
  const prevDisabled = week <= 1;
  const nextDisabled = count > 0 && week >= count;
  const sem = semesterOf();
  const parts = [];
  if (data.dates[0] && data.dates[6]) {
    parts.push((data.dates[0].getMonth() + 1) + '/' + pad2(data.dates[0].getDate()) +
      ' – ' + (data.dates[6].getMonth() + 1) + '/' + pad2(data.dates[6].getDate()));
  }
  if (sem && sem.name) parts.push(sem.name);
  parts.push('我 ' + data.myCourses.length + ' 节 · ' + (S.partnerName || 'TA') + ' ' + data.taCourses.length + ' 节');

  return '<section class="au-card ct-week-card">' +
    '<div class="ct-weekbar">' +
      '<button type="button" class="ct-week-step" data-act="week-prev"' +
        (prevDisabled ? ' disabled' : '') + ' aria-label="上一周">‹</button>' +
      '<div class="ct-week-main">' +
        '<div class="ct-week-title">第 ' + week + ' 周</div>' +
        '<div class="ct-week-sub">' + esc(parts.join(' · ')) + '</div>' +
      '</div>' +
      '<button type="button" class="ct-week-step" data-act="week-next"' +
        (nextDisabled ? ' disabled' : '') + ' aria-label="下一周">›</button>' +
    '</div>' +
    '<div class="ct-week-foot">' +
      '<div class="ct-seg-slot" data-ref="seg-slot"></div>' +
      '<button type="button" class="au-chip ct-now-chip" data-act="week-now"' +
        (S.weekOffset === 0 ? ' hidden' : '') + '>回到本周</button>' +
    '</div>' +
    '</section>';
}

function legendDot(kind, label, dashed) {
  return '<span class="ct-legend"><i class="ct-dot ct-dot--' + kind + (dashed ? ' ct-dot--dashed' : '') + '"></i>' +
    esc(label) + '</span>';
}

function buildBoardHtml(data, blocks) {
  const view = S.view;
  const taLabel = S.partnerName || 'TA';
  const slots = data.slots;

  let courses = [];
  let events = [];
  let note = '';

  if (view === 'mine') {
    courses = data.myCourses.map((c) => Object.assign({}, c, { owner: 'mine', ghost: false }));
    for (const c of data.taCourses) {
      if (!overlapsAny(c, data.myCourses)) {
        courses.push(Object.assign({}, c, { owner: 'ta', ghost: true }));
      }
    }
    events = [].concat(
      data.myEvents.map((e) => Object.assign({}, e, { owner: 'mine', ghost: false })),
      data.taEvents.map((e) => Object.assign({}, e, { owner: 'ta', ghost: true })),
    );
    if (!S.mine) {
      note = '还没读到你的课表，点右上角刷新重试，或先到课表页同步一次。';
    } else if (!S.partnerSnap) {
      note = 'TA 的课表还没同步，当前只显示你的课程。';
    }
  } else if (view === 'ta') {
    courses = data.taCourses.map((c) => Object.assign({}, c, { owner: 'ta', ghost: false }));
    for (const c of data.myCourses) {
      if (!overlapsAny(c, data.taCourses)) {
        courses.push(Object.assign({}, c, { owner: 'mine', ghost: true }));
      }
    }
    events = [].concat(
      data.taEvents.map((e) => Object.assign({}, e, { owner: 'ta', ghost: false })),
      data.myEvents.map((e) => Object.assign({}, e, { owner: 'mine', ghost: true })),
    );
    if (!S.partnerSnap) note = 'TA 还没同步课表，当前只显示能读到的内容。';
    else if (!S.mine) note = '还没读到你的课表，点右上角刷新重试。';
  } else {
    courses = [].concat(
      data.myCourses.map((c) => Object.assign({}, c, { owner: 'mine', ghost: false })),
      data.taCourses.map((c) => Object.assign({}, c, { owner: 'ta', ghost: false })),
    );
    events = [].concat(
      data.myEvents.map((e) => Object.assign({}, e, { owner: 'mine', ghost: false })),
      data.taEvents.map((e) => Object.assign({}, e, { owner: 'ta', ghost: false })),
    );
    if (!S.partnerSnap) note = 'TA 的课表还没同步，当前只显示你的课程。';
    else if (!S.mine) note = '还没读到你的课表，当前只显示 TA 的课程。';
    else if (data.taWeek === 0) note = 'TA 的学期范围不覆盖这一周，TA 的课程按他自己的课周显示为空。';
  }

  for (const c of courses) {
    c.startText = slots.starts[c.slotStart] || '';
    c.past = data.dates[c.day] ? isPastOn(data.dates[c.day], slots.ends[c.slotEnd]) : false;
  }
  for (const e of events) {
    e.past = data.dates[e.day] ? isPastOn(data.dates[e.day], e.end || e.start) : false;
  }

  const todayISO = todayIso();
  const first = data.dates.find(Boolean);
  const monthLabel = first ? (first.getMonth() + 1) + '月' : '';

  let dayHeads = '';
  for (let d = 0; d < 7; d++) {
    const date = data.dates[d];
    const isToday = date && isoOfDate(date) === todayISO;
    dayHeads += '<div class="ct-head-day' + (isToday ? ' is-today' : '') + '">' +
      '<b>' + DAY_SHORT[d] + '</b>' +
      '<span>' + (date ? pad2(date.getMonth() + 1) + '/' + pad2(date.getDate()) : '--') + '</span>' +
      '</div>';
  }

  let columns = '';
  for (let d = 0; d < 7; d++) {
    const dayCourses = courses.filter((c) => c.day === d);
    const dayEvents = events.filter((e) => e.day === d);
    let inner = '';
    if (view === 'both') {
      const groups = groupCourses(dayCourses);
      for (const group of groups) {
        if (group.items.length === 1) inner += courseBlockHtml(group.items[0], blocks);
        else inner += clusterHtml(group, blocks);
      }
    } else {
      const ordered = dayCourses.slice().sort(function (a, b) {
        if (a.ghost !== b.ghost) return a.ghost ? -1 : 1;
        return a.slotStart - b.slotStart || a.slotEnd - b.slotEnd;
      });
      for (const c of ordered) inner += courseBlockHtml(c, blocks);
    }
    const orderedEvents = dayEvents.slice().sort(function (a, b) {
      if (a.ghost !== b.ghost) return a.ghost ? -1 : 1;
      return minutesOf(a.start) - minutesOf(b.start);
    });
    for (const e of orderedEvents) inner += eventBlockHtml(e, blocks, slots);
    const isToday = data.dates[d] && isoOfDate(data.dates[d]) === todayISO;
    columns += '<div class="ct-col' + (isToday ? ' is-today' : '') + '">' + inner + '</div>';
  }

  let body = '';
  for (let s = 0; s < SLOT_COUNT; s++) {
    body += '<div class="ct-axis-label" style="top:' + (rowY(s) + SLOT_H / 2) + 'px">' +
      '<b>' + (s + 1) + '</b><span>' + esc(slots.starts[s] || '') + '</span></div>';
  }
  body += '<div class="ct-cols">' + columns + '</div>';
  body += bandHtml(0, '上午');
  body += bandHtml(BAND_H + 4 * SLOT_H + NOON_H, '下午');
  body += bandHtml(BAND_H + 4 * SLOT_H + NOON_H + BAND_H + 4 * SLOT_H + GAP_H, '晚上');
  body += '<div class="ct-noon" style="top:' + (BAND_H + 4 * SLOT_H + NOON_H / 2 - 0.5) + 'px">' +
    '<span>11:55</span><i></i></div>';

  let legends = '';
  if (view === 'mine') {
    legends = legendDot('mine', '我') + legendDot('ta', (S.partnerName || 'TA') + ' · 我有空', true) + legendDot('danger', '考试');
  } else if (view === 'ta') {
    legends = legendDot('ta', S.partnerName || 'TA') + legendDot('mine', '我 · TA 有空', true) + legendDot('danger', '考试');
  } else {
    legends = legendDot('mine', '我') + legendDot('ta', S.partnerName || 'TA') + legendDot('danger', '考试');
  }
  const realCourses = courses.filter((c) => !c.ghost);
  const realEvents = events.filter((e) => !e.ghost);
  const countText = [
    realCourses.length ? realCourses.length + ' 节课' : '',
    realEvents.length ? realEvents.length + ' 项日程' : '',
  ].filter(Boolean).join(' · ');

  const grid = '<div class="ct-grid">' +
    '<div class="ct-head">' +
      '<div class="ct-head-axis">' + esc(monthLabel) + '</div>' +
      dayHeads +
    '</div>' +
    '<div class="ct-grid-body" style="height:' + GRID_H + 'px">' + body + '</div>' +
    '</div>';

  return '<section class="au-card ct-board-card">' +
    '<div class="ct-board-head">' + legends +
      '<span class="ct-board-count">' + esc(countText) + '</span>' +
    '</div>' +
    (note ? '<div class="ct-board-note">' + esc(note) + '</div>' : '') +
    grid +
    '</section>';
}

function bandHtml(top, label) {
  return '<div class="ct-band" style="top:' + top + 'px">' + esc(label) + '</div>';
}

function blockTitle(c) {
  return [
    c.owner === 'mine' ? '我' : (S.partnerName || 'TA'),
    c.name,
    c.place,
    DAY_NAMES[c.day],
    '第' + (c.slotStart + 1) + '-' + (c.slotEnd + 1) + '节',
  ].filter(Boolean).join(' · ');
}

function courseBlockHtml(c, blocks) {
  const idx = blocks.push({ type: 'course', course: c }) - 1;
  const top = rowY(c.slotStart) + 2;
  const height = (c.slotEnd - c.slotStart + 1) * SLOT_H - 4;
  const pair = splitPlace(c.place);
  const prefix = pair[0];
  const code = pair[1];
  const cls = ['ct-block', 'ct-block--' + c.owner];
  if (c.ghost) cls.push('ct-block--ghost');
  if (c.past && !c.ghost) cls.push('is-past');

  return '<button type="button" class="' + cls.join(' ') + '" data-act="block" data-i="' + idx + '"' +
    ' style="top:' + top + 'px;height:' + height + 'px;--h:' + c.hue + '"' +
    ' title="' + esc(blockTitle(c)) + '">' +
    '<span class="ct-b-time">' + esc(c.startText) + '</span>' +
    '<span class="ct-b-name">' + esc(c.name) + '</span>' +
    (prefix ? '<span class="ct-b-prefix">' + esc(prefix) + '</span>' : '') +
    (code ? '<span class="ct-b-place">' + esc(code) + '</span>' : '') +
    (c.teachers ? '<span class="ct-b-teacher">' + esc(c.teachers) + '</span>' : '') +
    '</button>';
}

function eventBlockHtml(e, blocks, slots) {
  const sm = minutesOf(e.start);
  const em = minutesOf(e.end);
  if (sm < 0 && em < 0) return '';
  const from = sm >= 0 ? sm : em;
  const to = em >= 0 ? em : from + 60;
  let top = yOfMinute(from, slots.starts, slots.ends) + 2;
  if (top >= GRID_H) return '';
  let bottom = yOfMinute(to, slots.starts, slots.ends);
  if (bottom - top < MIN_BLOCK_H) bottom = Math.min(top + MIN_BLOCK_H, GRID_H);
  const height = Math.max(bottom - top, 8);
  const idx = blocks.push({ type: 'event', event: e }) - 1;
  const isExam = e.kind === 'exam';
  const cls = ['ct-block', 'ct-event'];
  if (isExam) cls.push('ct-event--exam');
  if (e.ghost) cls.push('ct-event--ghost');
  if (e.past && !e.ghost) cls.push('is-past');
  if (S.view === 'both') cls.push('ct-event--owner-' + e.owner);
  const timeText = [e.start, e.end].filter(Boolean).join('–');
  const title = [
    e.owner === 'mine' ? '我' : (S.partnerName || 'TA'),
    isExam ? '考试' : '日程',
    e.name,
    e.date,
    timeText,
    e.place,
  ].filter(Boolean).join(' · ');

  return '<button type="button" class="' + cls.join(' ') + '" data-act="block" data-i="' + idx + '"' +
    ' style="top:' + top + 'px;height:' + height + 'px"' +
    ' title="' + esc(title) + '">' +
    '<span class="ct-b-time" data-range="' + esc(timeText) + '">' + esc(timeText) + '</span>' +
    '<span class="ct-b-name">' + esc(e.name) + '</span>' +
    (e.place ? '<span class="ct-b-place">' + esc(e.place) + '</span>' : '') +
    '</button>';
}

function groupCourses(list) {
  const sorted = list.slice().sort((a, b) => a.slotStart - b.slotStart || a.slotEnd - b.slotEnd);
  const groups = [];
  for (const course of sorted) {
    let target = null;
    for (const group of groups) {
      if (course.slotStart <= group.end && course.slotEnd >= group.start) {
        target = group;
        break;
      }
    }
    if (target) {
      target.items.push(course);
      target.start = Math.min(target.start, course.slotStart);
      target.end = Math.max(target.end, course.slotEnd);
    } else {
      groups.push({ start: course.slotStart, end: course.slotEnd, items: [course] });
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < groups.length && !changed; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        if (groups[j].start <= groups[i].end && groups[j].end >= groups[i].start) {
          groups[i].start = Math.min(groups[i].start, groups[j].start);
          groups[i].end = Math.max(groups[i].end, groups[j].end);
          groups[i].items = groups[i].items.concat(groups[j].items);
          groups.splice(j, 1);
          changed = true;
          break;
        }
      }
    }
  }
  return groups;
}

function clusterHtml(group, blocks) {
  const height = Math.max((group.end - group.start + 1) * SLOT_H - 4, group.items.length * 24 + 2);
  const top = rowY(group.start) + 2;
  const items = group.items.slice().sort(function (a, b) {
    if (a.owner !== b.owner) return a.owner === 'mine' ? -1 : 1;
    return a.slotStart - b.slotStart || a.slotEnd - b.slotEnd;
  });
  const rows = items.map(function (item) {
    const idx = blocks.push({ type: 'course', course: item }) - 1;
    const cls = ['ct-cluster-row', 'ct-cluster-row--' + item.owner];
    if (item.ghost) cls.push('is-ghost');
    const pair = splitPlace(item.place);
    const placeText = pair[1] || pair[0];
    return '<button type="button" class="' + cls.join(' ') + '" data-act="block" data-i="' + idx + '"' +
      ' style="--h:' + item.hue + '" title="' + esc(blockTitle(item)) + '">' +
      '<span class="ct-cluster-head">' +
        '<i class="ct-dot-sm ct-dot-sm--' + item.owner + '"></i>' +
        '<span class="ct-cluster-name">' + esc(item.name) + '</span>' +
      '</span>' +
      (placeText ? '<span class="ct-cluster-place">' + esc(placeText) + '</span>' : '') +
      '</button>';
  }).join('');
  return '<div class="ct-cluster" style="top:' + top + 'px;height:' + height + 'px">' + rows + '</div>';
}

// ==================== 近期考试 ====================

function buildExamStrip(blocks) {
  const now = new Date();
  const out = [];
  const sources = [
    { snap: S.mine, owner: 'mine', label: '我' },
    { snap: S.partnerSnap, owner: 'ta', label: S.partnerName || 'TA' },
  ];
  for (const source of sources) {
    if (!source.snap || !Array.isArray(source.snap.events)) continue;
    for (const event of source.snap.events) {
      if (!event || event.kind !== 'exam') continue;
      if (!String(event.name || '').trim()) continue;
      const next = nextOccurrenceOf(source.snap, event, now, 60);
      if (!next) continue;
      out.push({
        name: String(event.name || '').trim(),
        place: String(event.place || '').trim(),
        seat: String(event.seat || '').trim(),
        note: String(event.note || '').trim(),
        owner: source.owner,
        label: source.label,
        date: next.date,
        start: next.start,
        end: next.end,
      });
    }
  }
  if (!out.length) return '';
  out.sort(function (a, b) {
    return a.date.localeCompare(b.date) || minutesOf(a.start) - minutesOf(b.start);
  });
  const shown = out.slice(0, 6);
  const countText = out.length > shown.length
    ? '最近 ' + shown.length + ' 场 · 共 ' + out.length + ' 场'
    : '双方共 ' + out.length + ' 场';
  const items = shown.map(function (exam) {
    const idx = blocks.push({ type: 'event', event: {
      name: exam.name,
      place: exam.place,
      seat: exam.seat,
      note: exam.note,
      kind: 'exam',
      date: exam.date,
      start: exam.start,
      end: exam.end,
      owner: exam.owner,
      ghost: false,
    } }) - 1;
    const time = [exam.start, exam.end].filter(Boolean).join('–');
    return '<button type="button" class="ct-exam-item" data-act="block" data-i="' + idx + '">' +
      '<span class="ct-exam-date">' + esc(exam.date.substring(5).replace('-', '/')) + '</span>' +
      '<span class="ct-exam-main">' +
        '<span class="ct-exam-name">' + esc(exam.name) + '</span>' +
        '<span class="ct-exam-sub">' +
          esc([time, exam.place].filter(Boolean).join(' · ')) +
        '</span>' +
      '</span>' +
      '<span class="ct-owner ct-owner--' + exam.owner + '">' + esc(exam.label) + '</span>' +
      '</button>';
  }).join('');

  return '<section class="au-card ct-exam-card">' +
    '<div class="ct-free-head">' +
      '<div class="au-card-title">近期考试</div>' +
      '<span class="ct-free-sub">' + esc(countText) + '</span>' +
    '</div>' +
    '<div class="ct-exam-list">' + items + '</div>' +
    '</section>';
}

// ==================== 共同空闲 ====================

function buildFreeCard(data) {
  const week = data.week;
  let body;
  if (!S.partnerSnap) {
    body = '<div class="ct-note">TA 打开情侣课表并同步后，这里会算出双方都没课的时段。</div>';
  } else if (!S.mine) {
    body = '<div class="ct-note">还没读到你的课表，暂时算不出共同空闲。</div>';
  } else {
    const runs = freeRuns(data);
    if (!runs.length) {
      body = '<div class="ct-note">这一周没有双方都空着、能连上两节的时段。</div>';
    } else {
      const byDay = [];
      for (const run of runs) {
        if (!byDay[run.day]) byDay[run.day] = [];
        byDay[run.day].push(run);
      }
      let html = '';
      for (let d = 0; d < 7; d++) {
        if (!byDay[d]) continue;
        for (const run of byDay[d]) {
          html += '<div class="ct-free-item">' +
            '<span class="ct-free-day">' + DAY_NAMES[run.day] + '</span>' +
            '<span class="ct-free-time">' + esc(run.start) + '–' + esc(run.end) + '</span>' +
            '</div>';
        }
      }
      body = html;
    }
  }
  return '<section class="au-card ct-free-card">' +
    '<div class="ct-free-head">' +
      '<div class="au-card-title">共同空闲</div>' +
      '<span class="ct-free-sub">第 ' + week + ' 周 · 至少连着两节</span>' +
    '</div>' +
    '<div class="ct-free-list">' + body + '</div>' +
    '</section>';
}

function hhmm(minute) {
  return pad2(Math.floor(minute / 60)) + ':' + pad2(minute % 60);
}

/**
 * 共同空闲：按「真实时间」算，不按格子。课程占节次区间，日程（含 16:30–18:00
 * 这种没有节次的空档、以及考试 14:00–16:00 这类跨半节的时段）占具体分钟；
 * 把双方所有占用区间合并后，剩下的连续空档 ≥ 90 分钟才列出来。
 */
function freeRuns(data) {
  const slots = data.slots;
  const dayStart = minutesOf(slots.starts[0]);
  const dayEnd = minutesOf(slots.ends[SLOT_COUNT - 1]);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const todayMin = now.getHours() * 60 + now.getMinutes();
  const current = S.weekOffset === 0;
  const runs = [];
  if (dayStart < 0 || dayEnd <= dayStart) return runs;

  for (let d = 0; d < 7 && runs.length < 12; d++) {
    if (current && data.dates[d] && dayDiff(data.dates[d], today) < 0) continue;
    const busy = [];
    for (const course of data.myCourses.concat(data.taCourses)) {
      if (course.day !== d) continue;
      busy.push([minutesOf(slots.starts[course.slotStart]), minutesOf(slots.ends[course.slotEnd])]);
    }
    for (const event of data.myEvents.concat(data.taEvents)) {
      if (event.day !== d) continue;
      const sm = minutesOf(event.start);
      if (sm < 0) continue;
      const em = minutesOf(event.end);
      busy.push([sm, em > sm ? em : sm + 60]);
    }
    busy.sort(function (a, b) { return a[0] - b[0]; });

    const free = [];
    let cursor = dayStart;
    for (const span of busy) {
      const s = Math.max(span[0], dayStart);
      const e = Math.min(span[1], dayEnd);
      if (e <= dayStart || s >= dayEnd) continue;
      if (s > cursor) free.push([cursor, Math.min(s, dayEnd)]);
      cursor = Math.max(cursor, e);
    }
    if (cursor < dayEnd) free.push([cursor, dayEnd]);

    for (const span of free) {
      let s = span[0];
      let e = span[1];
      if (current && data.dates[d] && dayDiff(data.dates[d], today) === 0) {
        if (e <= todayMin) continue;
        if (s < todayMin) s = Math.ceil(todayMin / 5) * 5;
      }
      if (e - s >= 90) runs.push({ day: d, start: hhmm(s), end: hhmm(e) });
    }
  }
  return runs;
}

// ==================== 文字按像素取舍 ====================

function fitAllBlocks() {
  if (!S.body) return;
  S.body.querySelectorAll('.ct-block').forEach(fitBlock);
  S.body.querySelectorAll('.ct-cluster-row').forEach(fitClusterRow);
}

function fitBlock(node) {
  const avail = node.clientHeight - 8;
  if (avail <= 0) return;
  const name = node.querySelector('.ct-b-name');
  if (!name) return;
  const time = node.querySelector('.ct-b-time');
  // 窄格里「14:00–16:00」放不下：只留开始时刻（完整时间在详情里），别让省略号吃掉整行。
  if (time && node.clientWidth < 88) {
    const range = time.getAttribute('data-range');
    if (range && range.indexOf('–') > 0) {
      const prefix = time.textContent.slice(0, time.textContent.length - range.length);
      time.textContent = prefix + range.split('–')[0];
    }
  }
  const code = node.querySelector('.ct-b-place');
  const prefix = node.querySelector('.ct-b-prefix');
  const teacher = node.querySelector('.ct-b-teacher');

  const nameLH = 12.6;
  const timeLH = 10.4;
  const placeLH = 11.0;
  const teacherLH = 10.8;

  let used = nameLH;
  const show = { code: false, time: false, prefix: 0, teacher: false };
  if (code && code.textContent.trim() && used + placeLH <= avail) {
    show.code = true;
    used += placeLH;
  }
  if (time && time.textContent.trim() && used + timeLH <= avail) {
    show.time = true;
    used += timeLH;
  }
  if (prefix && prefix.textContent.trim()) {
    if (used + placeLH * 2 <= avail) {
      show.prefix = 2;
      used += placeLH * 2;
    } else if (used + placeLH <= avail) {
      show.prefix = 1;
      used += placeLH;
    }
  }
  if (teacher && teacher.textContent.trim() && used + teacherLH <= avail) {
    show.teacher = true;
    used += teacherLH;
  }
  const lines = Math.max(1, Math.min(3, 1 + Math.floor((avail - used) / nameLH)));
  name.style.webkitLineClamp = String(lines);
  name.style.display = '-webkit-box';
  if (time) time.style.display = show.time ? '' : 'none';
  if (code) code.style.display = show.code ? '' : 'none';
  if (prefix) {
    prefix.style.display = show.prefix ? '-webkit-box' : 'none';
    prefix.style.webkitLineClamp = show.prefix ? String(show.prefix) : '';
  }
  if (teacher) teacher.style.display = show.teacher ? '' : 'none';
}

function fitClusterRow(node) {
  const avail = node.clientHeight - 4;
  if (avail <= 0) return;
  const name = node.querySelector('.ct-cluster-name');
  if (!name) return;
  const place = node.querySelector('.ct-cluster-place');
  let rest = 0;
  if (place && place.textContent.trim() && avail >= 40) {
    place.style.display = 'block';
    rest = 10;
  } else if (place) {
    place.style.display = 'none';
  }
  const lines = Math.max(1, Math.min(2, Math.floor((avail - rest) / 11.5)));
  name.style.webkitLineClamp = String(lines);
  name.style.display = '-webkit-box';
}

// ==================== 详情 ====================

function showDetail(index) {
  const item = S.blocks && S.blocks[index];
  if (!item) return;
  if (typeof AntiUI === 'undefined' || !AntiUI.sheet) return;
  const rows = [];
  if (item.type === 'course') {
    const c = item.course;
    const slots = slotsOf(S.mine || S.partnerSnap);
    const who = c.owner === 'mine' ? '我' : (S.partnerName || 'TA');
    rows.push(['谁', who + (c.ghost ? ' · 你这边空着时' : '')]);
    rows.push(['时间', DAY_NAMES[c.day] + ' 第 ' + (c.slotStart + 1) + '–' + (c.slotEnd + 1) + ' 节']);
    rows.push(['节次时间', (slots.starts[c.slotStart] || '') + '–' + (slots.ends[c.slotEnd] || '')]);
    if (c.place) rows.push(['地点', c.place]);
    if (c.teachers) rows.push(['教师', c.teachers]);
    if (c.clazz) rows.push(['教学班', c.clazz]);
    if (c.code) rows.push(['课程代码', c.code]);
    AntiUI.sheet({
      title: c.name,
      desc: who + '的课程' + (c.past ? ' · 已上完' : ''),
      content: AntiUI.list(rows.map(function (row) {
        return AntiUI.row({ title: row[0], desc: row[1] });
      })),
    });
  } else {
    const e = item.event;
    const who = e.owner === 'mine' ? '我' : (S.partnerName || 'TA');
    const isExam = e.kind === 'exam';
    rows.push(['谁', who + (e.ghost ? ' · 你这边空着时' : '')]);
    rows.push(['时间', [e.date, [e.start, e.end].filter(Boolean).join('–')].filter(Boolean).join(' ')]);
    if (e.place) rows.push(['地点', e.place]);
    if (e.seat) rows.push(['座位', e.seat]);
    if (e.note) rows.push(['备注', e.note]);
    AntiUI.sheet({
      title: e.name,
      desc: isExam ? '考试安排' : '日程',
      content: AntiUI.list(rows.map(function (row) {
        return AntiUI.row({ title: row[0], desc: row[1] });
      })),
    });
  }
}

// ==================== 挂载 ====================

function mountSegmented() {
  const slot = S.body.querySelector('[data-ref="seg-slot"]');
  if (!slot || typeof AntiUI === 'undefined' || !AntiUI.segmented) return;
  const segmented = AntiUI.segmented({
    items: [
      { label: '我', value: 'mine' },
      { label: S.partnerName || 'TA', value: 'ta' },
      { label: '共同', value: 'both' },
    ],
    value: S.view,
    onChange: function (index, value) {
      S.view = value === 'ta' || value === 'both' ? value : 'mine';
      render();
    },
  });
  slot.appendChild(segmented);
}

function mountQr() {
  const box = S.body.querySelector('[data-ref="qr"]');
  if (!box || !S.invite) return;
  const token = S.invite.code;
  if (!ctx.ui || typeof ctx.ui.qr !== 'function') {
    box.classList.add('ct-qr--empty');
    box.textContent = '当前版本不支持二维码，请使用配对码。';
    return;
  }
  const text = S.invite.deepLink || ('antisit://couple?code=' + token);
  let request;
  try {
    request = ctx.ui.qr(text, { margin: 2 });
  } catch (_) {
    box.classList.add('ct-qr--empty');
    box.textContent = '二维码生成失败，请使用上方配对码。';
    return;
  }
  Promise.resolve(request)
    .then(function (result) {
      if (!S.alive || !box.isConnected || !S.invite || S.invite.code !== token) return;
      const svg = result && result.svg ? String(result.svg) : '';
      if (!svg) throw new Error('缺少二维码内容');
      box.classList.remove('ct-qr--empty');
      box.innerHTML = svg;
    })
    .catch(function () {
      if (!box.isConnected) return;
      box.classList.add('ct-qr--empty');
      box.textContent = '二维码生成失败，请使用上方配对码。';
    });
}

// ==================== 数据刷新 ====================

function setBanner(text, retry, kind) {
  if (!S || !S.alive) return;
  S.banner = String(text || '').trim() || '操作失败，请稍后重试。';
  S.retry = typeof retry === 'function' ? retry : null;
  S.bannerKind = kind || 'action';
  render();
}

async function refreshStatus(options) {
  const silent = !!(options && options.silent);
  if (!S || !S.alive || S.refreshing) return false;
  if (!silent) {
    S.banner = '';
    S.bannerKind = '';
    S.retry = null;
  }
  S.refreshing = true;
  try {
    const status = await ctx.couple.status();
    if (!S.alive) return false;
    let clearedBanner = false;
    if (S.bannerKind === 'status') {
      S.banner = '';
      S.bannerKind = '';
      S.retry = null;
      clearedBanner = true;
    }
    applyStatus(status);
    if (clearedBanner) render();
    return true;
  } catch (error) {
    if (!S.alive) return false;
    if (!silent || !S.banner) {
      setBanner(humanError(error), function () { refreshStatus(); }, 'status');
    }
    return false;
  } finally {
    S.refreshing = false;
  }
}

function applyStatus(status) {
  if (!status || typeof status !== 'object') return;
  const before = signature();
  const wasPaired = S.paired;

  S.ready = true;
  S.loading = false;
  S.paired = status.paired === true;
  S.partnerName = status.partner && status.partner.nickname ?
    String(status.partner.nickname) : '';

  const partnerTable = status.partner_timetable;
  if (S.paired && partnerTable && partnerTable.data) {
    S.partnerSnap = partnerTable.data;
    S.partnerUpdatedAt = partnerTable.updated_at == null ? '' : partnerTable.updated_at;
  } else {
    S.partnerSnap = null;
    S.partnerUpdatedAt = '';
  }

  if (S.paired) {
    S.invite = null;
    stopTicker();
    ensurePoll(STATUS_POLL_MS);
    if (!wasPaired) {
      S.view = 'mine';
      S.weekOffset = 0;
      S.joinInput = '';
      schedulePairedLoad();
    }
  } else {
    S.partnerName = '';
    S.partnerSnap = null;
    S.partnerUpdatedAt = '';
    if (wasPaired) {
      S.mine = null;
      S.view = 'mine';
      S.weekOffset = 0;
    }
    if (status.invite && status.invite.code) {
      adoptInvite(status.invite);
      ensurePoll(S.invite ? INVITE_POLL_MS : STATUS_POLL_MS);
    } else {
      ensurePoll(STATUS_POLL_MS);
    }
  }

  if (signature() !== before) render();
}

async function boot() {
  if (!S || !S.alive) return;
  S.loading = true;
  render();
  try {
    const status = await ctx.couple.status();
    if (!S.alive) return;
    applyStatus(status);
    ensurePoll(S.invite ? INVITE_POLL_MS : STATUS_POLL_MS);
  } catch (error) {
    if (!S.alive) return;
    S.loading = false;
    setBanner(humanError(error), boot, 'status');
    ensurePoll(STATUS_POLL_MS);
  } finally {
    if (S.alive) {
      S.loading = false;
      render();
    }
  }
}

function schedulePairedLoad() {
  if (S.pairedLoading) return;
  Promise.resolve().then(loadPaired);
}

async function loadPaired() {
  if (!S || !S.alive || !S.paired || S.pairedLoading) return;
  S.pairedLoading = true;
  render();
  try {
    let failed = false;
    try {
      S.mine = await ctx.timetable.get();
    } catch (error) {
      failed = true;
      if (S.alive) setBanner(humanError(error), loadPaired);
    }
    if (!S.alive) return;
    if (!S.paired) {
      S.mine = null;
      return;
    }
    try {
      await ctx.couple.sync();
    } catch (error) {
      failed = true;
      if (S.alive) setBanner(humanError(error), loadPaired);
    }
    if (!S.alive || !S.paired) return;
    const ok = await refreshStatus({ silent: true });
    if (!failed && ok && S.alive) {
      S.banner = '';
      S.retry = null;
      S.bannerKind = '';
    }
  } finally {
    S.pairedLoading = false;
    if (S.alive) render();
  }
}

async function doRefresh() {
  if (!S || !S.alive || S.busy) return;
  S.busy = 'refresh';
  S.banner = '';
  S.retry = null;
  S.bannerKind = '';
  render();
  let failed = false;
  try {
    if (S.paired) {
      try {
        S.mine = await ctx.timetable.get();
      } catch (error) {
        failed = true;
        setBanner(humanError(error), doRefresh);
      }
      try {
        await ctx.couple.sync();
      } catch (error) {
        failed = true;
        setBanner(humanError(error), doRefresh);
      }
    }
    const ok = await refreshStatus({ silent: true });
    if (ok && !failed) ctx.ui.toast('已刷新');
  } catch (error) {
    setBanner(humanError(error), doRefresh);
  } finally {
    S.busy = '';
    if (S.alive) render();
  }
}

// ==================== 配对动作 ====================

async function createInvite() {
  if (!S || !S.alive || S.busy) return;
  S.busy = 'invite';
  S.banner = '';
  S.retry = null;
  S.bannerKind = '';
  render();
  try {
    const invite = await ctx.couple.invite();
    if (!S.alive) return;
    S.expiredCode = '';
    if (!adoptInvite(invite, { force: true })) {
      throw new Error('配对码没拿到，请重试');
    }
    ensurePoll(INVITE_POLL_MS);
    ctx.ui.toast('配对码已生成');
  } catch (error) {
    setBanner(humanError(error), createInvite);
  } finally {
    S.busy = '';
    if (S.alive) render();
  }
}

async function scanToJoin() {
  if (!S || !S.alive || S.busy) return;
  S.busy = 'scan';
  S.banner = '';
  S.retry = null;
  S.bannerKind = '';
  render();
  try {
    if (!ctx.scan || typeof ctx.scan.open !== 'function') {
      throw new Error('当前版本不支持扫码，请手动输入配对码。');
    }
    const result = await ctx.scan.open();
    if (!S.alive) return;
    if (!result || !result.text) {
      ctx.ui.toast('已取消扫码');
      return;
    }
    const code = extractCode(result.text);
    if (!code) {
      setBanner('没有识别到配对码，请让 TA 重新生成后再扫。', scanToJoin);
      return;
    }
    S.busy = '';
    await joinWithCode(code);
  } catch (error) {
    setBanner(humanError(error), scanToJoin);
  } finally {
    if (S.busy === 'scan') S.busy = '';
    if (S.alive) render();
  }
}

async function joinWithCode(code) {
  if (!S || !S.alive || S.busy) return;
  const clean = cleanCodeInput(code);
  if (!CODE_RE.test(clean)) {
    setBanner('配对码是 6 位大写字母或数字（不含 0、1、I、O）。', joinFromInput);
    return;
  }
  S.busy = 'join';
  S.joinInput = clean;
  S.banner = '';
  S.retry = null;
  S.bannerKind = '';
  render();
  try {
    const status = await ctx.couple.join(clean);
    if (!S.alive) return;
    if (status && typeof status === 'object' && 'paired' in status) {
      applyStatus(status);
    } else {
      await refreshStatus({ silent: true });
    }
    if (S.paired) {
      S.joinInput = '';
      ctx.ui.toast('配对成功');
    } else {
      ctx.ui.toast('已加入配对，等待 TA 同步');
      await refreshStatus({ silent: true });
    }
  } catch (error) {
    setBanner(humanError(error), function () { joinWithCode(clean); });
  } finally {
    S.busy = '';
    if (S.alive) render();
  }
}

function joinFromInput() {
  const code = cleanCodeInput(S.joinInput);
  if (!CODE_RE.test(code)) {
    if (ctx && ctx.ui) {
      ctx.ui.toast('配对码是 6 位大写字母或数字（不含 0、1、I、O）');
    }
    return;
  }
  joinWithCode(code);
}

async function leavePair() {
  if (!S || !S.alive || S.busy) return;
  const confirmed = await AntiUI.confirm({
    title: '解除配对？',
    text: '解除后双方都看不到对方的课表与考试安排，当前配对码也会失效。',
    confirmText: '解除配对',
    cancelText: '取消',
    danger: true,
  });
  if (!confirmed || !S.alive) return;

  S.busy = 'leave';
  S.banner = '';
  S.retry = null;
  S.bannerKind = '';
  render();
  try {
    await ctx.couple.leave();
    S.paired = false;
    S.partnerName = '';
    S.partnerSnap = null;
    S.partnerUpdatedAt = '';
    S.invite = null;
    S.mine = null;
    S.view = 'mine';
    S.weekOffset = 0;
    stopTicker();
    ensurePoll(STATUS_POLL_MS);
    await refreshStatus({ silent: true });
    if (S.alive) ctx.ui.toast('已解除配对');
  } catch (error) {
    setBanner(humanError(error), leavePair);
  } finally {
    S.busy = '';
    if (S.alive) render();
  }
}

async function copyInviteLink() {
  if (!S || !S.invite) return;
  try {
    const ok = await AntiUI.copy(S.invite.deepLink);
    ctx.ui.toast(ok ? '配对链接已复制' : '复制失败，请手动输入配对码');
  } catch (_) {
    ctx.ui.toast('复制失败，请手动输入配对码');
  }
}

function stepWeek(delta) {
  if (!S || !S.paired) return;
  const week = targetWeek();
  const count = weekCount();
  const next = week + delta;
  if (next < 1 || (count && next > count)) return;
  S.weekOffset += delta;
  render();
}

// ==================== 外壳与事件 ====================

function buildShell(root) {
  const page = document.createElement('div');
  page.className = 'ct-page au-page au-page--bar';
  page.innerHTML = '<header class="au-topbar ct-bar">' +
      '<div class="au-topbar-main">' +
        '<div class="au-topbar-title">情侣课表</div>' +
        '<div class="au-topbar-sub" data-ref="sub">正在读取配对状态</div>' +
      '</div>' +
      '<div class="ct-bar-actions">' +
        '<button type="button" class="au-icon-btn ct-bar-btn" data-act="refresh" aria-label="刷新" hidden></button>' +
      '</div>' +
    '</header>' +
    '<div class="ct-body" data-ref="body"></div>';

  const refreshBtn = page.querySelector('[data-act="refresh"]');
  if (refreshBtn && typeof AntiUI !== 'undefined' && AntiUI.icon) {
    refreshBtn.appendChild(AntiUI.icon('refresh', 19));
  }
  while (root.firstChild) root.removeChild(root.firstChild);
  root.appendChild(page);

  S.page = page;
  S.body = page.querySelector('[data-ref="body"]');
  S.sub = page.querySelector('[data-ref="sub"]');
}

function bindEvents() {
  const page = S.page;

  const onClick = function (event) {
    const node = event.target && event.target.closest ?
      event.target.closest('[data-act]') : null;
    if (!node || !page.contains(node)) return;
    const action = node.getAttribute('data-act');
    switch (action) {
      case 'invite':
        createInvite();
        break;
      case 'scan':
        scanToJoin();
        break;
      case 'join':
        joinFromInput();
        break;
      case 'refresh':
        doRefresh();
        break;
      case 'leave':
        leavePair();
        break;
      case 'week-prev':
        stepWeek(-1);
        break;
      case 'week-next':
        stepWeek(1);
        break;
      case 'week-now':
        S.weekOffset = 0;
        render();
        break;
      case 'copy-link':
        copyInviteLink();
        break;
      case 'block':
        showDetail(Number(node.getAttribute('data-i')));
        break;
      case 'retry': {
        const retry = S.retry;
        S.banner = '';
        S.retry = null;
        S.bannerKind = '';
        render();
        if (retry) retry();
        else boot();
        break;
      }
      case 'dismiss-banner':
        S.banner = '';
        S.bannerKind = '';
        render();
        break;
      default:
        break;
    }
  };

  const onInput = function (event) {
    const input = event.target;
    if (!input || !input.matches || !input.matches('[data-ref="code"]')) return;
    const cleaned = cleanCodeInput(input.value);
    if (input.value !== cleaned) input.value = cleaned;
    S.joinInput = cleaned;
    const button = page.querySelector('[data-act="join"]');
    if (button) button.disabled = !!S.busy || !CODE_RE.test(cleaned);
  };

  const onKeydown = function (event) {
    if (event.key !== 'Enter') return;
    const input = event.target;
    if (!input || !input.matches || !input.matches('[data-ref="code"]')) return;
    event.preventDefault();
    joinFromInput();
  };

  page.addEventListener('click', onClick);
  page.addEventListener('input', onInput);
  page.addEventListener('keydown', onKeydown);

  S.disposers.push(function () {
    page.removeEventListener('click', onClick);
    page.removeEventListener('input', onInput);
    page.removeEventListener('keydown', onKeydown);
  });
}

// ==================== 插件 ====================

export default {
  name: 'couple-timetable',
  inject: ['ui', 'timetable', 'couple', 'scan'],
  async apply(hostCtx) {
    ctx = hostCtx;
    S = createState();

    buildShell(ctx.ui.root);
    bindEvents();

    ctx.effect(function () {
      return function () {
        if (!S) return;
        S.alive = false;
        stopTicker();
        if (S.pollTimer) {
          clearInterval(S.pollTimer);
          S.pollTimer = null;
        }
        S.disposers.forEach(function (dispose) {
          try { dispose(); } catch (_) {}
        });
        S.disposers = [];
      };
    }, 'couple-timetable.cleanup');

    await boot();
  },
};
