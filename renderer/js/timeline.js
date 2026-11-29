'use strict';
/**
 * 日程时间轴（日 / 周 / 月）—— 回答「今天几点做什么、做到几点、会不会撞车」。
 *
 * 与日历的分工：日历格子看负载（排得下吗），这里看时刻（谁占着 14:00）。
 * 数据全部来自主进程 timeline:instances —— 一次性任务与重复发生日已归一成同一种块，
 * 本模块只负责画轴与交互，**绝不在这里展开重复规则**（那是主进程纯函数的唯一职责）。
 *
 * 约定：#view 是共享容器，事件委托只绑一次；重绘只换局部 DOM；
 * 日期一律 YYYY-MM-DD 字符串比较；所有文案走 tr('中文原文')。
 */
import { api, PRIORITY_COLOR, PRIORITY_TEXT } from './api.js';
import { state, todayStr } from './store.js';
import { t as tr } from './i18n.js';

const DAY_MS = 86400000;
const HOUR_FROM = 0;
const HOUR_TO = 24;
const SLOT_MIN = 30;
const SLOT_H = 26;              // 30 分钟一格的像素高度
const DEFAULT_PREFS = { view: 'day', seenHint: false };
const WEEK_MON = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'].map((s) => tr(s));
const shortWeekLabel = (s) => (/^[\x20-\x7e]+$/.test(s) && s.length > 4 ? s.slice(0, 3) : s);
const WEEK_MON_SHORT = WEEK_MON.map(shortWeekLabel);

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const p2 = (n) => String(n).padStart(2, '0');
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

function parseDay(s) {
  const str = String(s || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return Date.UTC(2000, 0, 1);
  return Date.UTC(Number(str.slice(0, 4)), Number(str.slice(5, 7)) - 1, Number(str.slice(8, 10)));
}
function dateToStr(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
}
function addDays(s, n) { return dateToStr(parseDay(s) + n * DAY_MS); }
function diffDays(a, b) { return Math.round((parseDay(a) - parseDay(b)) / DAY_MS); }
function mondayOf(s) { return addDays(s, -((new Date(parseDay(s)).getUTCDay() + 6) % 7)); }
function monthStart(s) { return `${s.slice(0, 7)}-01`; }
function monthEnd(s) {
  const [y, m] = s.split('-').map(Number);
  return dateToStr(Date.UTC(y, m, 0));
}
function timeToMin(s) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(s || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
function minToTime(n) { return `${p2(Math.floor(n / 60))}:${p2(n % 60)}`; }
function endMin(start, duration) {
  const s = timeToMin(start);
  return s == null ? null : Math.min(24 * 60, s + Math.max(SLOT_MIN, Number(duration) || SLOT_MIN));
}
function fmtRange(start, duration) {
  const s = timeToMin(start);
  if (s == null) return tr('未定时');
  return `${start}–${minToTime(endMin(start, duration))}`;
}
function labelDay(s) {
  const d = new Date(parseDay(s));
  return tr('{m}月{d}日 · {w}', { m: d.getUTCMonth() + 1, d: d.getUTCDate(), w: WEEK_MON[(d.getUTCDay() + 6) % 7] });
}
function safeColor(c) { return /^#[0-9a-f]{3,8}$/i.test(String(c || '')) ? c : PRIORITY_COLOR[1]; }
/**
 * 历史日期整轴只读（FR-14）：一处判据，所有写入口各自再挡一层。
 * 设计文档写明"整轴只读 + 三处点击再挡"，日历视图的 isPastDay 也是这个范式。
 */
function isPast(s) { return !!s && s < todayStr(); }
const PAST_HINT = '历史日期只读：不能添加或更改日程';

/* ---------------- 模块状态 ---------------- */

const ext = { toast: () => {}, render: () => {}, renderSidebar: () => {}, refresh: () => {}, openTaskDetail: () => {} };
export function setTimelineHandlers(h = {}) {
  Object.keys(ext).forEach((k) => { if (typeof h[k] === 'function') ext[k] = h[k]; });
}

const cfg = {
  mode: 'day',
  anchor: todayStr(),
  selected: todayStr(),
  prefs: { ...DEFAULT_PREFS },
  serverPrefs: {},
  instances: [],
  tasks: [],
  rules: [],
  overrides: [],
  drag: null,
  dragEl: null,        // 正在拖的原元素（dragend 时摘掉 is-dragging）
  ghost: null,         // 落点指示块（单例，拖动期间在列内移动）
  dragMoved: false,    // 拖过就不把松手当点击
  needScroll: true,    // 进入视图时滚到当前时刻（paint 后消费一次）
  nowTimer: null,
};
let boundRoot = null;
let pendingMode = null;

/* ---------------- 数据层 ---------------- */

async function loadData() {
  let prefs = null;
  try { prefs = await api.ui.getToolPref('timeline'); } catch (e) { /* 库未就绪时按默认 */ }
  cfg.serverPrefs = prefs && typeof prefs === 'object' ? { ...prefs } : {};
  cfg.prefs = { ...DEFAULT_PREFS, ...cfg.serverPrefs };
  if (!['day', 'week', 'month'].includes(cfg.prefs.view)) cfg.prefs.view = 'day';
  const from = cfg.mode === 'month' ? monthStart(monthStart(cfg.anchor))
    : cfg.mode === 'week' ? mondayOf(cfg.anchor)
      : cfg.anchor;
  const to = cfg.mode === 'month' ? monthEnd(cfg.anchor)
    : cfg.mode === 'week' ? addDays(mondayOf(cfg.anchor), 6)
      : cfg.anchor;
  try { cfg.instances = await api.recurrences.instances({ from, to }); }
  catch (e) { cfg.instances = []; ext.toast(tr('读取日程失败：{msg}', { msg: (e && e.message) || e })); }
  try { cfg.tasks = await api.tasks.list({ status: 'active' }); } catch (e) { cfg.tasks = []; }
  try { cfg.rules = await api.recurrences.list(); } catch (e) { cfg.rules = []; }
  try { cfg.overrides = await api.recurrences.overrides(); } catch (e) { cfg.overrides = []; }
}

async function savePrefs(patch) {
  cfg.prefs = { ...cfg.prefs, ...patch };
  cfg.serverPrefs = { ...cfg.serverPrefs, ...cfg.prefs };
  try { await api.ui.setToolPref('timeline', cfg.serverPrefs); } catch (e) { /* 只读环境不阻断 */ }
}

const byDay = (d) => cfg.instances.filter((x) => x.day === d && x.start);
const dayList = () => {
  if (cfg.mode === 'week') {
    const m = mondayOf(cfg.anchor);
    return Array.from({ length: 7 }, (_, i) => addDays(m, i));
  }
  if (cfg.mode === 'month') {
    const s = parseDay(monthStart(cfg.anchor));
    const e = parseDay(monthEnd(cfg.anchor));
    const out = [];
    for (let t = s; t <= e; t += DAY_MS) out.push(dateToStr(t));
    return out;
  }
  return [cfg.anchor];
};

/* ---------------- 冲突检测 ---------------- */

/** 同日区间相交的两块即冲突（首尾相接不算）；返回互相冲突的 key 集合与当天数量 */
function conflicts() {
  const map = new Map();
  const pairs = new Set();
  for (const x of cfg.instances) {
    if (!x.start) continue;
    const s = timeToMin(x.start);
    if (s == null) continue;
    const int = { key: x.key, day: x.day, from: s, to: endMin(x.start, x.duration) || s + SLOT_MIN };
    const list = map.get(x.day) || [];
    for (const y of list) {
      if (int.from < y.to && y.from < int.to) { pairs.add(int.key); pairs.add(y.key); }
    }
    list.push(int);
    map.set(x.day, list);
  }
  return pairs;
}
const conflictKeys = () => conflicts();

/* ---------------- 视图骨架 ---------------- */

function shellHtml() {
  return `<div class="tl-wrap" data-mode="${cfg.mode}">
    <div class="tl-layout">
      <section class="tl-board">
        <header class="tl-head">
          <div class="tl-nav">
            <button type="button" class="tl-arrow" data-tl-nav="prev" title="${tr('上一天 / 上一周 / 上月')}">‹</button>
            <span class="tl-title"></span>
            <button type="button" class="tl-arrow" data-tl-nav="next" title="${tr('下一天 / 下一周 / 下月')}">›</button>
          </div>
          <div class="tl-head-right">
            <button type="button" class="tl-today" data-tl-nav="today">${tr('今天')}</button>
            <div class="tl-seg">
              <button type="button" data-tl-view="day">${tr('日')}</button>
              <button type="button" data-tl-view="week">${tr('周')}</button>
              <button type="button" data-tl-view="month">${tr('月')}</button>
            </div>
          </div>
        </header>
        <div class="tl-body"></div>
      </section>
      <aside class="tl-side"></aside>
    </div>
  </div>`;
}

function titleText() {
  if (cfg.mode === 'day') return labelDay(cfg.anchor);
  if (cfg.mode === 'week') {
    const m = mondayOf(cfg.anchor);
    return tr('{a} — {b}', { a: m, b: addDays(m, 6) });
  }
  return cfg.anchor.slice(0, 7).replace('-', ' / ');
}

/* ---------------- 绘制 ---------------- */

function paint() {
  const root = document.getElementById('view');
  if (!root) return;
  if (!root.querySelector('.tl-wrap')) root.innerHTML = shellHtml();
  const wrap = root.querySelector('.tl-wrap');
  wrap.dataset.mode = cfg.mode;
  wrap.querySelector('.tl-title').textContent = titleText();
  wrap.querySelectorAll('[data-tl-view]').forEach((b) => {
    b.classList.toggle('is-on', b.dataset.tlView === cfg.mode);
  });
  wrap.querySelector('.tl-body').innerHTML = cfg.mode === 'month' ? monthHtml()
    : gridHtml(cfg.mode === 'week' ? dayList() : [cfg.anchor]);
  paintSide();
  startNowLine();
  scrollToNowOnce();
}

/**
 * 首次进入日程滚到「当前时刻」附近：24 小时轴 1248px，从 00:00 打开等于让用户
 * 先手动滚 400px 才看到今天的事。只在进入视图时做一次，拖动自刷新不会跳。
 */
function scrollToNowOnce() {
  if (!cfg.needScroll) return;
  cfg.needScroll = false;
  const scroller = document.querySelector('.tl-body') || document.getElementById('view');
  if (!scroller) return;
  // 月档没有时间轴，但不能继承上一档的滚动位置，否则周名表头被顶出视野
  if (cfg.mode === 'month') { scroller.scrollTop = 0; return; }
  const col = document.querySelector(`.tl-col[data-tl-day="${todayStr()}"]`) || document.querySelector('.tl-col');
  const body = col && col.querySelector('.tl-col-body');
  if (!body) return;
  const d = new Date();
  const top = ((d.getHours() * 60 + d.getMinutes()) - HOUR_FROM * 60) / SLOT_MIN * SLOT_H;
  const offset = body.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  scroller.scrollTop = Math.max(0, offset + top - scroller.clientHeight / 2);
}

function ticksHtml() {
  let h = '<div class="tl-ticks">';
  for (let t = HOUR_FROM; t < HOUR_TO; t++) {
    h += `<div class="tl-tick" style="top:${(t - HOUR_FROM) * 60 / SLOT_MIN * SLOT_H}px"><span>${p2(t)}:00</span></div>`;
  }
  return `${h}</div>`;
}

function blockHtml(item, compact = false) {
  const s = timeToMin(item.start);
  if (s == null) return '';
  const top = (s - HOUR_FROM * 60) / SLOT_MIN * SLOT_H;
  const dur = Math.max(SLOT_MIN, Number(item.duration) || SLOT_MIN);
  const height = Math.max(SLOT_H - 4, dur / SLOT_MIN * SLOT_H - 4);
  const color = safeColor(item.groupColor || PRIORITY_COLOR[item.priority] || PRIORITY_COLOR[1]);
  // 矮块（≤30 分钟）只有 22px，塞不下「时间 + 标题」两行 → 改单行排版，标题不能被裁掉
  const cls = [
    'tl-block', item.completed ? 'is-done' : '', item.overridden ? 'is-over' : '',
    compact ? 'is-compact' : '', height < 40 ? 'is-short' : '',
  ].filter(Boolean).join(' ');
  return `<div class="${cls}" draggable="true" data-tl-block="${esc(item.key)}"
    style="top:${top}px;height:${height}px;--tl-c:${color}"
    title="${esc(`${item.title} · ${fmtRange(item.start, item.duration)}`)}">
    <span class="tl-block-time">${esc(fmtRange(item.start, item.duration))}</span>
    <span class="tl-block-title">${esc(item.title)}</span>
    ${item.recurring ? '<span class="tl-block-mark" title="' + tr('重复') + '">↻</span>' : ''}
  </div>`;
}

function dayColumnHtml(day, compact = false) {
  const items = byDay(day).sort((a, b) => timeToMin(a.start) - timeToMin(b.start));
  return `<div class="tl-col" data-tl-day="${day}">
    <div class="tl-col-body">
      ${ticksHtml()}
      <div class="tl-slot-grid" data-tl-slot="${day}"></div>
      ${items.map((x) => blockHtml(x, compact)).join('')}
      <div class="tl-now" hidden></div>
    </div>
  </div>`;
}

function gridHtml(days) {
  const week = days.length > 1;
  return `<div class="tl-grid${week ? ' is-week' : ''}">
    ${week ? `<div class="tl-grid-head"><div class="tl-gutter"></div>${days.map((d) => {
      const w = shortWeekLabel(labelDay(d).split('·').pop().trim());
      return `<div class="tl-col-head${d === todayStr() ? ' is-today' : ''}" data-tl-day="${d}">${esc(w)} <small>${Number(d.slice(8))}</small></div>`;
    }).join('')}</div>` : ''}
    <div class="tl-grid-body">
      <div class="tl-gutter">${ticksHtml().replace('<div class="tl-ticks">', '<div class="tl-ticks tl-gutter-ticks">')}</div>
      ${days.map((d) => dayColumnHtml(d, week)).join('')}
    </div>
  </div>`;
}

function monthHtml() {
  const days = dayList();
  const firstDow = (new Date(parseDay(days[0])).getUTCDay() + 6) % 7;
  const pad = Array.from({ length: firstDow }, () => '<div class="tl-mcell is-pad"></div>').join('');
  const cells = days.map((d) => {
    const items = byDay(d).sort((a, b) => timeToMin(a.start) - timeToMin(b.start));
    const cks = conflictKeys();
    const hasConflict = items.some((x) => cks.has(x.key));
    return `<div class="tl-mcell${d === todayStr() ? ' is-today' : ''}${isPast(d) ? ' is-past' : ''}" data-tl-day="${d}">
      <div class="tl-mday">${Number(d.slice(8))}${hasConflict ? '<span class="tl-mwarn" title="' + tr('时间冲突') + '">!</span>' : ''}</div>
      <div class="tl-mchips">${items.slice(0, 2).map((x) => `<span class="tl-mchip" style="--tl-c:${safeColor(x.groupColor)}" title="${esc(`${x.title} · ${fmtRange(x.start, x.duration)}`)}">${esc(x.start)} ${esc(x.title)}</span>`).join('')}
        ${items.length > 2 ? `<span class="tl-mmore">+${items.length - 2}</span>` : ''}</div>
    </div>`;
  }).join('');
  return `<div class="tl-month">
    <div class="tl-mweeks">${WEEK_MON_SHORT.map((w) => `<span>${esc(w)}</span>`).join('')}</div>
    <div class="tl-mgrid">${pad}${cells}</div>
  </div>`;
}

function paintSide() {
  const side = document.querySelector('.tl-side');
  if (!side) return;
  const selected = cfg.mode === 'month' ? cfg.anchor : (cfg.mode === 'week' ? todayStr() : cfg.anchor);
  const items = byDay(selected).sort((a, b) => timeToMin(a.start) - timeToMin(b.start));
  const cks = conflictKeys();
  const conflictCount = items.filter((x) => cks.has(x.key)).length;
  const totalMin = items.reduce((n, x) => n + (Math.max(SLOT_MIN, Number(x.duration) || SLOT_MIN)), 0);
  const pool = cfg.tasks.filter((t) => !t.schedule_start && !t.completed).slice(0, 12);
  side.innerHTML = `<div class="tl-side-card">
      <div class="tl-side-title">${tr('当日')} <span>${items.length} ${tr('项')} · ${(totalMin / 60).toFixed(1)}h</span></div>
      <div class="tl-side-list">
        ${items.length ? items.map((x) => `<div class="tl-side-item${cks.has(x.key) ? ' is-conflict' : ''}" data-tl-pick="${esc(x.key)}">
          <i style="background:${safeColor(x.groupColor || PRIORITY_COLOR[x.priority])}"></i>
          <span class="tl-side-name">${esc(x.title)}</span>
          <span class="tl-side-time">${esc(fmtRange(x.start, x.duration))}</span>
        </div>`).join('') : `<div class="tl-empty">${tr('这天还没有定时的安排')}</div>`}
      </div>
      ${conflictCount ? `<div class="tl-conflict"><b>${conflictCount}</b> ${tr('处时间冲突 · 需要你决定怎么改')}</div>` : ''}
    </div>
    <div class="tl-side-card tl-pool">
      <div class="tl-side-title">${tr('待定时池')} <span>${pool.length}</span></div>
      <div class="tl-pool-list">
        ${pool.length ? pool.map((t) => `<div class="tl-pool-item" data-tl-pool="${t.id}" draggable="true">${esc(t.title)}</div>`).join('')
    : `<div class="tl-empty">${tr('没有待定时的任务')}</div>`}
      </div>
      <div class="tl-pool-hint">${tr('拖到时间轴上即可定时')}</div>
    </div>`;
}

/* ---------------- 现在线 ---------------- */

function startNowLine() {
  stopNowLine();
  if (cfg.mode === 'month') return;
  const paintNow = () => {
    const d = new Date();
    const min = d.getHours() * 60 + d.getMinutes();
    const top = (min - HOUR_FROM * 60) / SLOT_MIN * SLOT_H;
    document.querySelectorAll('.tl-col[data-tl-day]').forEach((col) => {
      const line = col.querySelector('.tl-now');
      if (!line) return;
      const on = col.dataset.tlDay === todayStr() && top >= 0 && top <= 24 * 60 / SLOT_MIN * SLOT_H;
      line.hidden = !on;
      if (on) line.style.top = `${top}px`;
    });
  };
  paintNow();
  cfg.nowTimer = setInterval(paintNow, 60000);
}
function stopNowLine() {
  if (cfg.nowTimer) { clearInterval(cfg.nowTimer); cfg.nowTimer = null; }
}

/* ---------------- 交互 ---------------- */

function go(step) {
  if (cfg.mode === 'day') cfg.anchor = addDays(cfg.anchor, step);
  else if (cfg.mode === 'week') cfg.anchor = addDays(cfg.anchor, step * 7);
  else {
    const d = new Date(parseDay(monthStart(cfg.anchor)));
    cfg.anchor = dateToStr(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + step, 1));
  }
  cfg.selected = cfg.anchor;
  refresh();
}

async function setMode(mode) {
  if (!['day', 'week', 'month'].includes(mode) || mode === cfg.mode) return;
  cfg.mode = mode;
  cfg.needScroll = true;   // 切档后按新档位重新定位（月档回顶部，日/周档回到当前时刻）
  await savePrefs({ view: mode });
  refresh();
}

async function refresh() {
  await loadData();
  paint();
}

/**
 * 时刻编辑弹窗：重复任务必须选「仅这一次 / 整条规则」。
 * 新增时多一个名称输入（FR-11：点空白填标题，不再硬编码「新日程」）；
 * 编辑时多一个「取消这条日程」按钮（一次性清时刻回池，重复项跳过这一天）。
 */
function openTimeEditor(item, presetStart, presetDuration) {
  const start = presetStart || item?.start || '09:00';
  const duration = presetDuration || item?.duration || 30;
  const recurring = !!item?.recurring;
  const day = item?.day || cfg.anchor;
  const html = `<div class="tl-edit">
    ${item ? '' : `<div class="tl-edit-row"><label for="tl-title">${tr('名称')}</label>
      <input type="text" id="tl-title" maxlength="80" placeholder="${tr('给这个日程起个名字')}" /></div>`}
    <div class="tl-edit-row"><label>${tr('时间点')}</label><input type="time" id="tl-start" value="${esc(start)}" /></div>
    <div class="tl-edit-row"><label>${tr('持续')}</label>
      <select id="tl-dur">
        ${[15, 30, 45, 60, 90, 120].map((n) => `<option value="${n}"${n === duration ? ' selected' : ''}>${n} ${tr('分钟')}</option>`).join('')}
        <option value="custom"${![15, 30, 45, 60, 90, 120].includes(duration) ? ' selected' : ''}>${tr('自定义')}</option>
      </select>
      <input type="number" id="tl-dur-custom" min="5" max="480" value="${esc(duration)}" ${[15, 30, 45, 60, 90, 120].includes(duration) ? 'hidden' : ''} />
    </div>
    ${recurring ? `<div class="tl-edit-scope">
      <label><input type="radio" name="tl-scope" value="once" checked /> ${tr('仅这一天（{d}）', { d: day })}</label>
      <label><input type="radio" name="tl-scope" value="rule" /> ${tr('整条规则（以后都这样）')}</label>
    </div>` : ''}
    <div class="tl-edit-note">${recurring
    ? tr('重复事项的时刻由规则派生。选「仅这一天」只改这一天，不影响其他日期。')
    : tr('到点提醒与日程时刻互不影响；改时刻不会改提醒。')}</div>
  </div>`;
  return new Promise((resolve) => {
    import('./modal.js').then(({ openPanelModal }) => {
      let canceled = false;
      openPanelModal({
        title: item ? tr('改时间 · {title}', { title: item.title }) : tr('新增日程'),
        html,
        okText: item ? tr('保存') : tr('创建'),
        extraButtons: item ? [{
          label: tr('取消这条日程'),
          handler: async (mask, closeModal) => {
            if (isPast(day)) return tr(PAST_HINT);
            try {
              await cancelSchedule(item);
              canceled = true;
              closeModal();
            } catch (e) { return tr('取消失败：{msg}', { msg: (e && e.message) || e }); }
          },
        }] : [],
        onSubmit: async (mask) => {
          const titleEl = mask.querySelector('#tl-title');
          const title = titleEl ? titleEl.value.trim() : '';
          if (titleEl && !title) return tr('请输入日程名称');
          const s = mask.querySelector('#tl-start').value;
          const sel = mask.querySelector('#tl-dur').value;
          const dur = sel === 'custom' ? Number(mask.querySelector('#tl-dur-custom').value) : Number(sel);
          if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) return tr('时间点格式为 HH:mm');
          const scope = mask.querySelector('input[name="tl-scope"]:checked')?.value || 'once';
          resolve({ start: s, duration: Math.min(480, Math.max(5, dur || 30)), scope, title });
          // 不能 return true：openPanelModal 把非空返回值当「校验错误」，结果是红字 "true" 且不关窗
        },
        onClose: () => resolve(canceled ? { action: 'canceled' } : null),
      });
    }).catch((e) => { ext.toast(String(e && e.message || e)); resolve(null); });
  });
}

/**
 * 取消某一天已安排的日程：
 * 一次性 → 清空 schedule_start，任务回到待定时池（可再拖回）；
 * 重复 → 写 recurrence_skips 跳过这一天，其他发生日照旧（重复事项面板可恢复）。
 * 两者都不删任务本身，取消的是「这次排期」，不是数据。
 */
async function cancelSchedule(item) {
  if (item.recurring) {
    await api.recurrences.skipDay(item.ruleId, item.day);
    ext.toast(tr('已取消这一天，其他日期不受影响'));
  } else {
    await api.tasks.update(item.taskId, { scheduleStart: null });
    ext.toast(tr('已取消日程，任务回到待定时池'));
  }
}

async function editBlock(item) {
  if (isPast(item.day)) { ext.toast(tr(PAST_HINT)); return; }
  const picked = await openTimeEditor(item);
  if (!picked) return;
  // 弹窗里点的是「取消这条日程」：写库已在弹窗内完成，这里只负责收尾刷新
  if (picked.action === 'canceled') { await refresh(); ext.refresh(); return; }
  try {
    if (item.recurring && picked.scope === 'once') {
      await api.recurrences.setOverride(item.ruleId, item.day,
        { scheduleStart: picked.start, durationMin: picked.duration, today: item.day });
    } else if (item.recurring) {
      const rule = cfg.rules.find((r) => Number(r.id) === Number(item.ruleId));
      const base = rule && rule.rule ? rule.rule : {};
      await api.recurrences.update(item.ruleId, {
        rule: { ...base, startTime: picked.start, durationMin: picked.duration },
        clearOverrides: true,
        today: item.day,
      });
    } else {
      await api.tasks.update(item.taskId, { scheduleStart: picked.start, durationMin: picked.duration });
    }
    ext.toast(picked.scope === 'once' ? tr('已改这一天') : tr('已保存'));
    await refresh();
    ext.refresh();
  } catch (e) { ext.toast(tr('保存失败：{msg}', { msg: (e && e.message) || e })); }
}

async function addAt(day, start) {
  // 所有新增入口的单一判据：历史日期不许排新日程（FR-14）
  if (isPast(day)) { ext.toast(tr(PAST_HINT)); return; }
  const picked = await openTimeEditor(null, start, 30);
  if (!picked) return;
  try {
    await api.tasks.create({
      title: picked.title, planStart: day, planEnd: day,
      scheduleStart: picked.start, durationMin: picked.duration,
    });
    ext.toast(tr('已新增日程'));
    await refresh();
    ext.refresh();
  } catch (e) { ext.toast(tr('新增失败：{msg}', { msg: (e && e.message) || e })); }
}

/**
 * 五个事件处理器必须是具名函数：disposeTimeline 要用同一引用 removeEventListener。
 * 曾只把 boundRoot 置空而没摘监听，切走再进来同一 #view 上会累积 N 套处理器 ——
 * 一次点击被处理 N 次：箭头跳 N 天、弹窗开 N 层（所以要点两次遮罩才关）。
 */
async function onClick(e) {
    // 拖拽刚结束的那一下不当作点击（否则拖完立刻弹出改时间弹窗）
    if (cfg.dragMoved) { cfg.dragMoved = false; return; }
    const nav = e.target.closest('[data-tl-nav]');
    if (nav) {
      const a = nav.dataset.tlNav;
      if (a === 'today') { cfg.anchor = todayStr(); cfg.selected = cfg.anchor; await refresh(); }
      else go(a === 'prev' ? -1 : 1);
      return;
    }
    const view = e.target.closest('[data-tl-view]');
    if (view) { await setMode(view.dataset.tlView); return; }
    const pick = e.target.closest('[data-tl-pick], [data-tl-block]');
    if (pick) {
      const key = pick.dataset.tlPick || pick.dataset.tlBlock;
      const item = cfg.instances.find((x) => x.key === key);
      if (item) await editBlock(item);
      return;
    }
    const cell = e.target.closest('[data-tl-day]');
    if (cell && e.target.closest('.tl-slot-grid')) {
      const rect = e.target.closest('.tl-col-body').getBoundingClientRect();
      const min = clamp(Math.round(((e.clientY - rect.top) / SLOT_H) * SLOT_MIN / 30) * 30
        + HOUR_FROM * 60, 0, 24 * 60 - SLOT_MIN);
      await addAt(cell.dataset.tlDay, minToTime(min));
    }
}

function onDragStart(e) {
    const block = e.target.closest('[data-tl-block]');
    if (block) {
      const item = cfg.instances.find((x) => x.key === block.dataset.tlBlock);
      if (!item) return;
      cfg.drag = { kind: 'move', item };
      cfg.dragEl = block;
      cfg.dragMoved = false;
      block.classList.add('is-dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        try { e.dataTransfer.setData('text/plain', String(item.key)); } catch (_) {}
      }
      return;
    }
    const poolItem = e.target.closest('[data-tl-pool]');
    if (poolItem) {
      cfg.drag = { kind: 'pool', taskId: Number(poolItem.dataset.tlPool) };
      cfg.dragEl = poolItem;
      cfg.dragMoved = false;
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'copy';
        try { e.dataTransfer.setData('text/plain', 'pool'); } catch (_) {}
      }
    }
}

function onDragOver(e) {
    if (!cfg.drag || cfg.mode === 'month') return;
    const col = e.target.closest('.tl-col[data-tl-day]');
    if (!col) return;
    // 历史列不接收排期：不 preventDefault 就等于告诉浏览器这里不能 drop，
    // 同时撤掉上一列残留的落点框，避免"看着能放、放了没反应"
    if (isPast(col.dataset.tlDay)) { clearGhost(); return; }
    e.preventDefault();
    cfg.dragMoved = true;
    if (e.dataTransfer) e.dataTransfer.dropEffect = cfg.drag.kind === 'pool' ? 'copy' : 'move';
    const dur = dragDuration();
    const t = dropMinutes(col, e.clientY, dur);
    if (!t) return;
    paintGhost(col, t.min, dur);
}

async function onDrop(e) {
    const drag = cfg.drag;
    const col = e.target.closest('.tl-col[data-tl-day]');
    if (!drag || !col) { endDragVisual(); return; }
    e.preventDefault();
    const dur = dragDuration();
    const t = dropMinutes(col, e.clientY, dur);
    const day = col.dataset.tlDay;
    endDragVisual();
    // dragover 已拦一层；这里再挡一次（键盘拖放 / 旧 DOM / 直接派发 drop 都不该写历史）
    if (isPast(day)) { ext.toast(tr(PAST_HINT)); return; }
    if (!t) return;
    const start = minToTime(t.min);
    if (drag.kind === 'pool') {
      try {
        await api.tasks.update(drag.taskId, {
          planStart: day, planEnd: day, scheduleStart: start, durationMin: SLOT_MIN,
        });
        ext.toast(tr('已放到 {range}', { range: rangeText(t.min, SLOT_MIN) }));
        await refresh(); ext.refresh();
      } catch (err) { ext.toast(tr('移动失败：{msg}', { msg: (err && err.message) || err })); }
      return;
    }
    // 原地放下：不做任何写入
    if (drag.item.day === day && drag.item.start === start) return;
    await applyMove(drag.item, day, start);
}

/** 先摘后绑：无论进出视图多少次，同一 #view 上永远只有一套处理器 */
function bind() {
  const root = document.getElementById('view');
  if (!root) return;
  unbind();
  boundRoot = root;
  root.addEventListener('click', onClick);
  root.addEventListener('dragstart', onDragStart);
  root.addEventListener('dragover', onDragOver);
  root.addEventListener('dragend', endDragVisual);
  root.addEventListener('drop', onDrop);
}

function unbind() {
  if (!boundRoot) return;
  boundRoot.removeEventListener('click', onClick);
  boundRoot.removeEventListener('dragstart', onDragStart);
  boundRoot.removeEventListener('dragover', onDragOver);
  boundRoot.removeEventListener('dragend', endDragVisual);
  boundRoot.removeEventListener('drop', onDrop);
  boundRoot = null;
}

/**
 * 收尾拖动状态。
 * dragMoved 必须自己定时解锁：拖到窗外 / Esc 取消时 dragend 可能不触发，
 * 若靠「下一次点击来消费」这个标记，之后第一次点击就会被白白吞掉。
 * 120ms 足够覆盖 drop → dragend → click 的真实顺序（拖拽本身不产生 click）。
 */
function endDragVisual() {
  clearGhost();
  if (cfg.dragEl) cfg.dragEl.classList.remove('is-dragging');
  cfg.dragEl = null;
  cfg.drag = null;
  setTimeout(() => { cfg.dragMoved = false; }, 120);
}

const SNAP_MIN = 15;   // 拖动吸附粒度：一刻钟，比 30 分钟的绘制网格更细

const rangeText = (minStart, dur) => `${minToTime(minStart)} – ${minToTime(minStart + dur)}`;

function dragDuration() {
  if (cfg.drag && cfg.drag.kind === 'move') {
    return Math.max(SLOT_MIN, Number(cfg.drag.item.duration) || SLOT_MIN);
  }
  return SLOT_MIN;
}

/** clientY → 吸附后的开始分钟（含「放不下就顶到边界」的钳制） */
function dropMinutes(col, clientY, dur) {
  const body = col.querySelector('.tl-col-body');
  if (!body) return null;
  const rect = body.getBoundingClientRect();
  const raw = ((clientY - rect.top) / SLOT_H) * SLOT_MIN;
  const maxStart = Math.max(0, 24 * 60 - dur);
  return { min: clamp(Math.round(raw / SNAP_MIN) * SNAP_MIN, 0, maxStart), body };
}

/** 落点指示：半透明虚线框 + 实时时间段，跟随鼠标所在的列 */
function paintGhost(col, min, dur) {
  const body = col.querySelector('.tl-col-body');
  if (!body) return;
  if (!cfg.ghost) {
    cfg.ghost = document.createElement('div');
    cfg.ghost.className = 'tl-ghost';
  }
  if (cfg.ghost.parentNode !== body) body.appendChild(cfg.ghost);
  cfg.ghost.style.top = `${(min / SLOT_MIN) * SLOT_H}px`;
  cfg.ghost.style.height = `${Math.max(SLOT_H - 4, (dur / SLOT_MIN) * SLOT_H - 4)}px`;
  cfg.ghost.textContent = rangeText(min, dur);
}

function clearGhost() {
  if (cfg.ghost && cfg.ghost.parentNode) cfg.ghost.parentNode.removeChild(cfg.ghost);
  cfg.ghost = null;
}

/**
 * 把一块日程挪到「某天的某个时刻」。
 * 重复事项的时刻由规则派生，只能通过单次例外改当天（跨天移动会产生「凭空多一次」，拒绝）；
 * 一次性事项直接写 tasks 的 plan/schedule 字段。
 */
async function applyMove(item, day, start) {
  const dur = Math.max(SLOT_MIN, Number(item.duration) || SLOT_MIN);
  try {
    if (item.recurring) {
      if (day !== item.day) { ext.toast(tr('重复事项只能在本日内调整时段')); return; }
      await api.recurrences.setOverride(item.ruleId, day,
        { scheduleStart: start, durationMin: dur, today: day });
    } else {
      await api.tasks.update(item.taskId,
        { planStart: day, planEnd: day, scheduleStart: start, durationMin: dur });
    }
    ext.toast(tr('已移动到 {range}', { range: rangeText(timeToMin(start), dur) }));
    await refresh();
    ext.refresh();
  } catch (e) {
    ext.toast(tr('移动失败：{msg}', { msg: (e && e.message) || e }));
  }
}

/* ---------------- 生命周期 ---------------- */

export async function openTimeline(mode, date = '') {
  pendingMode = ['day', 'week', 'month'].includes(mode) ? mode : null;
  cfg.anchor = date || todayStr();
  cfg.selected = cfg.anchor;
  cfg.needScroll = true;
  if (pendingMode) cfg.mode = pendingMode;
  state.view = 'timeline';
  state.editingTaskId = null;
  state.addingTask = false;
  ext.renderSidebar();
  await ext.render();
}

export function backToList(view = 'today') {
  state.view = ['today', 'upcoming', 'unfinished', 'all', 'completed', 'archived'].includes(view) ? view : 'today';
  ext.renderSidebar();
  ext.render();
}

export async function renderTimeline() {
  bind();
  if (pendingMode) { cfg.mode = pendingMode; pendingMode = null; }
  await loadData();
  paint();
}

export function disposeTimeline() {
  stopNowLine();
  clearGhost();
  if (cfg.dragEl) cfg.dragEl.classList.remove('is-dragging');
  cfg.dragEl = null;
  cfg.drag = null;
  cfg.dragMoved = false;
  unbind();
}
