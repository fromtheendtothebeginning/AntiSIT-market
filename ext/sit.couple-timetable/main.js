// 情侣课表：内置 Cordis 拓展。
//
// 数据只来自宿主注入的服务：ctx.couple（配对 / 同步）、ctx.timetable（本机课表）、
// ctx.scan（相机扫码）和 ctx.ui.qr（二维码 SVG）。CSP 禁网，页面不发任何网络请求。
//
// 页面外壳只画一次，状态变化时只替换内容区：本拓展不 push 子页，也不整块改写
// ctx.ui.root，避免把宿主的页面栈容器一起冲掉。

const CODE_RE = /^[23456789A-HJ-NP-Z]{6}$/;
const DAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const DAY_SHORT = ['一', '二', '三', '四', '五', '六', '日'];
const SLOT_COUNT = 11;
const INVITE_POLL_MS = 3000;
const STATUS_POLL_MS = 20000;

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

/** 与宿主 ExtCoupleChannel.normalizeCode 一致：去掉空白与横线，统一大写。 */
function normalizeCode(raw) {
  return String(raw == null ? '' : raw).toUpperCase().replace(/[\s\-]/g, '');
}

/** 手动输入框用：除了码表字符之外的东西一并清掉，最多留 6 位。 */
function cleanCodeInput(raw) {
  return String(raw == null ? '' : raw)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
}

/** 从扫码原文里提配对码：deep link、ANTISIT-COUPLE:XXXXXX、纯码都认。 */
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

/** 把秒 / 毫秒时间戳、ISO 字符串统一成毫秒。 */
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

function parseDateOnly(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value == null ? '' : value));
  if (!match) return null;
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function todayIso() {
  const now = new Date();
  return now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate());
}

/** 0 = 周一 … 6 = 周日；解析不了返回 -1。 */
function dayIndexFromIso(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value == null ? '' : value));
  if (!match) return -1;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return (date.getDay() + 6) % 7;
}

function minutesOf(hhmm) {
  const match = /^(\d{1,2}):(\d{2})/.exec(String(hhmm == null ? '' : hhmm));
  return match ? Number(match[1]) * 60 + Number(match[2]) : -1;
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

// ==================== 学期 / 周 ====================

function semesterOf() {
  if (S.mine && S.mine.semester) return S.mine.semester;
  if (S.partnerSnap && S.partnerSnap.semester) return S.partnerSnap.semester;
  return null;
}

function weekCount(semester) {
  const value = semester ? Number(semester.weekCount) : 0;
  return isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function baseWeek() {
  const semester = semesterOf();
  if (!semester) return 1;
  const declared = Number(semester.week);
  if (isFinite(declared) && declared > 0) return Math.floor(declared);
  const start = parseDateOnly(semester.startDate);
  const today = parseDateOnly(
    (S.mine && S.mine.today) || (S.partnerSnap && S.partnerSnap.today) || todayIso()
  );
  if (start !== null && today !== null) {
    const days = Math.floor((today - start) / 86400000);
    if (days >= 0) return Math.floor(days / 7) + 1;
  }
  return 1;
}

function targetWeek() {
  const semester = semesterOf();
  const count = weekCount(semester);
  let week = baseWeek() + (Number(S.weekOffset) || 0);
  if (week < 1) week = 1;
  if (count && week > count) week = count;
  return week;
}

function slotsOf() {
  const source = (S.mine && S.mine.slots) || (S.partnerSnap && S.partnerSnap.slots) || {};
  return {
    starts: Array.isArray(source.starts) ? source.starts : [],
    ends: Array.isArray(source.ends) ? source.ends : [],
  };
}

// ==================== 课表计算 ====================

function courseInWeek(course, week) {
  const start = Number(course.weekStart);
  const end = Number(course.weekEnd);
  const from = isFinite(start) && start > 0 ? start : 1;
  const to = isFinite(end) && end > 0 ? end : 999;
  if (week < from || week > to) return false;
  const type = String(course.weekType || 'all').toLowerCase();
  if (type === 'odd' && week % 2 === 0) return false;
  if (type === 'even' && week % 2 === 1) return false;
  return true;
}

function coursesOf(snapshot, week) {
  if (!snapshot || !Array.isArray(snapshot.courses)) return [];
  const out = [];
  for (let i = 0; i < snapshot.courses.length; i++) {
    const raw = snapshot.courses[i];
    if (!raw) continue;
    const day = Math.floor(Number(raw.day));
    if (!(day >= 0 && day < 7)) continue;
    if (!courseInWeek(raw, week)) continue;
    let start = Number(raw.slotStart);
    let end = Number(raw.slotEnd);
    if (!isFinite(start)) start = 0;
    if (!isFinite(end)) end = start;
    start = Math.max(0, Math.min(SLOT_COUNT - 1, Math.floor(start)));
    end = Math.max(start, Math.min(SLOT_COUNT - 1, Math.floor(end)));
    out.push({
      name: String(raw.name || '').trim(),
      place: String(raw.place || '').trim(),
      day: day,
      slotStart: start,
      slotEnd: end,
      owner: 'mine',
      half: '',
    });
  }
  out.sort(function (a, b) {
    return a.slotStart - b.slotStart || a.slotEnd - b.slotEnd;
  });
  return out;
}

/** 合并视图：两门课时间重叠时左右各占一半（我 = 强调色，TA = 金色）。 */
function markHalves(mine, partner) {
  const all = mine.concat(partner);
  return all.map(function (course) {
    const rivals = course.owner === 'mine' ? partner : mine;
    const clash = rivals.some(function (other) {
      return other.day === course.day &&
        other.slotStart <= course.slotEnd &&
        other.slotEnd >= course.slotStart;
    });
    return {
      name: course.name,
      place: course.place,
      day: course.day,
      slotStart: course.slotStart,
      slotEnd: course.slotEnd,
      owner: course.owner,
      half: clash ? (course.owner === 'mine' ? 'left' : 'right') : '',
    };
  });
}

/** 双方都没课、连续的时段；当前周只列「接下来」的 3 段。 */
function freeRuns(week) {
  if (!S.mine || !S.partnerSnap) return [];
  const busy = [];
  for (let day = 0; day < 7; day++) {
    const row = [];
    for (let slot = 0; slot < SLOT_COUNT; slot++) row.push(false);
    busy.push(row);
  }
  [S.mine, S.partnerSnap].forEach(function (snapshot) {
    coursesOf(snapshot, week).forEach(function (course) {
      for (let slot = course.slotStart; slot <= course.slotEnd; slot++) {
        busy[course.day][slot] = true;
      }
    });
  });

  const slots = slotsOf();
  const semester = semesterOf();
  const current = S.weekOffset === 0 && !(semester && Number(semester.week) === 0);
  const today = current
    ? dayIndexFromIso(
        (S.mine && S.mine.today) ||
        (S.partnerSnap && S.partnerSnap.today) ||
        todayIso()
      )
    : -1;
  const nowText = current && today >= 0 ? nowRoundedHHMM() : '';
  const nowMinutes = nowText ? minutesOf(nowText) : -1;
  const out = [];

  for (let day = 0; day < 7; day++) {
    if (current && today >= 0 && day < today) continue;
    let index = 0;
    while (index < SLOT_COUNT) {
      if (busy[day][index]) {
        index += 1;
        continue;
      }
      let end = index;
      while (end + 1 < SLOT_COUNT && !busy[day][end + 1]) end += 1;
      let startText = slots.starts[index] || '';
      const endText = slots.ends[end] || '';
      if (startText && endText) {
        if (current && day === today && nowMinutes >= 0) {
          if (minutesOf(endText) <= nowMinutes) {
            index = end + 1;
            continue;
          }
          if (minutesOf(startText) < nowMinutes) startText = nowText;
        }
        out.push({ day: day, start: startText, end: endText });
      }
      index = end + 1;
      if (out.length >= 3) return out;
    }
  }
  return out.slice(0, 3);
}

// ==================== 邀请码 ====================

function inviteDeadline(invite) {
  const at = toMs(invite && invite.expires_at);
  if (at > Date.now()) return at;
  const seconds = Number(invite && invite.expires_in);
  if (isFinite(seconds) && seconds > 0) return Date.now() + seconds * 1000;
  return Date.now() + 5 * 60 * 1000;
}

/**
 * 采用一条邀请。status() 里同一条码只补 deep link，不重置倒计时；
 * 用户主动重新生成时 force = true，按新返回的有效期重算。
 */
function adoptInvite(invite, options) {
  const force = !!(options && options.force);
  const code = normalizeCode(invite && invite.code);
  if (!CODE_RE.test(code)) return false;
  const deadline = inviteDeadline(invite);
  if (code === S.expiredCode) {
    // 本地倒计时到点后，若宿主明确给出新的到期时间，允许同一条码复活；
    // 只靠 expires_in 的兜底值不算，避免把已经过期的码又画出来。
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
    deepLink: String(
      (invite && invite.deep_link) || ('antisit://couple?code=' + code)
    ),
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

  let html = '';
  if (S.banner) html += bannerHtml();
  if (!S.ready) {
    if (!S.banner && S.loading) {
      html += loadingHtml();
    } else {
      html += '<div class="ct-note ct-note--center">暂时读不到配对状态，' +
        (S.banner
          ? '点上方「重试」再试一次。'
          : '<button type="button" class="ct-link" data-act="retry">重试</button>') +
        '</div>';
    }
  } else if (!S.paired) {
    html += unpairedHtml();
  } else {
    html += pairedHtml();
  }

  S.body.innerHTML = html;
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
    '<div class="ct-hero-desc">两台手机连同一个 Wi-Fi / 热点，生成配对码让 TA 扫码，或输入 TA 的配对码。配对后互看课表，自动找出双方都没课的时段；课表只在两台手机之间传输。</div>' +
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
  const semester = semesterOf();
  const count = weekCount(semester);
  const name = S.partnerName || 'TA';
  const initial = firstChar(name);
  let partnerSub = 'TA 打开情侣课表后会自动同步';
  if (S.partnerSnap) {
    const when = fmtUpdated(S.partnerUpdatedAt);
    partnerSub = when === '还没同步' ? 'TA 的课表已同步' : 'TA 的课表 · ' + when;
  }
  const weekSub = semester
    ? (semester.name || '本学期') + (count ? ' · 共 ' + count + ' 周' : '')
    : '还没读到学期信息';
  const prevDisabled = week <= 1;
  const nextDisabled = count > 0 && week >= count;

  return '<section class="au-card ct-partner">' +
    '<div class="ct-partner-avatar" aria-hidden="true">' + esc(initial) + '</div>' +
    '<div class="ct-partner-main">' +
      '<div class="ct-partner-title">和 ' + esc(name) + ' 配对中</div>' +
      '<div class="ct-partner-sub">' + esc(partnerSub) + '</div>' +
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
    '<section class="au-card ct-week-card">' +
      '<div class="ct-weekbar">' +
        '<button type="button" class="ct-week-step" data-act="week-prev"' +
          (prevDisabled ? ' disabled' : '') + '>上一周</button>' +
        '<div class="ct-week-main">' +
          '<div class="ct-week-title">第 ' + week + ' 周</div>' +
          '<div class="ct-week-sub">' + esc(weekSub) + '</div>' +
        '</div>' +
        '<button type="button" class="ct-week-step" data-act="week-next"' +
          (nextDisabled ? ' disabled' : '') + '>下一周</button>' +
      '</div>' +
      '<div class="ct-week-foot">' +
        '<button type="button" class="au-chip' + (S.weekOffset === 0 ? ' active' : '') +
          '" data-act="week-now">回到本周</button>' +
        '<span class="ct-week-hint">' + (week % 2 === 0 ? '双周' : '单周') + '</span>' +
      '</div>' +
      '<div class="ct-seg-slot" data-ref="seg-slot"></div>' +
    '</section>' +
    '<div data-ref="board-wrap">' + boardHtml() + freeHtml() + '</div>';
}

function boardHtml() {
  const week = targetWeek();
  const view = S.view;
  let list = [];
  let missing = null;
  let note = '';

  if (view === 'mine') {
    if (!S.mine) {
      missing = S.busy === 'refresh' || S.pairedLoading
        ? ['正在读取你的课表', '稍等一下。']
        : ['还没读到你的课表', '点右上角刷新重试，或先到课表页同步一次。'];
    } else {
      list = coursesOf(S.mine, week).map(function (course) {
        return Object.assign({}, course, { owner: 'mine' });
      });
    }
  } else if (view === 'ta') {
    if (!S.partnerSnap) {
      missing = ['TA 还没同步课表', 'TA 打开情侣课表后会自动同步。'];
    } else {
      list = coursesOf(S.partnerSnap, week).map(function (course) {
        return Object.assign({}, course, { owner: 'ta' });
      });
    }
  } else {
    const mine = S.mine
      ? coursesOf(S.mine, week).map(function (course) {
          return Object.assign({}, course, { owner: 'mine' });
        })
      : [];
    const partner = S.partnerSnap
      ? coursesOf(S.partnerSnap, week).map(function (course) {
          return Object.assign({}, course, { owner: 'ta' });
        })
      : [];
    list = markHalves(mine, partner);
    if (!S.mine && S.partnerSnap) note = '还没读到你的课表，当前只显示 TA 的课程。';
    else if (S.mine && !S.partnerSnap) note = 'TA 的课表还没同步，当前只显示你的课程。';
    if (!S.mine && !S.partnerSnap) {
      missing = ['还没读到双方的课表', '点右上角刷新重试。'];
    }
  }

  const legends = view === 'merged'
    ? '<span class="ct-legend"><i class="ct-dot ct-dot--mine"></i>我</span>' +
      '<span class="ct-legend"><i class="ct-dot ct-dot--ta"></i>TA</span>'
    : view === 'ta'
      ? '<span class="ct-legend"><i class="ct-dot ct-dot--ta"></i>TA</span>'
      : '<span class="ct-legend"><i class="ct-dot ct-dot--mine"></i>我</span>';

  return '<section class="au-card ct-board-card">' +
    '<div class="ct-board-head">' + legends +
      '<span class="ct-board-count">' + (list.length ? list.length + ' 门课' : '') + '</span>' +
    '</div>' +
    (note ? '<div class="ct-board-note">' + esc(note) + '</div>' : '') +
    (missing
      ? '<div class="au-empty ct-empty">' +
          '<div class="au-empty-title">' + esc(missing[0]) + '</div>' +
          '<div class="au-empty-desc">' + esc(missing[1]) + '</div>' +
        '</div>'
      : gridHtml(list)) +
    '</section>';
}

function gridHtml(courses) {
  const slots = slotsOf();
  const semester = semesterOf();
  const current = S.weekOffset === 0 && !(semester && Number(semester.week) === 0);
  const today = current
    ? dayIndexFromIso(
        (S.mine && S.mine.today) ||
        (S.partnerSnap && S.partnerSnap.today) ||
        todayIso()
      )
    : -1;

  const heads = DAY_SHORT.map(function (label, day) {
    return '<div class="ct-day-head' + (day === today ? ' is-today' : '') +
      '" style="grid-column:' + (day + 2) + '">' + label + '</div>';
  }).join('');

  const times = [];
  for (let slot = 0; slot < SLOT_COUNT; slot++) {
    times.push(
      '<div class="ct-time" style="grid-row:' + (slot + 2) + '">' +
        esc(slots.starts[slot] || '') +
      '</div>'
    );
  }

  const columns = [];
  for (let day = 0; day < 7; day++) {
    columns.push(
      '<div class="ct-day-col' + (day === today ? ' is-today' : '') +
        '" style="grid-column:' + (day + 2) + ';grid-row:2 / span ' + SLOT_COUNT + '">' +
        courseBlocks(courses, day) +
      '</div>'
    );
  }

  return '<div class="ct-grid-scroll"><div class="ct-grid">' +
    '<div class="ct-grid-corner"></div>' +
    heads + times.join('') + columns.join('') +
    '</div></div>';
}

function courseBlocks(courses, day) {
  return courses
    .filter(function (course) { return course.day === day; })
    .sort(function (a, b) {
      return a.slotStart - b.slotStart || a.slotEnd - b.slotEnd;
    })
    .map(function (course) {
      const rows = Math.max(1, course.slotEnd - course.slotStart + 1);
      const classes = ['ct-course', 'ct-course--' + course.owner];
      if (course.half) classes.push('ct-course--half-' + course.half);
      if (rows >= 2) classes.push('ct-course--tall');
      const title = course.name + (course.place ? ' · ' + course.place : '');
      return '<button type="button" class="' + classes.join(' ') + '"' +
        ' style="top: calc(' + course.slotStart + ' * var(--ct-rowh));' +
        ' height: calc(' + rows + ' * var(--ct-rowh) - 3px)"' +
        ' data-act="course" data-name="' + esc(course.name) + '"' +
        ' data-place="' + esc(course.place) + '" data-day="' + course.day + '"' +
        ' data-start="' + course.slotStart + '" data-end="' + course.slotEnd + '"' +
        ' title="' + esc(title) + '">' +
        '<span class="ct-course-name">' + esc(course.name || '未命名课程') + '</span>' +
        '<span class="ct-course-place">' + esc(course.place || '') + '</span>' +
      '</button>';
    })
    .join('');
}

function freeHtml() {
  const week = targetWeek();
  let body;
  if (!S.partnerSnap) {
    body = '<div class="ct-note">TA 打开情侣课表并同步后，这里会算出双方都没课的时段。</div>';
  } else if (!S.mine) {
    body = '<div class="ct-note">还没读到你的课表，暂时算不出共同空闲。</div>';
  } else {
    const runs = freeRuns(week);
    if (!runs.length) {
      body = '<div class="ct-note">这一周没有双方都没课的连续时段。</div>';
    } else {
      body = runs.map(function (run) {
        return '<div class="ct-free-item">' +
          '<span class="ct-free-day">' + DAY_NAMES[run.day] + '</span>' +
          '<span class="ct-free-time">' + esc(run.start) + '–' + esc(run.end) + '</span>' +
        '</div>';
      }).join('');
    }
  }
  return '<section class="au-card ct-free-card">' +
    '<div class="ct-free-head">' +
      '<div class="au-card-title">共同空闲</div>' +
      '<span class="ct-free-sub">第 ' + week + ' 周</span>' +
    '</div>' +
    '<div class="ct-free-list">' + body + '</div>' +
    '</section>';
}

function mountSegmented() {
  const slot = S.body.querySelector('[data-ref="seg-slot"]');
  if (!slot || typeof AntiUI === 'undefined' || !AntiUI.segmented) return;
  const segmented = AntiUI.segmented({
    items: [
      { label: '我', value: 'mine' },
      { label: 'TA', value: 'ta' },
      { label: '合并', value: 'merged' },
    ],
    value: S.view,
    onChange: function (index, value) {
      S.view = value === 'ta' || value === 'merged' ? value : 'mine';
      const wrap = S.body.querySelector('[data-ref="board-wrap"]');
      if (wrap) wrap.innerHTML = boardHtml() + freeHtml();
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
  S.partnerName = status.partner && status.partner.nickname
    ? String(status.partner.nickname)
    : '';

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

/** 配对成功 / 打开页面时：读本机课表 → 上传快照 → 再拉对方数据。 */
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
    text: '解除后双方都看不到对方的课表，当前配对码也会失效。',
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
  const count = weekCount(semesterOf());
  const next = week + delta;
  if (next < 1 || (count && next > count)) return;
  S.weekOffset += delta;
  render();
}

function showCourse(node) {
  const slots = slotsOf();
  const day = Number(node.getAttribute('data-day'));
  const start = Number(node.getAttribute('data-start'));
  const end = Number(node.getAttribute('data-end'));
  const name = node.getAttribute('data-name') || '课程';
  const place = node.getAttribute('data-place') || '';
  let time = '';
  if (slots.starts[start]) {
    time = slots.starts[start] + (slots.ends[end] ? '–' + slots.ends[end] : '');
  } else if (start >= 0 && end >= 0) {
    time = '第 ' + (start + 1) + '–' + (end + 1) + ' 节';
  }
  const parts = [name];
  if (place) parts.push(place);
  parts.push(DAY_NAMES[day] || '');
  parts.push(time);
  ctx.ui.toast(parts.join(' · ').trim());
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
    const node = event.target && event.target.closest
      ? event.target.closest('[data-act]')
      : null;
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
      case 'course':
        showCourse(node);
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

    // 页面关闭 / 插件 reload：清定时器与事件监听，避免页面栈销毁后还在拉数据。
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
