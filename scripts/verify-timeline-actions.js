'use strict';
/**
 * 日程时间轴「操作能力」端到端验证。
 * 用法：npm run verify:timeline-actions
 *
 * 覆盖：新增填名称 → 校验空名 → 保存自动关窗（不弹红字 true）
 *      → 取消一次性（回待定时池）/ 取消重复（只跳这一天）
 *      → 历史日期整轴只读（点空白不新建 / 点块不编辑 / 拖池项不定时 / 不画落点框）
 *      → 进出视图 3 次后箭头仍跳 1 天、弹窗仍只有 1 层、遮罩点一次即关。
 * 必须真跑 Electron：模态交互、事件委托、toast 都只在真实渲染层成立。
 */
const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const root = path.join(__dirname, '..');
const port = '9495';
const profile = path.join(os.tmpdir(), `knodo-tl-actions-${Date.now()}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;

const child = spawn(require('electron'), [root,
  `--remote-debugging-port=${port}`, '--remote-allow-origins=*', `--user-data-dir=${profile}`, '--disable-gpu'],
{ cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });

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
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const t = list.find((x) => x.type === 'page' && /index\.html/.test(x.url));
      if (t) return t;
    } catch (_) {}
    await sleep(300);
  }
  throw new Error('CDP 连接超时\n' + log.slice(-900));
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
        msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
      };
      const send = (method, params = {}) => new Promise((res, rej) => {
        const id = ++seq;
        pending.set(id, { resolve: res, reject: rej });
        ws.send(JSON.stringify({ id, method, params }));
      });
      resolve({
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

const TOAST = `(function(){ var t = document.querySelectorAll('.toast'); return t.length ? t[t.length-1].textContent : ''; })()`;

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

    const seeded = await page.evaluate(`(async () => {
      const now = new Date();
      const iso = (d) => d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
      const today = iso(now);
      const yesterday = iso(new Date(now.getFullYear(), now.getMonth(), now.getDate()-1));
      const tmr = iso(new Date(now.getFullYear(), now.getMonth(), now.getDate()+1));
      const one = await window.api.tasks.create({ title:'操作-一次性', planStart:today, planEnd:today, scheduleStart:'10:00', durationMin:30 });
      await window.api.tasks.create({ title:'操作-池任务', planStart:today, planEnd:today });
      await window.api.tasks.create({ title:'操作-历史块', planStart:yesterday, planEnd:yesterday, scheduleStart:'09:00', durationMin:30 });
      const r = await window.api.recurrences.create({ title:'操作-重复', today, startDate:today,
        rule: { freq:'daily', interval:1, startTime:'11:00', durationMin:30, reminderTime:'' } });
      return { today, yesterday, tmr, one:one.id, rule:r.id };
    })()`);

    await page.evaluate(`document.querySelector('.nav-item[data-view="timeline"]').click(); true`);
    await sleep(1000);
    await page.evaluate(`document.querySelector('.tl-body').scrollTop = 0; true`);
    await sleep(200);

    /* ---------- 新增：填名称 ---------- */
    const openNew = await page.evaluate(`(function(){
      var grid = document.querySelector('.tl-slot-grid');
      if (!grid) return { err:'找不到空白格' };
      var rect = grid.closest('.tl-col-body').getBoundingClientRect();
      grid.dispatchEvent(new MouseEvent('click', { bubbles:true, cancelable:true,
        clientX: rect.left + 20, clientY: rect.top + (16*60/30)*26 }));
      return true;
    })()`);
    await sleep(500);
    const newForm = await page.evaluate(`(() => ({
      mask: !!document.querySelector('.modal-mask'),
      hasTitle: !!document.querySelector('#tl-title'),
      ph: (document.querySelector('#tl-title')||{}).placeholder || '',
      start: (document.querySelector('#tl-start')||{}).value || '',
      okText: (document.querySelector('.modal-mask [data-modal="ok"]')||{}).textContent || '',
    }))()`);
    ok('点空白打开新增弹窗', newForm.mask === true);
    ok('新增弹窗提供名称输入', newForm.hasTitle === true, newForm.ph);
    ok('新增弹窗按钮为「创建」', newForm.okText.indexOf('创建') >= 0, newForm.okText);
    ok('时间点按点击位置预填 16:00', newForm.start === '16:00', newForm.start);

    // 空名称：应当拦下并就地提示，不创建
    await page.evaluate(`document.querySelector('.modal-mask [data-modal="ok"]').click(); true`);
    await sleep(400);
    const emptyName = await page.evaluate(`(() => ({
      mask: !!document.querySelector('.modal-mask'),
      err: (document.querySelector('.modal-error')||{}).textContent || '',
    }))()`);
    ok('空名称被拒并提示', emptyName.mask === true && emptyName.err.indexOf('请输入日程名称') >= 0, emptyName.err);

    await page.evaluate(`(function(){
      document.querySelector('#tl-title').value = '操作-带名新建';
      document.querySelector('.modal-mask [data-modal="ok"]').click();
      return true;
    })()`);
    await sleep(1200);
    const created = await page.evaluate(`(async () => {
      var list = await window.api.tasks.list({ status:'active' });
      var t = list.find((x) => x.title === '操作-带名新建');
      var block = Array.from(document.querySelectorAll('.tl-block')).find((b) => b.textContent.indexOf('操作-带名新建') >= 0);
      return { found: !!t, start: t && t.schedule_start, block: !!block,
        mask: !!document.querySelector('.modal-mask'),
        err: (document.querySelector('.modal-error')||{}).textContent || '' };
    })()`);
    ok('填名称后成功创建', created.found === true && created.start === '16:00', JSON.stringify(created));
    ok('新任务立刻出现在时间轴上', created.block === true);
    ok('保存后弹窗自动关闭', created.mask === false);
    ok('保存后不出现红字 "true"（openPanelModal 返回值契约）', created.err.indexOf('true') < 0, created.err);

    /* ---------- 已有块改时刻：保存必须关窗 ---------- */
    await page.evaluate(`(function(){
      var b = Array.from(document.querySelectorAll('.tl-block')).find((x) => x.textContent.indexOf('操作-一次性') >= 0);
      if (!b) return false; b.click(); return true;
    })()`);
    await sleep(500);
    await page.evaluate(`(function(){
      document.querySelector('#tl-start').value = '13:00';
      document.querySelector('.modal-mask [data-modal="ok"]').click();
      return true;
    })()`);
    await sleep(1000);
    const saved = await page.evaluate(`(async () => {
      var t = await window.api.tasks.get(${seeded.one});
      return { start:t.schedule_start, mask:!!document.querySelector('.modal-mask'),
        err:(document.querySelector('.modal-error')||{}).textContent || '' };
    })()`);
    ok('改时刻保存成功且弹窗关闭', saved.start === '13:00' && saved.mask === false, JSON.stringify(saved));
    ok('改时刻保存无 "true" 误报', saved.err.indexOf('true') < 0, saved.err);

    /* ---------- 取消一次性：回待定时池 ---------- */
    await page.evaluate(`(function(){
      var b = Array.from(document.querySelectorAll('.tl-block')).find((x) => x.textContent.indexOf('操作-一次性') >= 0);
      if (!b) return false; b.click(); return true;
    })()`);
    await sleep(500);
    const cancelBtn = await page.evaluate(`(() => {
      var b = document.querySelector('.modal-mask [data-extra="取消这条日程"]');
      return { has: !!b, text: b ? b.textContent : '' };
    })()`);
    ok('编辑弹窗提供「取消这条日程」', cancelBtn.has === true, cancelBtn.text);
    await page.evaluate(`document.querySelector('.modal-mask [data-extra="取消这条日程"]').click(); true`);
    await sleep(1300);
    const canceledOne = await page.evaluate(`(async () => {
      var t = await window.api.tasks.get(${seeded.one});
      var block = Array.from(document.querySelectorAll('.tl-block')).find((x) => x.textContent.indexOf('操作-一次性') >= 0);
      var pool = Array.from(document.querySelectorAll('.tl-pool-item')).find((x) => x.textContent.indexOf('操作-一次性') >= 0);
      return { start:t.schedule_start, title:t.title, block:!!block, pool:!!pool,
        mask:!!document.querySelector('.modal-mask'), toast:${TOAST} };
    })()`);
    ok('取消一次性：清空时刻', canceledOne.start == null, `start=${canceledOne.start}`);
    ok('取消一次性：不删任务本身', canceledOne.title === '操作-一次性');
    ok('取消一次性：块从轴上消失', canceledOne.block === false);
    ok('取消一次性：任务回到待定时池', canceledOne.pool === true);
    ok('取消一次性：弹窗关闭且有提示', canceledOne.mask === false && canceledOne.toast.indexOf('待定时池') >= 0, canceledOne.toast);

    /* ---------- 取消重复：只跳这一天 ---------- */
    await page.evaluate(`(function(){
      var b = Array.from(document.querySelectorAll('.tl-block')).find((x) => x.textContent.indexOf('操作-重复') >= 0);
      if (!b) return false; b.click(); return true;
    })()`);
    await sleep(500);
    const recScope = await page.evaluate(`(() => ({
      hasCancel: !!document.querySelector('.modal-mask [data-extra="取消这条日程"]'),
      hasScope: !!document.querySelector('input[name="tl-scope"]'),
    }))()`);
    ok('重复项弹窗同时有作用域与取消入口', recScope.hasCancel && recScope.hasScope, JSON.stringify(recScope));
    await page.evaluate(`document.querySelector('.modal-mask [data-extra="取消这条日程"]').click(); true`);
    await sleep(1300);
    const canceledRec = await page.evaluate(`(async () => {
      var i = await window.api.recurrences.instances({ from:${JSON.stringify(seeded.today)}, to:${JSON.stringify(seeded.tmr)} });
      var mine = i.filter((x) => x.title === '操作-重复');
      return { today:!!mine.find((x) => x.day === ${JSON.stringify(seeded.today)}),
        tomorrow:!!mine.find((x) => x.day === ${JSON.stringify(seeded.tmr)}),
        toast:${TOAST} };
    })()`);
    ok('取消重复：这一天不再出现', canceledRec.today === false, JSON.stringify(canceledRec));
    ok('取消重复：其他日期不受影响', canceledRec.tomorrow === true);
    ok('取消重复：提示只影响这一天', canceledRec.toast.indexOf('其他日期') >= 0, canceledRec.toast);

    /* ---------- 历史日期：整轴只读 ---------- */
    await page.evaluate(`document.querySelector('[data-tl-nav="prev"]').click(); true`);
    await sleep(1000);
    const hist = await page.evaluate(`(function(){
      return { day:document.querySelector('.tl-title').textContent,
        blocks:document.querySelectorAll('.tl-block').length,
        hasPastBlock:Array.from(document.querySelectorAll('.tl-block')).some((b)=>b.textContent.indexOf('操作-历史块')>=0) };
    })()`);
    ok('可翻到历史日期且看到历史块', hist.hasPastBlock === true, JSON.stringify(hist));

    const histAdd = await page.evaluate(`(async () => {
      var grid = document.querySelector('.tl-slot-grid');
      var rect = grid.closest('.tl-col-body').getBoundingClientRect();
      grid.dispatchEvent(new MouseEvent('click', { bubbles:true, cancelable:true,
        clientX: rect.left + 20, clientY: rect.top + (15*60/30)*26 }));
      await new Promise((r) => setTimeout(r, 300));
      var list = await window.api.tasks.list({ status:'active' });
      return { modal:!!document.querySelector('.modal-mask'),
        created:list.some((x) => x.title === '新日程'), toast:${TOAST} };
    })()`);
    ok('历史日期点空白不弹新增', histAdd.modal === false, JSON.stringify(histAdd));
    ok('历史日期点空白不创建任务', histAdd.created === false);
    ok('历史日期新增给出只读提示', histAdd.toast.indexOf('历史日期只读') >= 0, histAdd.toast);

    await page.evaluate(`(function(){
      var b = Array.from(document.querySelectorAll('.tl-block')).find((x) => x.textContent.indexOf('操作-历史块') >= 0);
      if (b) b.click(); return true;
    })()`);
    await sleep(500);
    const histEdit = await page.evaluate(`(() => ({ modal:!!document.querySelector('.modal-mask'), toast:${TOAST} }))()`);
    ok('历史日期点块不弹编辑', histEdit.modal === false, JSON.stringify(histEdit));
    ok('历史日期编辑给出只读提示', histEdit.toast.indexOf('历史日期只读') >= 0, histEdit.toast);

    const histDrop = await page.evaluate(`(async () => {
      var pool = Array.from(document.querySelectorAll('[data-tl-pool]')).find((x) => x.textContent.indexOf('操作-池任务') >= 0);
      if (!pool) return { err:'找不到池项' };
      var dt = new DataTransfer();
      pool.dispatchEvent(new DragEvent('dragstart', { bubbles:true, cancelable:true, dataTransfer:dt }));
      var body = document.querySelector('.tl-col-body');
      var y = body.getBoundingClientRect().top + (15*60/30)*26;
      var grid = body.querySelector('.tl-slot-grid');
      grid.dispatchEvent(new DragEvent('dragover', { bubbles:true, cancelable:true, clientY:y, dataTransfer:dt }));
      var ghost = !!document.querySelector('.tl-ghost');
      grid.dispatchEvent(new DragEvent('drop', { bubbles:true, cancelable:true, clientY:y, dataTransfer:dt }));
      await new Promise((r) => setTimeout(r, 600));
      var list = await window.api.tasks.list({ status:'active' });
      var t = list.find((x) => x.title === '操作-池任务');
      return { ghost:ghost, start:t.schedule_start, toast:${TOAST} };
    })()`);
    ok('历史日期拖动不画落点框', histDrop.ghost === false, JSON.stringify(histDrop));
    ok('历史日期拖池项不写入时刻', histDrop.start == null, `start=${histDrop.start}`);
    ok('历史日期拖放给出只读提示', String(histDrop.toast).indexOf('历史日期只读') >= 0, histDrop.toast);

    /* ---------- 回归：切走再回来，事件处理器不得累积 ----------
     * 曾经 disposeTimeline() 只清 boundRoot 而没 removeEventListener，
     * 同一 #view 上每进一次多绑一套：箭头跳 N 天、弹窗开 N 层（要点 N 次遮罩）。
     */
    const cycles = [];
    for (let i = 0; i < 3; i += 1) {
      await page.evaluate(`document.querySelector('.nav-item[data-view="timeline"]').click(); true`);
      await sleep(900);
      const t0 = await page.evaluate(`document.querySelector('.tl-title').textContent`);
      await page.evaluate(`document.querySelector('[data-tl-nav="next"]').click(); true`);
      await sleep(650);
      const t1 = await page.evaluate(`document.querySelector('.tl-title').textContent`);
      await page.evaluate(`(function(){
        var grid = document.querySelector('.tl-slot-grid');
        var rect = grid.closest('.tl-col-body').getBoundingClientRect();
        grid.dispatchEvent(new MouseEvent('click', { bubbles:true, cancelable:true,
          clientX: rect.left+20, clientY: rect.top+(16*60/30)*26 }));
        return true;
      })()`);
      await sleep(550);
      const masks = await page.evaluate(`document.querySelectorAll('.modal-mask').length`);
      await page.evaluate(`(function(){
        var m = document.querySelector('.modal-mask');
        if (m) m.dispatchEvent(new MouseEvent('click', { bubbles:true, cancelable:true }));
        return true;
      })()`);
      await sleep(350);
      const left = await page.evaluate(`document.querySelectorAll('.modal-mask').length`);
      cycles.push({ t0, t1, masks, left });
      await page.evaluate(`document.querySelector('.nav-item[data-view="today"]').click(); true`);
      await sleep(650);
    }
    const parseTitleDay = (s) => {
      const m = /(\d{1,2})月(\d{1,2})日/.exec(String(s || ''));
      return m ? Date.UTC(new Date().getFullYear(), Number(m[1]) - 1, Number(m[2])) : NaN;
    };
    const steps = cycles.map((c) => (parseTitleDay(c.t1) - parseTitleDay(c.t0)) / 86400000);
    ok('进出视图 3 次后箭头仍只跳 1 天（不累积监听器）',
      steps.every((d) => d === 1), JSON.stringify({ steps, cycles }));
    ok('进出视图 3 次后弹窗始终只有 1 层',
      cycles.every((c) => c.masks === 1), JSON.stringify(cycles.map((c) => c.masks)));
    ok('点一次遮罩即关闭（不需要点两次）',
      cycles.every((c) => c.left === 0), JSON.stringify(cycles.map((c) => c.left)));

    ok('运行期无未捕获异常', page.errs.length === 0, JSON.stringify(page.errs).slice(0, 240));

    const pass = results.filter((r) => r.pass).length;
    console.log(`\n====================`);
    console.log(`结果：${pass} 通过，${results.length - pass} 失败`);
    if (pass !== results.length) process.exitCode = 1;
  } catch (e) {
    console.error('验证异常：', e && e.stack || e);
    process.exitCode = 1;
  } finally {
    try { if (page) page.close(); } catch (_) {}
    cleanup();
  }
})();
