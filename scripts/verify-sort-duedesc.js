'use strict';
/**
 * 时间倒序排序验收：验证 main/db.js 的 f.sort === 'dueDesc' 分支口径。
 * 口径：未完成优先 → 有截止日期优先 → 截止日期从晚到早 → 优先级降序 → 无日期排最后。
 * 用法：node scripts/verify-sort-duedesc.js
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const db = require('../main/db');

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.error(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-sortdesc-'));
db.init(tmpDir);

// 三个不同截止日 + 一个无日期；再插一条已完成的晚日期，验证「未完成优先」
const day = (s) => `${s}T10:00:00.000Z`;
const early = db.createTask({ title: '最早', planEnd: day('2026-01-01') });
const late = db.createTask({ title: '最晚', planEnd: day('2026-12-31') });
const mid = db.createTask({ title: '中间', planEnd: day('2026-06-15') });
const none = db.createTask({ title: '无日期' });
const done = db.createTask({ title: '已完成最晚', planEnd: day('2027-01-01') });
db.toggleTask(done.id);

const rows = db.listTasks({ sort: 'dueDesc', status: 'any' });
const ids = rows.map((r) => r.id);
const idx = (t) => ids.indexOf(t.id);

check('时间倒序：有截止日的按从晚到早', idx(late) < idx(mid) && idx(mid) < idx(early),
  ids.join(','));
check('无日期任务排在有日期之后', idx(none) > idx(early), ids.join(','));
check('已完成任务排最后（未完成优先）', idx(done) > idx(none), ids.join(','));

// 与「截止日期」升序严格互为反向（只看未完成且有日期：已完成两种排序都沉底，不构成反向）
const ascRows = db.listTasks({ sort: 'due', status: 'any' });
const datesAsc = ascRows.filter((r) => r.plan_end && !r.completed).map((r) => r.plan_end);
const datesDesc = rows.filter((r) => r.plan_end && !r.completed).map((r) => r.plan_end);
check('dueDesc 与 due 的未完成任务日期序列严格相反',
  JSON.stringify(datesDesc) === JSON.stringify(datesAsc.slice().reverse()),
  `${datesAsc.join('|')} vs ${datesDesc.join('|')}`);

try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* 忽略清理失败 */ }
console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
