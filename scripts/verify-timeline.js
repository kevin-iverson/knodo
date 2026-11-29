'use strict';
/**
 * 日程时间轴端到端验证。
 * 用法：npm run verify:timeline
 *
 * 覆盖：入口 + 三档 + 时刻/时长 + 单次例外 + 冲突只提示 + i18n 词条 + 模块约定。
 * 必须真跑 Electron：入口路由、事件委托、模态交互、主题令牌都只在真实渲染层成立。
 */
const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const root = path.join(__dirname, '..');
const port = '9493';
const profile = path.join(os.tmpdir(), `knodo-timeline-${Date.now()}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const electronBin = require('electron');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;

const child = spawn(electronBin, [
  root,
  `--remote-debugging-port=${port}`,
  '--remote-allow-origins=*',
  `--user-data-dir=${profile}`,
  '--disable-gpu',
], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });

let log = '';
child.stdout.on('data', (b) => { log += b.toString(); });
child.stderr.on('data', (b) => { log += b.toString(); });

function cleanup() {
  try { execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore' }); } catch (_) {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {}
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = (e) => reject(new Error(`WS 失败：${e && e.message}`));
  });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (!msg.id || !pending.has(msg.id)) return;
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error)));
    else resolve(msg.result);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  return {
    send,
    evaluate: (expression) => send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      .then((r) => {
        if (r.exceptionDetails) {
          const d = r.exceptionDetails.exception && r.exceptionDetails.exception.description;
          throw new Error('页面异常：' + (d || r.exceptionDetails.text));
        }
        return r.result && r.result.value;
      }),
    close: () => ws.close(),
  };
}

async function waitPage() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await res.json();
      const t = list.find((x) => x.type === 'page' && /index\.html/.test(x.url));
      if (t) return t;
    } catch (_) {}
    await sleep(300);
  }
  throw new Error('CDP 连接超时');
}

(async () => {
  const results = [];
  const ok = (name, pass, extra) => {
    results.push({ name, pass: !!pass });
    console.log(`${pass ? '✓' : '✗'} ${name}${extra == null ? '' : `  ${String(extra).slice(0, 260)}`}`);
  };
  let page = null;
  try {
    const target = await waitPage();
    page = await connect(target.webSocketDebuggerUrl);
    await sleep(1500);

    /* ---------- 数据 ---------- */
    const seeded = await page.evaluate(`(async () => {
      const p2 = (n) => String(n).padStart(2, '0');
      const iso = (d) => d.getFullYear() + '-' + p2(d.getMonth()+1) + '-' + p2(d.getDate());
      const now = new Date();
      const today = iso(now);
      const t1 = await window.api.tasks.create({ title: '日程-晨间配液', planStart: today, planEnd: today, scheduleStart: '08:00', durationMin: 30 });
      const t2 = await window.api.tasks.create({ title: '日程-写周报', planStart: today, planEnd: today, scheduleStart: '14:00', durationMin: 90 });
      const t3 = await window.api.tasks.create({ title: '日程-未定时', planStart: today, planEnd: today });
      const rule = await window.api.recurrences.create({
        title: '日程-实验A', today, startDate: today,
        rule: { freq: 'daily', interval: 1, startTime: '10:00', durationMin: 60, reminderTime: '' },
      });
      const inst = await window.api.recurrences.instances({ from: today, to: today });
      return { today, t1: t1.id, t2: t2.id, t3: t3.id, rule: rule.id,
        t1s: t1.schedule_start, t1d: t1.duration_min, t3s: t3.schedule_start,
        ruleS: rule.rule && rule.rule.startTime, ruleD: rule.rule && rule.rule.durationMin,
        instCount: inst.length, taskInst: inst.filter((x) => !x.recurring).length,
        ruleInst: inst.filter((x) => x.recurring).length };
    })()`);
    ok('造数据：一次性时刻/时长落库', seeded.t1s === '08:00' && seeded.t1d === 30, JSON.stringify(seeded));
    ok('造数据：无时刻任务不写字段', seeded.t3s == null, `t3.schedule_start=${seeded.t3s}`);
    ok('造数据：规则时刻/时长落库', seeded.ruleS === '10:00' && seeded.ruleD === 60);
    ok('实例展开：一次性 + 重复', seeded.instCount >= 3 && seeded.taskInst >= 2 && seeded.ruleInst >= 1,
      `count=${seeded.instCount} oneoff=${seeded.taskInst} recur=${seeded.ruleInst}`);

    /* ---------- 入口 / 视图 ---------- */
    const nav = await page.evaluate(`(() => {
      const b = document.querySelector('.nav-item[data-view="timeline"]');
      return { exists: !!b, isNavItem: !!(b && b.classList.contains('nav-item')),
        nextToCalendar: !!(b && b.previousElementSibling && b.previousElementSibling.dataset.view === 'calendar') };
    })()`);
    ok('入口紧挨日历且为 nav-item', nav.exists && nav.isNavItem && nav.nextToCalendar, JSON.stringify(nav));

    await page.evaluate(`document.querySelector('.nav-item[data-view="timeline"]').click()`);
    await sleep(600);
    const view = await page.evaluate(`(() => ({
      wrap: !!document.querySelector('.tl-wrap'),
      mode: document.querySelector('.tl-wrap') && document.querySelector('.tl-wrap').dataset.mode,
      blocks: document.querySelectorAll('.tl-block').length,
      ticks: document.querySelectorAll('.tl-tick').length,
      side: !!document.querySelector('.tl-side'),
      pool: document.querySelectorAll('.tl-pool-item').length,
      title: document.getElementById('view-title').textContent,
    }))()`);
    ok('日程视图默认日档渲染', view.wrap && view.mode === 'day', JSON.stringify(view));
    // 日档有两套刻度：左侧 gutter 一列 + 时间轴主体一列
    ok('时间轴刻度 00–23', view.ticks === 48, `ticks=${view.ticks}`);
    ok('时间块已画出', view.blocks >= 3, `blocks=${view.blocks}`);
    ok('待定时池含无时刻任务', view.pool >= 1, `pool=${view.pool}`);
    ok('视图标题为「日程」', /日程/.test(view.title), view.title);

    const labels = await page.evaluate(`Array.from(document.querySelectorAll('.tl-block-time')).map((e) => e.textContent)`);
    ok('块内显示开始–结束时刻', labels.some((s) => s.includes('14:00–15:30')), JSON.stringify(labels));

    /* ---------- 三档切换 ---------- */
    await page.evaluate(`document.querySelector('[data-tl-view="week"]').click()`);
    await sleep(500);
    const week = await page.evaluate(`(() => ({
      mode: document.querySelector('.tl-wrap').dataset.mode,
      cols: document.querySelectorAll('.tl-col[data-tl-day]').length,
    }))()`);
    ok('周档 7 列时间轴', week.mode === 'week' && week.cols === 7, JSON.stringify(week));

    await page.evaluate(`document.querySelector('[data-tl-view="month"]').click()`);
    await sleep(500);
    const month = await page.evaluate(`(() => ({
      mode: document.querySelector('.tl-wrap').dataset.mode,
      cells: document.querySelectorAll('.tl-mcell:not(.is-pad)').length,
      chips: document.querySelectorAll('.tl-mchip').length,
    }))()`);
    ok('月档日期格 + 时刻胶囊', month.mode === 'month' && month.cells >= 28 && month.chips >= 3, JSON.stringify(month));

    /* ---------- 冲突只提示、不自动改 ---------- */
    const conflict = await page.evaluate(`(async () => {
      const p2 = (n) => String(n).padStart(2, '0');
      const iso = (d) => d.getFullYear() + '-' + p2(d.getMonth()+1) + '-' + p2(d.getDate());
      const today = iso(new Date());
      const a = await window.api.tasks.create({ title: '冲突-A', planStart: today, planEnd: today, scheduleStart: '16:00', durationMin: 90 });
      const b = await window.api.tasks.create({ title: '冲突-B', planStart: today, planEnd: today, scheduleStart: '16:30', durationMin: 30 });
      const before = await window.api.tasks.get(b.id);
      document.querySelector('[data-tl-view="day"]').click();
      await new Promise((r) => setTimeout(r, 600));
      const warn = document.querySelector('.tl-conflict');
      const after = await window.api.tasks.get(b.id);
      return { warn: !!warn, warnText: warn ? warn.textContent : '',
        before: before.schedule_start, after: after.schedule_start };
    })()`);
    ok('冲突提示出现', conflict.warn && /冲突/.test(conflict.warnText), JSON.stringify(conflict));
    ok('系统不自动挪动冲突安排', conflict.before === conflict.after && conflict.after === '16:30');

    /* ---------- 单次例外：只改一天 ---------- */
    const override = await page.evaluate(`(async () => {
      const p2 = (n) => String(n).padStart(2, '0');
      const iso = (d) => d.getFullYear() + '-' + p2(d.getMonth()+1) + '-' + p2(d.getDate());
      const today = iso(new Date());
      const tomorrow = iso(new Date(Date.now() + 86400000));
      const rid = ${seeded.rule};
      await window.api.recurrences.setOverride(rid, today, { scheduleStart: '11:00', durationMin: 45, today });
      const list = await window.api.recurrences.overrides(rid);
      const inst = await window.api.recurrences.instances({ from: today, to: tomorrow });
      return {
        count: list.length,
        dayStart: list.find((x) => x.occurrence_date === today)?.schedule_start,
        dayDur: list.find((x) => x.occurrence_date === today)?.duration_min,
        instDay: inst.find((x) => x.day === today && x.recurring)?.start,
        instNext: inst.find((x) => x.day === tomorrow && x.recurring)?.start,
      };
    })()`);
    ok('单次例外已持久化', override.count === 1 && override.dayStart === '11:00' && override.dayDur === 45,
      JSON.stringify(override));
    ok('实例：当天用例外值', override.instDay === '11:00', `instDay=${override.instDay}`);
    ok('实例：次日不受影响', override.instNext === '10:00', `instNext=${override.instNext}`);

    /* ---------- 引导页 / i18n / 架构约束 ---------- */
    const staticOk = await page.evaluate(`(async () => {
      const src = await (await fetch('js/timeline.js')).text();
      const css = await (await fetch('css/timeline.css')).text();
      const en = await (await fetch('js/locale-en.js')).text();
      return {
        noReverseImport: !src.includes("./ui.js") && !src.includes("'./ui.js'"),
        hasHandlers: src.includes('setTimelineHandlers'),
        hasDispose: src.includes('disposeTimeline'),
        noBitmap: !css.includes('url('),
        hasNowLine: css.includes('.tl-now'),
        hasConflictCss: css.includes('color-mix'),
        i18n: ['日程','待定时池','整条规则（以后都这样）','处时间冲突 · 需要你决定怎么改']
          .every((k) => en.includes("'" + k + "'")),
      };
    })()`);
    ok('timeline.js 不反向 import ui.js', staticOk.noReverseImport);
    ok('回调注入 + 退出清理齐备', staticOk.hasHandlers && staticOk.hasDispose);
    ok('样式无位图 + 有现在线', staticOk.noBitmap && staticOk.hasNowLine && staticOk.hasConflictCss);
    ok('i18n 关键词条已补英文', staticOk.i18n);

    const runtimeErrors = await page.evaluate(`window.__testErrors || []`);
    ok('运行期无未捕获异常', (!runtimeErrors || runtimeErrors.length === 0), JSON.stringify(runtimeErrors));
  } catch (e) {
    ok('执行异常', false, (e && e.stack) || String(e));
  } finally {
    if (page) { try { page.close(); } catch (_) {} }
    cleanup();
  }
  const passed = results.filter((r) => r.pass).length;
  console.log(`\n${passed}/${results.length} 通过`);
  process.exit(passed === results.length ? 0 : 1);
})();
