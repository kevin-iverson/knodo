'use strict';
/**
 * 日程时间轴「拖动移动」端到端验证。
 * 用法：npm run verify:timeline-drag
 *
 * 覆盖：块可拖 → 落点实时标注时间段 → 松手落库（时长不变）
 *      → 拖拽不吃点击 → 一次性事项可跨天 → 重复事项跨天被拒且不多出一次。
 * 必须真跑 Electron：dragstart/dragover/drop 与吸附坐标只在真实渲染层成立。
 */
const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const root = path.join(__dirname, '..');
const port = '9494';
const profile = path.join(os.tmpdir(), `knodo-tl-drag-${Date.now()}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;

const child = spawn(require('electron'), [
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

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.onerror = () => reject(new Error('WebSocket 连接失败'));
    ws.onopen = () => {
      let seq = 0;
      const pending = new Map();
      const errs = [];
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.method === 'Runtime.exceptionThrown') {
          const d = msg.params.exceptionDetails;
          errs.push((d.exception && d.exception.description) || d.text);
          return;
        }
        if (!msg.id || !pending.has(msg.id)) return;
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      };
      const send = (method, params = {}) => new Promise((res, rej) => {
        const id = ++seq;
        pending.set(id, { resolve: res, reject: rej });
        ws.send(JSON.stringify({ id, method, params }));
      });
      resolve({
        send,
        errs,
        evaluate: (expression) => send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
          .then((r) => {
            if (r.exceptionDetails) {
              const d = r.exceptionDetails.exception && r.exceptionDetails.exception.description;
              throw new Error('页面异常：' + (d || r.exceptionDetails.text));
            }
            return r.result && r.result.value;
          }),
        close: () => ws.close(),
      });
    };
  });
}

(async () => {
  const results = [];
  const ok = (name, pass, extra) => {
    results.push({ name, pass: !!pass });
    console.log(`${pass ? '✓' : '✗'} ${name}${extra == null ? '' : `  ${String(extra).slice(0, 220)}`}`);
  };
  let page = null;
  try {
    const target = await waitPage();
    page = await connect(target.webSocketDebuggerUrl);
    await sleep(1500);

    /* ---------- 造数据 ---------- */
    const seeded = await page.evaluate(`(async () => {
      const p2 = (n) => String(n).padStart(2, '0');
      const iso = (d) => d.getFullYear() + '-' + p2(d.getMonth()+1) + '-' + p2(d.getDate());
      const now = new Date();
      const today = iso(now);
      const tmr = iso(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
      const t1 = await window.api.tasks.create({ title: '拖动-写周报', planStart: today, planEnd: today, scheduleStart: '10:00', durationMin: 90 });
      await window.api.tasks.create({ title: '拖动-池子任务', planStart: today, planEnd: today });
      const t2 = await window.api.tasks.create({ title: '拖动-单次事项', planStart: today, planEnd: today, scheduleStart: '09:00', durationMin: 60 });
      // 跨天测试必须用「未来日期」：历史日期整轴只读（FR-14），拖过去本来就该被拒
      const t3 = await window.api.tasks.create({ title: '拖动-跨天源', planStart: tmr, planEnd: tmr, scheduleStart: '09:00', durationMin: 60 });
      const r = await window.api.recurrences.create({ title: '拖动-重复事项', today, startDate: today,
        rule: { freq: 'daily', interval: 1, startTime: '11:00', durationMin: 60, reminderTime: '' } });
      return { today, tmr, t1: t1.id, t2: t2.id, t3: t3.id, rule: r.id };
    })()`);

    await page.evaluate(`document.querySelector('.nav-item[data-view="timeline"]').click(); true`);
    await sleep(1000);
    await page.evaluate(`document.querySelector('.tl-body').scrollTop = 0; true`);
    await sleep(200);

    const init = await page.evaluate(`(async () => {
      const list = await window.api.tasks.list({ status: 'active' });
      const t = list.find((x) => x.title === '拖动-写周报');
      return { start: t.schedule_start, dur: t.duration_min,
        blocks: document.querySelectorAll('.tl-block').length,
        draggable: document.querySelectorAll('.tl-block[draggable="true"]').length };
    })()`);
    ok('块可拖动（draggable）', init.draggable >= 3, `draggable=${init.draggable}`);

    /* ---------- 日档：拖块改时刻 ---------- */
    const drag = await page.evaluate(`(function(){
      const body = document.querySelector('.tl-col-body');
      const block = Array.from(document.querySelectorAll('.tl-block')).find((b) => b.textContent.indexOf('拖动-写周报') >= 0);
      if (!block) return { err: '找不到块' };
      const dt = new DataTransfer();
      block.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      const rect = body.getBoundingClientRect();
      const y = rect.top + ((15 * 60 + 20) / 30) * 26;   // 15:20 → 应吸附到 15:15
      body.querySelector('.tl-slot-grid').dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientY: y, dataTransfer: dt }));
      const ghost = document.querySelector('.tl-ghost');
      window.__dt = dt; window.__y = y;
      window.__ghostSeen = !!ghost;
      return { dragging: block.classList.contains('is-dragging'), ghost: !!ghost,
        ghostText: ghost ? ghost.textContent : '' };
    })()`);
    ok('拖动中标记 is-dragging', drag.dragging === true);
    ok('拖动时出现落点指示块', drag.ghost === true);
    ok('落点实时标出目标时间段', /15:(15|30) – 16:(45|00)/.test(String(drag.ghostText)), `"${drag.ghostText}"`);

    await page.evaluate(`(function(){
      const body = document.querySelector('.tl-col-body');
      body.querySelector('.tl-slot-grid').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, clientY: window.__y, dataTransfer: window.__dt }));
      return true;
    })()`);
    await sleep(1200);

    const after = await page.evaluate(`(async () => {
      const list = await window.api.tasks.list({ status: 'active' });
      const t = list.find((x) => x.title === '拖动-写周报');
      const block = Array.from(document.querySelectorAll('.tl-block')).find((b) => b.textContent.indexOf('拖动-写周报') >= 0);
      return { start: t.schedule_start, dur: t.duration_min,
        ghostLeft: !!document.querySelector('.tl-ghost'),
        blocks: document.querySelectorAll('.tl-block').length,
        blockText: block ? block.textContent.replace(/\\s+/g, ' ').trim() : '' };
    })()`);
    ok('松手后时刻写入（吸附到 15:15）', after.start === '15:15', `start=${after.start}`);
    ok('移动后时长保持不变', after.dur === 90, `dur=${after.dur}`);
    ok('落点指示已清除', after.ghostLeft === false);
    ok('没有多出幽灵块', after.blocks === init.blocks, `${init.blocks} → ${after.blocks}`);
    ok('块内时间文字同步刷新', after.blockText.indexOf(after.start) >= 0, `"${after.blockText}"`);

    await page.evaluate(`(function(){
      const b = Array.from(document.querySelectorAll('.tl-block')).find((x) => x.textContent.indexOf('拖动-写周报') >= 0);
      b.click(); return true;
    })()`);
    await sleep(700);
    const modal = await page.evaluate(`(() => ({ mask: !!document.querySelector('.modal-mask'),
      val: (document.querySelector('#tl-start')||{}).value || '' }))()`);
    ok('拖拽没有吞掉点击（仍能打开改时间）', modal.mask === true);
    ok('弹窗回填的是移动后的时刻', modal.val === after.start, `${modal.val} vs ${after.start}`);
    await page.evaluate(`(function(){ const m = document.querySelector('.modal-mask');
      const c = m && m.querySelector('[data-act="cancel"], .modal-cancel, .modal-close');
      if (c) c.click(); else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return true; })()`);
    await sleep(500);

    /* ---------- 周档：跨天（切到下周，确保目标列是未来日期） ---------- */
    await page.evaluate(`document.querySelector('[data-tl-view="week"]').click(); true`);
    await sleep(1200);
    await page.evaluate(`document.querySelector('[data-tl-nav="next"]').click(); true`);
    await sleep(1200);

    const headStuck = await page.evaluate(`(function(){
      const tb = document.querySelector('.tl-body');
      tb.scrollTop = 420;
      const head = document.querySelector('.tl-grid-head');
      const t = tb.getBoundingClientRect().top;
      const h = head ? head.getBoundingClientRect().top : -999;
      return { stuck: Math.abs(h - t) < 3, text: head ? head.textContent.replace(/\\s+/g,' ').trim() : '' };
    })()`);
    ok('周档表头随滚动钉住（不会丢了「哪天是哪列」）', headStuck.stuck === true, headStuck.text.slice(0, 60));

    const dragOne = await page.evaluate(`(function(){
      const cols = Array.from(document.querySelectorAll('.tl-col[data-tl-day]'));
      const srcCol = cols.find((c) => Array.from(c.querySelectorAll('.tl-block')).some((b) => b.textContent.indexOf('拖动-跨天源') >= 0));
      if (!srcCol) return { err: '找不到跨天源块' };
      const block = Array.from(srcCol.querySelectorAll('.tl-block')).find((b) => b.textContent.indexOf('拖动-跨天源') >= 0);
      const idx = cols.indexOf(srcCol);
      const dst = cols[idx + 1] || cols[idx - 1];
      if (!dst || dst.dataset.tlDay <= ${JSON.stringify(seeded.today)}) return { err: '没有未来的目标列' };
      const dt = new DataTransfer();
      block.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      const body = dst.querySelector('.tl-col-body');
      const y = body.getBoundingClientRect().top + (14 * 60 / 30) * 26;
      body.querySelector('.tl-slot-grid').dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientY: y, dataTransfer: dt }));
      const ghost = document.querySelector('.tl-ghost');
      const inDst = ghost ? ghost.closest('.tl-col') === dst : false;
      body.querySelector('.tl-slot-grid').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, clientY: y, dataTransfer: dt }));
      return { dstDay: dst.dataset.tlDay, ghostInDst: inDst };
    })()`);
    await sleep(1400);

    const oneAfter = await page.evaluate(`(async () => {
      const list = await window.api.tasks.list({ status: 'active' });
      const t = list.find((x) => x.title === '拖动-跨天源');
      return { plan: t.plan_start, planEnd: t.plan_end, start: t.schedule_start, dur: t.duration_min };
    })()`);
    ok('一次性事项：落点指示跟随目标列', dragOne.ghostInDst === true);
    ok('一次性事项：换天后日期同步', oneAfter.plan === dragOne.dstDay && oneAfter.planEnd === dragOne.dstDay,
      `${oneAfter.plan} / ${oneAfter.planEnd} vs ${dragOne.dstDay}`);
    ok('一次性事项：时刻按落点更新', oneAfter.start === '14:00', `start=${oneAfter.start}`);
    ok('一次性事项：时长不变', oneAfter.dur === 60, `dur=${oneAfter.dur}`);

    const before = await page.evaluate(`(async () => {
      const i = await window.api.recurrences.instances({ from: ${JSON.stringify(seeded.today)}, to: ${JSON.stringify(seeded.tmr)} });
      const x = i.find((y) => y.title === '拖动-重复事项' && y.day === ${JSON.stringify(seeded.today)});
      return { start: x && x.start, count: i.filter((y) => y.title === '拖动-重复事项').length };
    })()`);

    const dragRec = await page.evaluate(`(function(){
      const cols = Array.from(document.querySelectorAll('.tl-col[data-tl-day]'));
      const srcCol = cols.find((c) => Array.from(c.querySelectorAll('.tl-block')).some((b) => b.textContent.indexOf('拖动-重复事项') >= 0));
      if (!srcCol) return { err: '找不到重复块' };
      const block = Array.from(srcCol.querySelectorAll('.tl-block')).find((b) => b.textContent.indexOf('拖动-重复事项') >= 0);
      const idx = cols.indexOf(srcCol);
      const dst = cols[idx + 1] || cols[idx - 1];
      if (!dst || dst.dataset.tlDay === srcCol.dataset.tlDay || dst.dataset.tlDay <= ${JSON.stringify(seeded.today)}) return { err: '没有未来的目标列' };
      const dt = new DataTransfer();
      block.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      const body = dst.querySelector('.tl-col-body');
      const y = body.getBoundingClientRect().top + (16 * 60 / 30) * 26;
      body.querySelector('.tl-slot-grid').dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientY: y, dataTransfer: dt }));
      body.querySelector('.tl-slot-grid').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, clientY: y, dataTransfer: dt }));
      return { dstDay: dst.dataset.tlDay };
    })()`);
    await sleep(1200);

    const recAfter = await page.evaluate(`(async () => {
      const i = await window.api.recurrences.instances({ from: ${JSON.stringify(seeded.today)}, to: ${JSON.stringify(seeded.tmr)} });
      const x = i.find((y) => y.title === '拖动-重复事项' && y.day === ${JSON.stringify(seeded.today)});
      return { start: x && x.start, count: i.filter((y) => y.title === '拖动-重复事项').length,
        toast: (document.querySelector('.toast') || {}).textContent || '' };
    })()`);
    ok('重复事项跨天被拒（时刻未变）', recAfter.start === before.start,
      `${before.start} → ${recAfter.start}（拖到 ${dragRec.dstDay}）`);
    ok('重复事项没有因此多出一次', recAfter.count === before.count, `${before.count} → ${recAfter.count}`);
    ok('拒绝时给出可理解的提示', /本日|同一天|调整时段/.test(String(recAfter.toast)), `"${recAfter.toast}"`);

    /* ---------- 收尾 ---------- */
    await page.evaluate(`document.querySelector('[data-tl-view="month"]').click(); true`);
    await sleep(900);
    const monthHead = await page.evaluate(`(function(){
      const tb = document.querySelector('.tl-body');
      const w = document.querySelector('.tl-mweeks');
      const t = tb.getBoundingClientRect().top;
      return { visible: !!w && w.getBoundingClientRect().top >= t - 1, scrollTop: tb.scrollTop };
    })()`);
    ok('月档周名表头可见（不继承上一档滚动位置）', monthHead.visible === true, `scrollTop=${monthHead.scrollTop}`);
    ok('运行期无未捕获异常', page.errs.length === 0, JSON.stringify(page.errs).slice(0, 200));

    const pass = results.filter((r) => r.pass).length;
    console.log(`\n====================`);
    console.log(`结果：${pass} 通过，${results.length - pass} 失败`);
    if (pass !== results.length) process.exitCode = 1;
  } catch (e) {
    console.error('验证异常：', e && e.message);
    process.exitCode = 1;
  } finally {
    try { if (page) page.close(); } catch (_) {}
    cleanup();
  }
})();
