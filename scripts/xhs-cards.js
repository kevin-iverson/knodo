'use strict';
/**
 * 小红书图文卡片渲染器（开发辅助脚本）。
 *
 * 把 `marketing/xhs/*.html` 按 1080×1440（3:4）渲染成 `marketing/xhs/png/*.png`。
 *
 * 为什么不用 AI 生图：这八张全是中文标题、中文长句和一张对比表，生成式模型
 * 会把汉字写糊、把表格画歪。HTML 渲染是像素级的，改一句文案重跑一次就行。
 *
 * 用法：
 *   npm run xhs                  # 全量
 *   npm run xhs -- 01 08         # 只渲指定几张（按文件名前缀）
 *
 * 画布尺寸即导出尺寸，内部 2 倍超采样再缩回，小字不发糊。
 */
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');

const root = path.join(__dirname, '..');
const SRC_DIR = path.join(root, 'marketing', 'xhs');
const OUT_DIR = path.join(SRC_DIR, 'png');

const W = 1080;
const H = 1440;

const CARDS = [
  { key: '01', file: '01-cover.html', out: '01-封面.png' },
  { key: '02', file: '02-features.html', out: '02-核心功能.png' },
  { key: '03', file: '03-data.html', out: '03-数据归属.png' },
  { key: '04', file: '04-scenes.html', out: '04-使用场景.png' },
  { key: '05', file: '05-flow.html', out: '05-操作流程.png' },
  { key: '06', file: '06-gains.html', out: '06-效率提升.png' },
  { key: '07', file: '07-audience.html', out: '07-适合人群.png' },
  { key: '08', file: '08-compare.html', out: '08-对比推荐.png' },
];

const only = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const targets = only.length ? CARDS.filter((c) => only.includes(c.key)) : CARDS;

app.commandLine.appendSwitch('force-device-scale-factor', '2');
app.commandLine.appendSwitch('disable-lcd-text');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let shared = null;

/** 复用一个窗口：每张图单独 new BrowserWindow 再 destroy，第二次起会 ERR_FAILED */
function getWin() {
  if (shared && !shared.isDestroyed()) return shared;
  shared = new BrowserWindow({
    width: 540,
    height: 720,
    useContentSize: true,
    show: false,
    frame: false,
    backgroundColor: '#EFF1EB',
    webPreferences: { offscreen: false, backgroundThrottling: false },
  });
  return shared;
}

async function shot(card) {
  const win = getWin();
  win.setContentSize(W, H);

  await win.loadFile(path.join(SRC_DIR, card.file));
  await sleep(500); // 等字体落位

  // 版面自检：中文字数一变就可能顶出边距，靠肉眼看缩略图看不出来，所以量一遍
  const audit = await win.webContents.executeJavaScript(`(() => {
    const LEFT = 80, RIGHT = 1000, BOTTOM = 1408;
    const bad = [];
    document.querySelectorAll('.card *').forEach((el) => {
      if (el.children.length) return;
      const txt = (el.textContent || '').trim();
      if (!txt) return;
      const r = el.getBoundingClientRect();
      if (r.right > RIGHT || r.left < LEFT || r.bottom > BOTTOM) {
        bad.push(txt.slice(0, 14) + ' → ' + Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.right) + 'x' + Math.round(r.bottom));
      }
    });
    const body = document.querySelector('.body');
    let fill = 0;
    if (body) {
      const br = body.getBoundingClientRect();
      const last = [...body.children].reduce((a, c) => Math.max(a, c.getBoundingClientRect().bottom), 0);
      fill = Math.round(last - br.top);
    }
    return { bad, fill, avail: body ? Math.round(body.getBoundingClientRect().height) : 0 };
  })()`);

  const raw = await win.webContents.capturePage();
  const size = raw.getSize();
  const out = raw.resize({ width: W, height: H, quality: 'best' });

  if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
  const dest = path.join(OUT_DIR, card.out);
  fs.writeFileSync(dest, out.toPNG());

  const kb = Math.round(fs.statSync(dest).size / 1024);
  console.log(
    `[xhs] ${card.out.padEnd(20)} ${W}x${H}  ${kb}KB  内容占高 ${audit.fill}/${audit.avail}`
  );
  if (audit.bad.length) {
    console.log(`      越界 ${audit.bad.length} 处：`);
    audit.bad.forEach((b) => console.log(`      · ${b}`));
  }
}

app.whenReady().then(async () => {
  let failed = 0;
  for (const card of targets) {
    try {
      await shot(card);
    } catch (e) {
      failed++;
      console.error(`[xhs] 失败 ${card.file}:`, e.message);
    }
  }
  console.log(failed ? `[xhs] 完成，${failed} 张失败` : `[xhs] 全部完成 → ${OUT_DIR}`);
  app.exit(failed ? 1 : 0);
});
