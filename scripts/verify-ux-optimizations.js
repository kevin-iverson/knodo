'use strict';
/**
 * 三项体验优化的端到端验收（真实 Electron + CDP，独立临时 userData）：
 *  A. 输出模板可编辑：自定义模板原地改并落 localStorage；内置模板「另存可编辑」生成副本；
 *  B. 笔记引用区：meta 区免滚动徽章显示引用数；>5 条默认折叠、可展开/收起、展开态跨重绘保持；
 *  C. 时间倒序下拉项在 UI 中可选（SQL 口径由 verify:sort-duedesc 单独覆盖）。
 *
 * 用法：node scripts/verify-ux-optimizations.js [port]
 */
const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const root = path.join(__dirname, '..');
const wantShots = process.argv.includes('--shot');
const portArg = process.argv.find((a) => /^\d+$/.test(a));
const port = portArg || '9540';
const shotDir = path.join(os.tmpdir(), 'knodo-uxopt-shots');
const profile = path.join(os.tmpdir(), `knodo-uxopt-${Date.now()}`);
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
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });

let childLog = '';
child.stdout.on('data', (b) => { childLog += b.toString(); });
child.stderr.on('data', (b) => { childLog += b.toString(); });

function killChild() {
  try { execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore' }); } catch (_) { /* 已退出 */ }
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) { /* 留给系统清理 */ }
}

async function findPage() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === 'page' && /index\.html/.test(t.url));
      if (page && page.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch (_) { /* 窗口还没起来 */ }
    await sleep(300);
  }
  throw new Error('找不到渲染进程调试页（CDP 连接超时）');
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = (e) => reject(new Error(`WebSocket 连接失败：${e && e.message ? e.message : e}`));
  });
  let seq = 0;
  const pending = new Map();
  const events = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params && msg.params.exceptionDetails;
      events.push('EXCEPTION: ' + (d && d.text) + ' ' + JSON.stringify((d && d.exception && d.exception.description) || '').slice(0, 500));
    } else if (msg.method === 'Runtime.consoleAPICalled') {
      const a = msg.params;
      if (a && a.type === 'error') events.push('CONSOLE: ' + (a.args || []).map((x) => x.value || x.description || '').join(' ').slice(0, 400));
    }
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
    events,
    send,
    evaluate: (expression) => send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }),
    close: () => ws.close(),
  };
}

(async () => {
  const results = [];
  const ok = (name, pass, extra) => {
    results.push({ name, pass: !!pass, extra: extra == null ? '' : String(extra).slice(0, 240) });
  };
  const val = (r) => r && r.result && r.result.value;
  const shot = async (name) => {
    if (!wantShots || !page) return;
    fs.mkdirSync(shotDir, { recursive: true });
    const r = await page.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shotDir, name + '.png'), Buffer.from(r.data, 'base64'));
    console.log('  📷 ' + path.join(shotDir, name + '.png'));
  };
  let page;
  try {
    const wsUrl = await findPage();
    page = await connect(wsUrl);
    await page.send('Page.enable');
    await sleep(1600);

    const info = await page.evaluate(`(async () => window.api.env.getStorageInfo())()`);
    const dir = val(info) && val(info).dir;
    if (!/knodo-uxopt-/.test(String(dir || ''))) {
      throw new Error('数据目录未隔离，已中止：' + JSON.stringify(val(info)));
    }

    /* ============ C. 排序下拉含时间倒序 ============ */
    const sortOpt = await page.evaluate(`(() => {
      const s = document.querySelector('#sort-select');
      const o = s && [...s.options].find((x) => x.value === 'dueDesc');
      return { exists: !!o, text: o ? o.textContent.trim() : '' };
    })()`);
    ok('排序下拉含 dueDesc 选项', val(sortOpt) && val(sortOpt).exists && val(sortOpt).text === '时间倒序', JSON.stringify(val(sortOpt)));

    /* ============ A. 模板可编辑 ============ */
    // 切到 AI 报告视图
    await page.evaluate(`(() => { const b = document.querySelector('.nav-item[data-view="reports"]'); if (b) b.click(); })()`);
    await sleep(900);
    const hasReportBtn = await page.evaluate(`!!document.querySelector('#rp-template')`);
    ok('报告视图有输出模板按钮', val(hasReportBtn) === true);

    // 先清掉本地模板，从干净状态开始
    await page.evaluate(`(() => { localStorage.removeItem('todo.report.outputTemplates'); localStorage.removeItem('todo.report.outputTemplateId'); })()`);

    // 用真实 UI 新增一个模板：打开弹窗 → 展开表单 → 填 → 添加
    await page.evaluate(`document.querySelector('#rp-template').click()`);
    await sleep(500);
    await page.evaluate(`document.querySelector('#rp-tpl-toggle').click()`);
    await sleep(200);
    const fillAndAdd = await page.evaluate(`(() => {
      const set = (id, v) => { const el = document.querySelector(id); if (!el) return false; el.value = v; return true; };
      set('#rp-tpl-name', '验收模板A');
      set('#rp-tpl-desc', '端到端验收用');
      set('#rp-tpl-sections', '概览, 风险');
      set('#rp-tpl-instruction', '使用 Markdown；先结论后证据。');
      document.querySelector('#rp-tpl-add-btn').click();
      return true;
    })()`);
    await sleep(400);
    const afterAdd = await page.evaluate(`(() => {
      const list = JSON.parse(localStorage.getItem('todo.report.outputTemplates') || '[]');
      return { n: list.length, name: list[0] && list[0].name, id: list[0] && list[0].id };
    })()`);
    ok('新增模板落 localStorage', val(afterAdd) && val(afterAdd).n === 1 && val(afterAdd).name === '验收模板A', JSON.stringify(val(afterAdd)));

    // 点该模板行的「编辑」→ 表单回填 → 改名 → 保存修改
    const editBtnExists = await page.evaluate(`!!document.querySelector('#rp-tpl-list [data-edit]')`);
    ok('自定义模板行有编辑按钮', val(editBtnExists) === true);
    await page.evaluate(`(() => {
      const b = [...document.querySelectorAll('#rp-tpl-list [data-edit]')].find((x) => x.closest('.rp-tpl-row').textContent.includes('验收模板A'));
      if (b) b.click();
    })()`);
    await sleep(250);
    const prefilled = await page.evaluate(`(() => {
      const n = document.querySelector('#rp-tpl-name');
      const i = document.querySelector('#rp-tpl-instruction');
      return { name: n && n.value, instr: i && i.value, title: document.querySelector('#rp-tpl-form-title') && document.querySelector('#rp-tpl-form-title').textContent };
    })()`);
    ok('编辑表单回填原内容', val(prefilled) && val(prefilled).name === '验收模板A'
      && String(val(prefilled).instr).includes('先结论后证据'), JSON.stringify(val(prefilled)));

    await page.evaluate(`(() => {
      document.querySelector('#rp-tpl-name').value = '验收模板A-改';
      document.querySelector('#rp-tpl-add-btn').click();
    })()`);
    await sleep(350);
    const afterEdit = await page.evaluate(`(() => {
      const list = JSON.parse(localStorage.getItem('todo.report.outputTemplates') || '[]');
      return { n: list.length, name: list[0] && list[0].name, instr: list[0] && list[0].instruction };
    })()`);
    ok('编辑原地更新且写回 localStorage', val(afterEdit) && val(afterEdit).n === 1
      && val(afterEdit).name === '验收模板A-改' && String(val(afterEdit).instr).includes('先结论后证据'),
      JSON.stringify(val(afterEdit)));

    // 内置模板「另存可编辑」：点标准四段式的按钮 → 表单回填内置内容 → 另存为新副本
    await page.evaluate(`(() => {
      const row = [...document.querySelectorAll('#rp-tpl-list .rp-tpl-row')].find((x) => x.textContent.includes('标准四段式'));
      const b = row && row.querySelector('[data-edit]');
      if (b) b.click();
    })()`);
    await sleep(250);
    const builtinPrefill = await page.evaluate(`(() => {
      const n = document.querySelector('#rp-tpl-name');
      return { name: n && n.value, btn: document.querySelector('#rp-tpl-add-btn') && document.querySelector('#rp-tpl-add-btn').textContent };
    })()`);
    ok('内置模板另存表单回填且按钮文案正确', val(builtinPrefill) && val(builtinPrefill).name === '标准四段式'
      && String(val(builtinPrefill).btn).includes('另存为自定义模板'), JSON.stringify(val(builtinPrefill)));

    await page.evaluate(`(() => {
      document.querySelector('#rp-tpl-name').value = '标准四段式-副本';
      document.querySelector('#rp-tpl-add-btn').click();
    })()`);
    await sleep(350);
    const afterCopy = await page.evaluate(`(() => {
      const list = JSON.parse(localStorage.getItem('todo.report.outputTemplates') || '[]');
      return { n: list.length, hasCopy: list.some((t) => t.name === '标准四段式-副本'), ids: list.map((t) => t.id) };
    })()`);
    ok('内置另存生成自定义副本（新 id）', val(afterCopy) && val(afterCopy).n === 2 && val(afterCopy).hasCopy
      && new Set(val(afterCopy).ids).size === 2, JSON.stringify(val(afterCopy)));

    // 关闭模板弹窗
    await page.evaluate(`(() => { const mask = document.querySelector('.rp-tpl-modal'); const btn = mask && mask.querySelector('[data-modal="ok"]'); if (btn) btn.click(); })()`);
    await sleep(300);

    /* ============ B. 引用抽屉：常驻可见 + ≥5 折叠 ============ */
    // 造 1 篇超长笔记 + 6 条任务，全部关联它（直接走 api）
    const seed = await page.evaluate(`(async () => {
      const note = await window.api.notes.create({ title: '引用验收笔记', contentMd: Array.from({ length: 80 }, (_, i) => '正文第' + i + '行').join('\\n\\n') });
      const ids = [];
      for (let i = 1; i <= 6; i += 1) {
        const t = await window.api.tasks.create({ title: '引用任务' + i });
        await window.api.taskNotes.link(t.id, note.id);
        ids.push(t.id);
      }
      return { noteId: note.id, taskIds: ids };
    })()`);
    const seeded = val(seed);
    ok('造数成功（1 超长笔记 + 6 关联任务）', seeded && seeded.noteId && seeded.taskIds.length === 6, JSON.stringify(seeded));

    // 切到笔记视图并打开这篇笔记
    await page.evaluate(`(() => { const b = document.querySelector('.nav-item[data-view="notes"]'); if (b) b.click(); })()`);
    await sleep(800);
    await page.evaluate(`(() => {
      const items = [...document.querySelectorAll('.nt-item')];
      const hit = items.find((x) => x.textContent.includes('引用验收笔记'));
      if (hit) hit.click();
    })()`);
    await sleep(1000);

    const refState = await page.evaluate(`(() => {
      const chip = document.querySelector('#nt-ref-chip');
      const box = document.querySelector('#nt-refs');
      const scroll = document.querySelector('.nt-dp-scroll');
      const head = box && box.querySelector('.nt-refs-head');
      return {
        chipText: chip ? chip.textContent.replace(/\\s+/g, ' ').trim() : '', chipHidden: chip ? chip.hidden : null,
        // 抽屉本体必须在滚动容器之外（不用拉到底的关键）
        outsideScroll: !!(box && scroll && !scroll.contains(box)),
        boxHidden: box ? box.hidden : null,
        rows: box ? box.querySelectorAll('.nt-ref-list li').length : -1,
        headText: head ? head.textContent.replace(/\\s+/g, ' ').trim() : '',
        headExpanded: head ? head.getAttribute('aria-expanded') : null,
        // 可视性：抽屉顶边在视口内（正文很长也不被挤到屏幕外）
        inViewport: box ? (() => { const r = box.getBoundingClientRect(); return r.top >= 0 && r.top < window.innerHeight; })() : false,
      };
    })()`);
    const rs = val(refState);
    ok('抽屉本体在滚动区外且长正文下仍可见', rs && rs.outsideScroll === true && rs.inViewport === true,
      JSON.stringify(rs));
    ok('meta 徽章显示引用数（6）', rs && rs.chipText.includes('被 6 个任务引用'), JSON.stringify(rs));
    ok('6 条默认折叠：列表 0 行、头部提示展开全部', rs && rs.rows === 0
      && rs.headText.includes('展开全部 6 条') && rs.headExpanded === 'false', JSON.stringify(rs));
    const foldedGeom = await page.evaluate(`(() => {
      const foot = document.querySelector('.nt-dp-foot');
      const refs = document.querySelector('#nt-refs');
      const b = foot.getBoundingClientRect(), r = refs.getBoundingClientRect();
      return { vh: window.innerHeight, footBottom: Math.round(b.bottom), refsH: Math.round(r.height) };
    })()`);
    ok('折叠态抽屉高度为单行（几何基线）', val(foldedGeom) && val(foldedGeom).refsH > 0 && val(foldedGeom).refsH < 46,
      JSON.stringify(val(foldedGeom)));
    await shot('1-refs-folded');

    // 展开 → 6 行 + is-expanded
    await page.evaluate(`document.querySelector('#nt-refs .nt-refs-head').click()`);
    await sleep(400);
    const expanded = await page.evaluate(`(() => {
      const box = document.querySelector('#nt-refs');
      return { rows: box.querySelectorAll('.nt-ref-list li').length, cls: box.className,
        head: box.querySelector('.nt-refs-head').textContent.replace(/\\s+/g, ' ').trim(),
        indexed: [...box.querySelectorAll('.nt-ref-index')].map((x) => x.textContent.trim()) };
    })()`);
    ok('展开后显示全部 6 行并带序号', val(expanded) && val(expanded).rows === 6
      && String(val(expanded).cls).includes('is-expanded')
      && val(expanded).indexed.length === 6 && val(expanded).indexed[0] === '01', JSON.stringify(val(expanded)));

    // 展开态不能把底栏往下挤：与折叠态几何基线比对，foot 底边必须原地不动
    const geom = await page.evaluate(`(() => {
      const refs = document.querySelector('#nt-refs');
      const foot = document.querySelector('.nt-dp-foot');
      const scroll = document.querySelector('.nt-dp-scroll');
      const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom), h: Math.round(b.height) }; };
      return { refs: r(refs), foot: r(foot), scroll: r(scroll) };
    })()`);
    const g = val(geom);
    ok('展开抽屉不挤动底栏（与折叠态几何一致）', g && g.foot
      && g.foot.bottom === val(foldedGeom).footBottom && g.refs.h < 250,
      JSON.stringify({ folded: val(foldedGeom), expanded: g }));
    await shot('2-refs-expanded');

    // 取消关联一条 → 6→5，仍 >=5 且展开态保持（5 行全在）
    await page.evaluate(`(() => {
      const b = document.querySelector('#nt-refs [data-nt-act="unlink-task"]');
      if (b) b.click();
    })()`);
    await sleep(500);
    const afterUnlink = await page.evaluate(`(() => {
      const box = document.querySelector('#nt-refs');
      const chip = document.querySelector('#nt-ref-chip');
      return { rows: box.querySelectorAll('.nt-ref-list li').length, cls: box.className,
        chipText: chip ? chip.textContent.replace(/\\s+/g, ' ').trim() : '' };
    })()`);
    ok('取消关联后展开态保持（5 条 ≥ 阈值仍全显）', val(afterUnlink) && val(afterUnlink).rows === 5
      && String(val(afterUnlink).cls).includes('is-expanded')
      && val(afterUnlink).chipText.includes('被 5 个任务引用'), JSON.stringify(val(afterUnlink)));

    // 收起（5 条也 >=5，有折叠项）
    await page.evaluate(`document.querySelector('#nt-refs .nt-refs-head').click()`);
    await sleep(300);
    const collapsed = await page.evaluate(`(() => {
      const box = document.querySelector('#nt-refs');
      return { rows: box.querySelectorAll('.nt-ref-list li').length, cls: box.className,
        head: box.querySelector('.nt-refs-head').textContent.replace(/\\s+/g, ' ').trim() };
    })()`);
    ok('5 条收起后列表 0 行且提示展开全部 5 条', val(collapsed) && val(collapsed).rows === 0
      && val(collapsed).head.includes('展开全部 5 条')
      && !String(val(collapsed).cls).includes('is-expanded'), JSON.stringify(val(collapsed)));

    // 点 meta 徽章 → 展开 + 一次性脉冲 class
    await page.evaluate(`document.querySelector('#nt-ref-chip').click()`);
    await sleep(150);
    const afterJump = await page.evaluate(`(() => {
      const box = document.querySelector('#nt-refs');
      return { rows: box.querySelectorAll('.nt-ref-list li').length, cls: box.className,
        pulsing: box.classList.contains('is-pulsing') };
    })()`);
    ok('点徽章展开并触发一次视觉脉冲', val(afterJump) && val(afterJump).rows === 5
      && String(val(afterJump).cls).includes('is-expanded') && val(afterJump).pulsing === true,
      JSON.stringify(afterJump));

    // 4 条边界：<5 不应折叠，直接全显
    await page.evaluate(`(() => { const b = document.querySelector('#nt-refs [data-nt-act="unlink-task"]'); if (b) b.click(); })()`);
    await sleep(500);
    const fourRows = await page.evaluate(`(() => {
      const box = document.querySelector('#nt-refs');
      return { rows: box.querySelectorAll('.nt-ref-list li').length, head: box.querySelector('.nt-refs-head').textContent.replace(/\\s+/g, ' ').trim() };
    })()`);
    ok('降到 4 条不再折叠，直接显示全部', val(fourRows) && val(fourRows).rows === 4, JSON.stringify(fourRows));

    ok('运行期无渲染异常', page.events.length === 0, page.events.join(' | '));
  } catch (e) {
    ok('脚本执行未抛异常', false, (e && e.stack ? e.stack : String(e)).slice(0, 600));
  } finally {
    const pass = results.filter((r) => r.pass).length;
    const fail = results.length - pass;
    console.log('');
    results.forEach((r) => console.log(`  ${r.pass ? '✓' : '✗'} ${r.name}${r.extra ? ' — ' + r.extra : ''}`));
    console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
    if (page) page.close();
    killChild();
    process.exit(fail ? 1 : 0);
  }
})();
