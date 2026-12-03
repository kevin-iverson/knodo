'use strict';
/**
 * 笔记视图：目录 / 标签筛选 → 笔记列表（左栏）→ 笔记内容（右栏，就地查看与编辑）。
 *
 * 交互取舍（与任务详情页对齐）：
 * - **左右分栏**：点左栏条目，右栏直接展示该笔记（不再弹窗）——与「任务列表 → 任务详情抽屉」
 *   是同一套心智：列表保持筛选与滚动位置，内容在旁边看 / 改；
 * - **默认预览**：打开笔记先进只读预览，要看源码或改内容手动点标题栏的「分栏 / 编辑」
 *   （不在预览区绑双击，避免把「双击选词」误判成「要编辑」）；
 * - 保存 / 取消：改动先落在界面上（防抖自动写库，与任务详情一致），「保存」立即落库，
 *   「取消」整体回滚到打开笔记时的快照；有未落库的改动时状态位显示「● 未保存」，
 *   切换笔记 / 关闭详情会先弹确认（保存 / 放弃 / 留在原处）；
 * - 事件委托只绑一次（#view 是共享容器，重绘 innerHTML 不清监听器，重复绑定会让一次点击触发 N 个处理器）；
 * - 依赖注入（toast / refresh / switchView）而不是直接 import ui.js：ui.js 会 import 本模块的
 *   renderNotes，反向依赖会形成环。项目里 meetings.js / recorder.js 已是同一套做法。
 *
 * 编辑器选型：**自绘的所见即所得两态**（见 wysiwyg.js）。读态 / 编辑态共用同一份
 * markdown-it 渲染结果与同一套样式，切态只开关 contenteditable 与工具条；
 * 数据仍存 Markdown，写回用 turndown + 未改动块的原文片段保真。
 * 颜色 / 高亮用 `==文字=={c:#e5484d;bg:#fff3a3}` 内联标记持久化（不引入原始 HTML，
 * 避免给笔记内容开注入口子），在预览、列表卡片、摘要里由同一套渲染器翻译。
 */
import { api, fmtDateTime } from './api.js';
import { openPanelModal, openFormModal, openPromptModal } from './modal.js';
import { createAutoSave, SAVE_STATE_TEXT } from './autosave.js';
import {
  renderSafeMarkdown, renderStyledInline, highlightKeyword, markKeywordIn,
  TEXT_COLORS, BG_COLORS, enhanceMarkdown,
} from './markdown-lib.js';
import { TOOLBAR_HTML, createWysiwyg } from './wysiwyg.js';
import { openDetail } from './detail.js';
import { openFindBar, closeFindBar, isFindOpen, refreshFind } from './note-find.js';

let notify = () => {};
let onChanged = () => {};
let onSwitchView = () => {};

export function setNotesHandlers({ toast, refresh, switchView } = {}) {
  if (toast) notify = toast;
  if (refresh) onChanged = refresh;
  if (switchView) onSwitchView = switchView;
}

const esc = (s) =>
  String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const UNFILED = 0; // 与列表筛选一致：0 表示「未分类」（folder_id IS NULL）

/* ---------------- 视图内局部状态 ---------------- */
let folderId = 'all';      // 'all' | UNFILED | 目录 id
let tagId = null;
let keyword = '';
let showTrash = false;     // 回收站模式
let showArchived = false;  // 归档模式
let mode = 'preview';      // 右栏模式：preview（默认只读展示） | edit（所见即所得编辑）
let lastList = [];
let folderList = [];
let tagList = [];
let boundRoot = null;
/** 已绑过事件委托的容器（#view 常驻，重绘内容不清监听器，必须避免重复绑定） */
const boundContainers = new WeakSet();

/* ---------------- 右栏（详情）状态 ---------------- */
let activeNoteId = null;   // 右栏当前笔记
let editor = null;         // wysiwyg.js 实例（value / setContent / setEditing）
let saver = null;
let currentNote = null;
let baseline = null;       // 最近一次「已保存」的快照：「取消」据此回滚
let dirty = false;         // 有未落库的改动
let previewTimer = null;
/** 笔记已被删除：不要再 flush（否则会对着一条已删除的记录保存并报「保存失败」） */
let discardSave = false;
/** 打开笔记时要高亮 / 滚动到的词（搜索结果、知识库溯源） */
let focusTerm = '';
/** 大纲（目录）面板可见性：仿语雀的右侧大纲，可隐藏 / 展示，选择记 localStorage */
let tocVisible = (() => {
  try { return localStorage.getItem('nt-toc-visible') !== '0'; } catch (e) { return true; }
})();
/**
 * 全屏预览 / 编辑：面板铺满窗口（预览阅读更宽、编辑能多看好几行源码）。
 * 记忆到 localStorage 而不是「每次打开笔记都重置」：想全屏的人通常一连看很多篇。
 */
let fullscreen = (() => {
  try { return localStorage.getItem('nt-fullscreen') === '1'; } catch (e) { return false; }
})();
/** Esc 退出全屏的监听器是否挂着（只在全屏时挂，避免平时吞掉别的 Esc） */
let fsKeyBound = false;

/* ---------------- 弹窗形态的编辑器（任务详情 → 关联笔记） ---------------- */
/** 弹窗容器：detailPane / 状态位 / 保存按钮都要优先命中它（右栏可能根本没开） */
let modalRoot = null;
/** 弹窗的编程式关闭入口（onMount 时取到，删除笔记后用来收窗） */
let modalClose = null;

/* ---------------- 整块笔记界面弹窗：宿主状态（见 openNotesDock） ---------------- */
/** 整块笔记界面的弹窗遮罩（非 null = 当前处于弹窗形态） */
let dockMask = null;
/** 弹窗里的笔记宿主：renderNotes 把骨架建在它里面，boundRoot 随之指向它 */
let dockHost = null;

/* ---------------- 骨架与渲染 ---------------- */

export async function renderNotes(containerSelector = '#view') {
  const container = typeof containerSelector === 'string'
    ? document.querySelector(containerSelector)
    : containerSelector;
  if (!container) return;
  // 弹窗形态（openNotesDock）开着时，弹窗里的容器就是唯一的笔记宿主。
  // 这时候 #view 若被要求渲染笔记（菜单「新建笔记」会把 state.view 切到 notes），
  // 不能把宿主抢过去：编辑器 / 保存器是模块级单例，两份骨架会互相踩。
  // 直接刷新弹窗里的那一份，关窗时 onChanged 会把视图重新渲染一遍。
  if (dockHost && container !== dockHost) {
    if (dockHost.isConnected) await refresh(dockHost);
    return;
  }
  // 骨架被别的视图整块替换过（#view 是共享容器，任务列表会重写它的 innerHTML），
  // 所以不能只比对容器引用——必须确认骨架还在，否则重建
  const needShell = boundRoot !== container || !container.querySelector('.nt-wrap');
  if (needShell) {
    container.innerHTML = shellHtml();
    // 事件委托挂在容器自身上：容器是常驻节点（#view），重绘 innerHTML 不会清掉监听器，
    // 每次重建骨架都再挂一次会让一次点击触发 N 个处理器（弹窗开 N 个、删 N 次）。
    if (!boundContainers.has(container)) {
      bindEvents(container);
      boundContainers.add(container);
    }
    boundRoot = container;
    // 搜索框的监听是「委托在容器上」而不是绑在这个 input 上的（原因见 bindEvents 的注释），
    // 这里只需把关键词回填回去，避免看起来没搜、列表却还被过滤着
    const searchInput = container.querySelector('#nt-search');
    if (searchInput) searchInput.value = keyword;
    await refresh(container);
    // 骨架重建后右栏是空的：把上一篇重新打开，避免「切个视图回来内容没了」
    if (activeNoteId) {
      const keep = activeNoteId;
      activeNoteId = null;
      await openNote(keep);
      return;
    }
    return;
  }
  await refresh(container);
}

/** 供「任务详情 → 跳转查看笔记」调用：切到笔记视图并在右栏打开该笔记 */
export async function focusNote(id, opts = {}) {
  const noteId = Number(id) || null;
  if (!noteId) return;
  showTrash = false;
  await onSwitchView();
  await openNote(noteId, opts);
}

function shellHtml() {
  return `
    <div class="nt-wrap">
      <div class="nt-toolbar">
        <button class="primary-btn" data-nt="new">＋ 新建笔记</button>
        <!-- 搜索框的值由 renderNotes 在骨架重建后按 keyword 回填：
             否则「搜到一半切走再回来」会看到空输入框，却仍处在筛选态 -->
        <input class="nt-search" id="nt-search" type="text" autocomplete="off"
               placeholder="搜索笔记（标题 / 正文全文，实时匹配）" />
        <button class="chip" data-nt="toggle-archived">🗄 归档夹</button>
        <button class="chip" data-nt="toggle-trash">🗑 回收站</button>
        <span class="nt-spacer"></span>
        <button class="ghost-btn" data-nt="kb" title="以笔记为知识库向 AI 提问">🧠 知识库问答</button>
        <button class="ghost-btn" data-nt="import" title="批量导入：选择本地 .md 文件或整个文件夹（可多选 / 递归）">📥 批量导入</button>
        <button class="ghost-btn" data-nt="export" title="批量导出：按目录 / 标签批量导出笔记（单篇请用右栏的「⬇ 导出」）">📤 批量导出</button>
        <span class="nt-count"></span>
      </div>
      <div class="nt-layout">
        <aside class="nt-side">
          <div class="nt-side-head">
            <span>目录</span>
            <button class="mini-btn" data-nt="new-folder" title="新增目录">＋</button>
          </div>
          <ul class="nt-folders" id="nt-folders"></ul>
          <div class="nt-side-head">
            <span>标签</span>
            <button class="mini-btn" data-nt="new-tag" title="新增标签">＋</button>
          </div>
          <ul class="nt-tags" id="nt-tags"></ul>
        </aside>
        <section class="nt-col">
          <div class="nt-list-head" id="nt-list-head"></div>
          <ul class="nt-list" id="nt-list"></ul>
        </section>
        <section class="nt-detail" id="nt-detail"></section>
      </div>
    </div>`;
}

async function refresh(root = boundRoot) {
  if (!root) return;
  await loadSide(root);
  await loadList(root);
  syncToolbar(root);
}

function syncToolbar(root) {
  const count = root.querySelector('.nt-count');
  if (count) {
    count.textContent = showTrash ? `回收站 ${lastList.length} 篇` : `共 ${lastList.length} 篇`;
  }
  root.querySelector('[data-nt="toggle-trash"]')?.classList.toggle('active', showTrash);
  root.querySelector('[data-nt="toggle-archived"]')?.classList.toggle('active', showArchived);
  renderDetailPlaceholder(root);
}

/** 右栏空态：没有选中笔记时给个说明，而不是留一块空白 */
function renderDetailPlaceholder(root) {
  const box = root && root.querySelector ? root.querySelector('#nt-detail') : null;
  if (!box || activeNoteId) return;
  box.innerHTML = `
    <div class="nt-empty-pane">
      <div class="nt-empty-ico">📝</div>
      <div>从左侧选一篇笔记</div>
      <div class="nt-empty-sub">右侧会直接展示内容；默认只读预览，要改动请点右上角「编辑 / 分栏」。</div>
    </div>`;
}

/* ---------------- 数据加载 ---------------- */

async function loadSide(root) {
  folderList = await api.noteFolders.list().catch(() => []);
  tagList = await api.noteTags.list().catch(() => []);

  const folderUl = root.querySelector('#nt-folders');
  if (folderUl) {
    folderUl.innerHTML = [
      folderRowHtml({ id: 'all', name: '全部笔记', depth: 0, color: '#c3cad6', count: null }),
      folderRowHtml({ id: UNFILED, name: '未分类', depth: 0, color: '#9aa1ad', count: null }),
      ...flattenFolders(folderList).map((f) => folderRowHtml(f)),
    ].join('');
  }

  renderSideTags(root);
}

/** 侧栏「标签」列表：只画，不查库（数据在 tagList 里） */
function renderSideTags(root = boundRoot) {
  const tagUl = root && root.querySelector ? root.querySelector('#nt-tags') : null;
  if (!tagUl) return;
  tagUl.innerHTML = tagList.length
    ? tagList.map((t) => `
          <li class="nt-tag${String(tagId) === String(t.id) ? ' active' : ''}" data-nt-act="tag" data-id="${t.id}">
            <span class="nt-dot" style="background:${esc(t.color || '#8896ab')}"></span>
            <span class="nt-tag-name">${esc(t.name)}</span>
            <span class="nt-tag-count">${Number(t.note_count) || 0}</span>
            <span class="nt-tag-ops">
              <button class="mini-btn" data-nt-act="tag-edit" data-id="${t.id}" title="重命名 / 改色">✎</button>
              <button class="mini-btn" data-nt-act="tag-del" data-id="${t.id}" title="删除标签">✕</button>
            </span>
          </li>`).join('')
    : '<li class="nt-empty">暂无标签</li>';
}

/** 标签指纹：名字 / 颜色 / 挂载数任一变化才重绘，避免每次自动保存都重建侧栏 DOM */
function noteTagsSig(list) {
  return (list || []).map((t) => `${t.id}:${t.name}:${t.color}:${Number(t.note_count) || 0}`).join('|');
}

/**
 * 保存后同步侧栏标签。
 * 在笔记的「标签」框里现敲的名字是在**保存时**才在库里建出来的，而侧栏读的是 tagList
 * 这份缓存，以前只有切走视图（重新挂载 → loadSide）才更新 —— 表现就是「标签写完了，
 * 左边标签列表里没有」，得切个视图才冒出来。挂载数与改名同理。
 */
async function syncSideTags() {
  const fresh = await api.noteTags.list().catch(() => null);
  if (!fresh) return;
  if (noteTagsSig(fresh) === noteTagsSig(tagList)) return;
  tagList = fresh;
  // 主视图和单篇弹窗两个宿主都试一遍（只有挂着 #nt-tags 的那个会真的画）
  for (const root of [boundRoot, modalRoot]) if (root) renderSideTags(root);
}

/** 目录扁平化（带缩进层级），与分组树同一套展开逻辑 */
function flattenFolders(list) {
  const byParent = new Map();
  for (const f of list) {
    const p = f.parent_id == null ? null : f.parent_id;
    if (!byParent.has(p)) byParent.set(p, []);
    byParent.get(p).push(f);
  }
  const out = [];
  const walk = (parent, depth) => {
    const children = (byParent.get(parent) || []).slice().sort((a, b) => (a.sort_order - b.sort_order) || (a.id - b.id));
    for (const c of children) {
      out.push({ ...c, depth });
      walk(c.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

function folderRowHtml(f) {
  const active = String(folderId) === String(f.id);
  return `
    <li class="nt-folder${active ? ' active' : ''}" data-nt-act="folder" data-id="${esc(f.id)}"
        style="padding-left:${6 + (f.depth || 0) * 14}px">
      <span class="nt-dot" style="background:${esc(f.color || '#4f7cff')}"></span>
      <span class="nt-folder-name">${esc(f.name)}</span>
      <span class="nt-folder-ops">
        <button class="mini-btn" data-nt-act="folder-edit" data-id="${esc(f.id)}" title="重命名 / 移动">✎</button>
        <button class="mini-btn" data-nt-act="folder-del" data-id="${esc(f.id)}" title="删除目录">✕</button>
      </span>
    </li>`;
}

async function loadList(root) {
  const ul = root.querySelector('#nt-list');
  if (!ul) return;
  let list;
  if (showTrash) {
    list = await api.notes.trashList().catch(() => []);
  } else if (keyword) {
    list = await api.notes.search(keyword, { archived: showArchived ? 'only' : 'exclude' }).catch(() => []);
  } else {
    list = await api.notes.list({
      folderId: folderId === 'all' ? undefined : Number(folderId),
      includeSubfolders: true,
      archived: showArchived ? 'only' : 'exclude',
      tagId,
    }).catch(() => []);
  }
  lastList = list;
  const head = root.querySelector('#nt-list-head');
  if (head) head.innerHTML = listHeadHtml();
  const bar = showTrash && list.length
    ? `<li class="nt-trash-bar">
         <span>回收站里的笔记可恢复；彻底删除不可恢复。</span>
         <button class="ghost-btn tiny chip-danger" data-nt="empty-trash">清空回收站（${list.length}）</button>
       </li>`
    : '';
  ul.innerHTML = bar + (list.length
    ? list.map(noteItemHtml).join('')
    : (showTrash
      ? '<li class="nt-empty"><div class="nt-empty-ico">🗑</div><div>回收站是空的</div></li>'
      : emptyListHtml()));
}

/** 左栏顶部统计：搜索态要能一眼看到「几篇 / 几处」，并给一个退出搜索的入口 */
function listHeadHtml() {
  if (keyword) {
    const hits = lastList.reduce((n, x) => n + (Number(x.matchCount) || 0), 0);
    return `<span class="nt-lh-kw">匹配 <b>${lastList.length}</b> 篇 · <b>${hits}</b> 处</span>
            <button class="mini-btn" data-nt="clear-search">清除搜索</button>`;
  }
  return `<span class="nt-lh-kw">${showTrash ? '回收站' : (showArchived ? '归档夹' : '全部笔记')} <b>${lastList.length}</b> 篇</span>`;
}

function emptyListHtml() {
  if (keyword) {
    return `<li class="nt-empty">
      <div class="nt-empty-ico">🔍</div>
      <div>没有匹配「${esc(keyword)}」的笔记</div>
      <div class="nt-empty-sub">已搜索标题与正文全文。可换个更短的词、检查是不是在归档夹 / 回收站里。</div>
      <button class="ghost-btn" data-nt="clear-search">清除搜索</button>
    </li>`;
  }
  return `<li class="nt-empty">
    <div class="nt-empty-ico">📝</div>
    <div>还没有笔记</div>
    <div class="nt-empty-sub">把想法、会议记录、技术方案都沉淀成笔记，之后可关联任务、供 AI 检索</div>
    <button class="primary-btn" data-nt="new">＋ 新建笔记</button>
  </li>`;
}

function noteItemHtml(n) {
  const tags = (n.tags || []).map((t) => `<span class="nt-chip" style="--c:${esc(t.color || '#8896ab')}">${esc(t.name)}</span>`).join('');
  const active = Number(activeNoteId) === Number(n.id);
  // 搜索态：标题与片段都做关键词高亮，并标出这篇命中了几处
  const titleHtml = keyword ? highlightKeyword(n.title || '未命名笔记', keyword) : esc(n.title || '未命名笔记');
  const excerptHtml = keyword && n.snippet
    ? highlightKeyword(n.snippet, keyword)
    : renderStyledInline(n.excerpt || '（空笔记）', 160);
  return `
    <li class="nt-item${active ? ' active' : ''}" data-nt-act="open" data-id="${n.id}">
      <div class="nt-item-head">
        <span class="nt-item-title">${n.pinned ? '📌 ' : ''}${titleHtml}</span>
        ${n.archived ? '<span class="nt-chip">已归档</span>' : ''}
        ${n.deleted_at ? `<span class="nt-chip nt-chip-danger">回收站 ${esc(fmtDateTime(n.deleted_at))}</span>` : ''}
        ${keyword && Number(n.matchCount) > 0 ? `<span class="nt-chip nt-chip-hit" title="标题与正文共命中 ${n.matchCount} 处">${n.matchCount} 处</span>` : ''}
        <span class="nt-item-ops">
          ${showTrash ? `
            <button class="mini-btn" data-nt-act="restore" data-id="${n.id}">恢复</button>
            <button class="mini-btn" data-nt-act="purge" data-id="${n.id}">彻底删除</button>`
    : `
            <button class="mini-btn" data-nt-act="archive" data-id="${n.id}">${n.archived ? '取消归档' : '归档'}</button>
            <button class="mini-btn" data-nt-act="delete" data-id="${n.id}">删除</button>`}
        </span>
      </div>
      <div class="nt-item-excerpt">${excerptHtml}</div>
      <div class="nt-item-meta">
        <span>${fmtDateTime(n.updated_at)}</span>
        <span>${n.word_count || 0} 字</span>
        ${n.attachments && n.attachments.length ? `<span title="${n.attachments.length} 张图片">🖼 ${n.attachments.length}</span>` : ''}
        ${n.ref_count ? `<span class="nt-ref-badge" title="被 ${n.ref_count} 个任务引用">🔗 ${n.ref_count}</span>` : ''}
        ${tags}
      </div>
    </li>`;
}

/** 保存后只换这一行：整表重绘会丢滚动位置与选中态 */
function updateListItem(note) {
  const ul = boundRoot && boundRoot.querySelector ? boundRoot.querySelector('#nt-list') : null;
  if (!ul || !note) return;
  const idx = lastList.findIndex((x) => Number(x.id) === Number(note.id));
  if (idx < 0) return;
  lastList[idx] = { ...lastList[idx], ...note };
  const li = ul.querySelector(`.nt-item[data-id="${note.id}"]`);
  if (li) li.outerHTML = noteItemHtml(lastList[idx]);
  const head = boundRoot.querySelector('#nt-list-head');
  if (head) head.innerHTML = listHeadHtml();
}

/* ---------------- 右栏：笔记详情（就地查看 / 编辑） ---------------- */

function detailHtml(note) {
  // 只有一个入口：默认只读展示，点「编辑」才出现工具条 / 允许改内容。
  // 「完成」（或 Esc）退出编辑，正文 DOM 不重建，所以内容 / 排版不会跳。
  return `
    <div class="nt-dp" data-id="${note.id}" data-mode="${mode}">
      <div class="nt-dp-head">
        <input class="nt-dp-title" type="text" maxlength="120" placeholder="未命名笔记"
               value="${esc(note.title || '')}" />
        <button type="button" class="nt-edit-toggle${mode === 'edit' ? ' is-editing' : ''}"
                data-nt-act="mode" data-mode="edit"
                title="${mode === 'edit' ? '保存并回到只读展示（Esc）' : '进入编辑（显示工具条，可用快捷键排版）'}">
          ${mode === 'edit' ? '✓ 完成' : '✎ 编辑'}
        </button>
        <button type="button" class="nt-dp-toc${tocVisible ? ' active' : ''}" data-nt-act="toc-toggle"
                title="显示 / 隐藏大纲（按标题生成，点击可跳转）">
          <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
            <g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
              <path d="M2.5 4h11" /><path d="M2.5 8h8" /><path d="M2.5 12h11" />
            </g>
          </svg>大纲
        </button>
        <button type="button" class="nt-dp-fs${fullscreen ? ' active' : ''}" data-nt-act="fs-toggle"
                title="${fullscreen ? '退出全屏（Esc）' : '全屏预览 / 编辑（Esc 退出）'}">
          <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
            <g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
              <path d="M6 2.5H2.5V6" /><path d="M10 2.5h3.5V6" />
              <path d="M13.5 10v3.5H10" /><path d="M2.5 10v3.5H6" />
            </g>
          </svg><span class="nt-dp-fs-text">${fullscreen ? '退出全屏' : '全屏'}</span>
        </button>
        <button class="nt-dp-close" data-nt-act="dp-close" title="关闭（有未保存改动会先提示）">×</button>
      </div>
      <div class="nt-dp-meta">
        <label class="nt-field">
          <span class="nt-field-label">目录</span>
          <select class="nt-folder-select">${folderOptionsHtml(note.folder_id)}</select>
        </label>
        <label class="nt-field nt-field-tags">
          <span class="nt-field-label">标签</span>
          <input class="nt-tag-input" type="text" placeholder="逗号分隔，如：方案，复盘"
                 value="${esc((note.tags || []).map((t) => t.name).join('，'))}" />
        </label>
        <button type="button" class="nt-ref-chip" id="nt-ref-chip" data-nt-act="refs-jump" hidden
                title="展开底部的任务引用列表">
          <span class="nt-ref-chip-ico">🔗</span>
          <span>被 <b id="nt-ref-count">0</b> 个任务引用</span>
        </button>
        <span class="nt-meta-info" id="nt-meta-info"></span>
      </div>
      <div class="nt-dp-scroll" tabindex="-1">
        <div class="nt-dp-mid">
          <div class="nt-dp-body">
            <div class="nt-doc">
              ${TOOLBAR_HTML}
              <div class="nt-preview markdown-body" id="nt-preview"></div>
            </div>
          </div>
          <aside class="nt-toc" id="nt-toc" aria-label="大纲"></aside>
        </div>
        <div class="nt-att" id="nt-att"></div>
      </div>
      <!-- 引用抽屉常驻在滚动区外、紧贴上底栏：长笔记不必拖到底就能看到 / 展开 -->
      <section class="nt-refs" id="nt-refs" aria-label="引用了这篇笔记的任务" hidden></section>
      <div class="nt-dp-foot">
        <button class="ghost-btn" data-nt-act="dp-pin">${note.pinned ? '取消置顶' : '📌 置顶'}</button>
        <button class="ghost-btn" data-nt-act="dp-desktop"
                title="在桌面上单独开一个小窗显示这篇笔记，可直接在小窗里编辑">🖥 钉到桌面</button>
        <button class="ghost-btn" data-nt-act="dp-export" title="把这篇笔记直接导出为 .md（图片以 base64 内嵌，单文件即可分享）">⬇ 导出</button>
        <button class="ghost-btn" data-nt-act="dp-archive">${note.archived ? '取消归档' : '🗄 归档'}</button>
        <button class="danger-btn" data-nt-act="dp-delete">删除</button>
        <span class="nt-spacer"></span>
        <span class="nt-dp-state"></span>
        <button class="ghost-btn" data-nt-act="dp-cancel">取消</button>
        <button class="primary-btn" data-nt-act="dp-save">保存</button>
      </div>
    </div>`;
}

function folderOptionsHtml(sel) {
  const rows = flattenFolders(folderList);
  const opt = (v, label, on) => `<option value="${esc(v)}"${on ? ' selected' : ''}>${esc(label)}</option>`;
  return [
    opt(UNFILED, '未分类', sel == null),
    ...rows.map((f) => opt(f.id, `${'　'.repeat(f.depth || 0)}${f.name}`, Number(sel) === Number(f.id))),
  ].join('');
}

/**
 * 打开一篇笔记到右栏。
 * @param {number} id
 * @param {{mode?:string, focusTitle?:boolean, focusTerm?:string}} [opts]
 */
export async function openNote(id, opts = {}) {
  const noteId = Number(id);
  if (!noteId) return null;
  // 切换到别的笔记前先处理未保存改动（保存 / 放弃 / 留在原处）
  if (activeNoteId && activeNoteId !== noteId && !(await guardUnsaved())) return null;

  const note = await api.notes.get(noteId).catch(() => null);
  if (!note) { notify('笔记不存在或已被删除'); return null; }

  activeNoteId = note.id;
  currentNote = note;
  baseline = { id: note.id, title: note.title || '', content_md: note.content_md || '', folder_id: note.folder_id ?? null, tagNames: normTagText((note.tags || []).map((t) => t.name).join('，')) };
  discardSave = false;
  dirty = false;
  focusTerm = opts.focusTerm || (keyword && !showTrash ? keyword : '');
  mode = opts.mode === 'edit' || opts.focusTitle ? 'edit' : 'preview'; // 默认只读展示

  const box = (() => {
    const scope = modalRoot || boundRoot;
    return scope && scope.querySelector ? scope.querySelector('#nt-detail') : null;
  })();
  if (!box) return null;
  // 先销毁上一篇的编辑器 / 保存器，再换 DOM（编辑器与保存器都是模块级单例）
  disposeEditor();
  box.innerHTML = detailHtml(note);
  const pane = box.querySelector('.nt-dp');

  mountEditor(pane, note);
  bindSaver(pane, note);
  setEditing(mode === 'edit', true);
  applyFullscreen(pane); // 全屏状态跨笔记沿用（新建 DOM 要按状态再铺一次）
  renderAttachments(pane, note);
  renderRefs(pane, note);
  updateDetailMeta(pane, note);
  markListActive(note.id);
  paintDesktopPinBtn(); // 钉住态要按主进程的实际投影定，不能被上一次的按钮文案带偏

  if (opts.focusTitle) {
    const titleEl = pane.querySelector('.nt-dp-title');
    if (titleEl) { titleEl.focus(); titleEl.select(); }
  }
  return note;
}

/** 左栏选中态跟随右栏（只切 class，不重绘列表） */
function markListActive(id) {
  if (!boundRoot) return;
  boundRoot.querySelectorAll('.nt-item').forEach((li) => {
    li.classList.toggle('active', Number(li.dataset.id) === Number(id));
  });
}

function updateDetailMeta(pane, note) {
  const info = pane.querySelector('#nt-meta-info');
  if (info) info.textContent = `${note.word_count || 0} 字 · 更新于 ${fmtDateTime(note.updated_at)}`;
}

function mountEditor(pane, note) {
  const box = pane.querySelector('#nt-preview');
  const bar = pane.querySelector('[data-nt-toolbar]');
  if (!box) return;
  editor = createWysiwyg({
    root: box,
    pane,
    toolbar: bar,
    notify,
    onInput: () => { if (saver) saver.schedule(); schedulePreviewRefresh(); },
    hooks: {
      // 粘贴 / 拖入图片：落盘后直接把 <img> 插进所见即所得正文
      pasteImage: (files) => files.forEach(async (f) => {
        try {
          const url = await uploadNoteImage(note.id, f);
          editor.insertImage(url, f.name || '图片');
          notify('图片已插入');
        } catch (e) { notify((e && e.message) || '图片保存失败'); }
      }),
      pickImage: () => pickNoteImage(note.id),
      palette: (kind) => openPalette(kind),
      guide: () => showGuide(),
      canExit: () => !isFindOpen() && !paletteEl,
      exitEdit: () => setEditing(false),
      enterEdit: () => setEditing(true),
    },
  });
  // 注：这里刻意不绑「双击预览进编辑」。双击是选词手势，是否编辑交给
  // 标题栏的「编辑」按钮显式决定（Esc /「完成」退出）。
  refreshPreview(note.content_md || '');
}

/** 所见即所得：编辑区本身就是渲染结果，打字时绝不重渲（会丢光标），只刷新大纲 */
function schedulePreviewRefresh() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => renderToc(detailPane()), 220);
}

/* ---------------- 颜色 / 高亮（工具栏） ---------------- */

let paletteEl = null;

/** 关掉色板（点外部 / Esc / 选完色都会走到这里） */
function closePalette() {
  if (paletteEl) { paletteEl.remove(); paletteEl = null; }
  document.removeEventListener('mousedown', onPaletteOutside, true);
  document.removeEventListener('keydown', onPaletteKey, true);
}

function onPaletteOutside(e) {
  if (!paletteEl) return;
  const t = e.target;
  const inBar = t && typeof t.closest === 'function' ? t.closest('.nt-wys-bar') : null;
  if (!paletteEl.contains(t) && !inBar) closePalette();
}
function onPaletteKey(e) {
  if (e.key === 'Escape') { e.stopPropagation(); closePalette(); }
}

/**
 * 打开取色板（挂在 body 上，避免被编辑区裁剪）。
 * @param {'color'|'bg'} kind
 */
function openPalette(kind) {
  if (paletteEl) { closePalette(); return; }
  const anchor = document.querySelector(`.nt-dp .nt-wys-bar button[data-nt-cmd="${kind === 'color' ? 'color' : 'bg'}"]`);
  const list = kind === 'color' ? TEXT_COLORS : BG_COLORS;
  paletteEl = document.createElement('div');
  paletteEl.className = 'nt-palette';
  paletteEl.innerHTML = `
    <div class="nt-palette-title">${kind === 'color' ? '字体颜色' : '背景高亮'}</div>
    <div class="nt-palette-grid">
      ${list.map((c) => `
        <button type="button" class="nt-swatch" data-color="${esc(c.v)}" title="${esc(c.label)}">
          <i style="background:${esc(c.v)}"></i>
        </button>`).join('')}
    </div>
    <button type="button" class="nt-palette-clear" data-color="">清除${kind === 'color' ? '颜色' : '高亮'}</button>`;
  document.body.appendChild(paletteEl);

  // 定位在按钮下方（贴边时向左收，避免超出窗口）
  const r = anchor ? anchor.getBoundingClientRect() : { left: 200, bottom: 120, width: 28 };
  const width = paletteEl.offsetWidth || 168;
  const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
  paletteEl.style.left = `${left}px`;
  paletteEl.style.top = `${Math.min(r.bottom + 6, window.innerHeight - (paletteEl.offsetHeight || 140) - 8)}px`;

  paletteEl.addEventListener('click', (e) => {
    const b = e.target.closest('[data-color]');
    if (!b) return;
    applyTextStyle(kind, b.dataset.color);
    closePalette();
  });
  document.addEventListener('mousedown', onPaletteOutside, true);
  document.addEventListener('keydown', onPaletteKey, true);
}

/**
 * 给选中的文字上色 / 高亮（没选就取光标所在词）。
 * @param {'color'|'bg'} kind
 * @param {string} value #hex；空串 = 清除这一类样式
 */
function applyTextStyle(kind, value) {
  if (!editor) return;
  editor.applyStyle(kind, value);
}

/* ---------------- 图片（复用 attachments.js 落盘规则） ---------------- */

/**
 * 把剪贴板 / 拖入 / 选择的文件转成 dataURL 交给主进程落盘，返回可写进 Markdown 的 URL。
 * 渲染层没有 fs 权限，所以字节只能以 base64 过 IPC；主进程落盘后库里只留元数据。
 * @returns {Promise<string>} todo-media:// URL
 */
async function uploadNoteImage(noteId, file) {
  if (!file) throw new Error('没有拿到图片数据');
  if (file.size && file.size > 20 * 1024 * 1024) throw new Error('图片超过 20MB，请先压缩');
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
  const res = await api.noteAttachments.pasteImage(noteId, dataUrl, file.name || '');
  if (!res || !res.url) throw new Error('图片保存失败');
  currentNote = { ...(currentNote || {}), attachments: res.attachments };
  renderAttachments(detailPane(), currentNote);
  return res.url;
}

/** 工具栏「插入图片」：走系统文件选择框（主进程 dialog）后落盘插入 */
async function pickNoteImage(noteId) {
  try {
    const res = await api.noteAttachments.pick(noteId);
    if (!res || res.canceled || !res.entries) return;
    // 所见即所得：直接插 <img>，与只读态渲染出来的图片完全同一个节点
    res.entries.forEach((e) => editor && editor.insertImage(mediaUrl(e), e.name));
    currentNote = { ...(currentNote || {}), attachments: res.attachments };
    renderAttachments(detailPane(), currentNote);
    notify(`已插入 ${res.entries.length} 张图片`);
  } catch (e) {
    notify((e && e.message) || '插入图片失败');
  }
}

function mediaUrl(entry) {
  const rel = String((entry && entry.path) || '').replace(/^\/+/, '');
  return `todo-media:///${rel.split('/').map(encodeURIComponent).join('/')}`;
}

/** 编辑器下方的图片条：直接看到已插入的图片，可打开 / 删除 */
async function renderAttachments(pane, note) {
  const box = pane && pane.querySelector ? pane.querySelector('#nt-att') : null;
  if (!box) return;
  const list = (note && note.attachments) || [];
  box.innerHTML = list.length
    ? `<div class="nt-refs-title">图片 / 附件 ${list.length}</div>
       <ul class="nt-att-list">${list.map((a) => `
         <li data-att="${esc(a.id || '')}">
           <img class="nt-att-thumb" src="${esc(mediaUrl(a))}" alt="${esc(a.name || '')}"
                data-att-act="open" title="用系统默认程序打开" />
           <span class="nt-att-name">${esc(a.name || '')}</span>
           <span class="nt-link-ops">
             <button class="ghost-btn tiny" data-att-act="copy" title="把 Markdown 引用写到剪贴板">复制</button>
             <button class="ghost-btn tiny" data-att-act="del" title="删除图片文件">✕</button>
           </span>
         </li>`).join('')}</ul>`
    : '';
  syncReadonlyControls();
  if (!list.length) return;

  box.querySelectorAll('[data-att-act]').forEach((el) => {
    el.addEventListener('click', async () => {
      const li = el.closest('[data-att]');
      const attId = li ? li.dataset.att : '';
      const act = el.dataset.attAct;
      const noteId = currentNote && currentNote.id;
      if (!noteId) return;
      try {
        if (act === 'open') await api.noteAttachments.open(noteId, attId);
        else if (act === 'del') {
          const res = await api.noteAttachments.remove(noteId, attId);
          currentNote = { ...currentNote, attachments: res.attachments };
          renderAttachments(pane, currentNote);
          notify('图片已删除（正文里的链接需手动清理）');
        } else if (act === 'copy') {
          const entry = (currentNote.attachments || []).find((a) => String(a.id) === String(attId));
          if (entry) {
            await navigator.clipboard.writeText(`![${entry.name}](${mediaUrl(entry)})`);
            notify('已复制 Markdown 引用');
          }
        }
      } catch (e) {
        notify((e && e.message) || '操作失败');
      }
    });
  });
}

/* ---------------- 模式切换 / 保存 / 取消 ---------------- */

function detailPane() {
  const scope = modalRoot || boundRoot;
  return scope && scope.querySelector ? scope.querySelector('.nt-dp') : null;
}

/** 只读态连「删除附件」这类会改内容的操作也一起禁用（置顶 / 归档 / 导出不受影响） */
function syncReadonlyControls() {
  const pane = detailPane();
  if (!pane) return;
  pane.querySelectorAll('#nt-att [data-att-act="del"]').forEach((b) => {
    b.disabled = mode !== 'edit';
    b.title = mode !== 'edit' ? '只读展示态不能改动内容，请先点「编辑」' : '删除图片文件';
  });
}

/**
 * 两态切换：只读展示 ↔ 所见即所得编辑。
 *
 * 关键：**不重建正文 DOM、不重新渲染 Markdown**。切态只是开关 contenteditable、
 * 工具条显隐和元数据字段的可写性，所以内容、格式、滚动位置在切换中零丢失、零跳动。
 */
function setEditing(on, initial = false) {
  const pane = detailPane();
  if (!pane) return;
  const next = !!on;
  mode = next ? 'edit' : 'preview';
  pane.dataset.mode = mode;
  if (editor) editor.setEditing(next, initial);
  if (!next) {
    closePalette();
    // 退出编辑即落库；失败不阻断切态（内容仍在 DOM 上，自动保存会重试）
    if (!initial) flushNow().catch(() => {});
    refreshFind();
  }
  syncReadonlyControls();
}

/**
 * 从库里加载一份新的正文（打开笔记 / 取消 / 外部更新）。
 * 编辑态下打字**不会**走这里 —— 编辑区本身就是渲染结果，重渲会丢光标。
 */
function refreshPreview(md) {
  const pane = detailPane();
  if (!pane) return;
  const box = pane.querySelector('#nt-preview');
  if (!box || !editor) return;
  const text = md != null ? String(md) : String((currentNote && currentNote.content_md) || '');
  editor.setContent(text); // 内部按顶层块渲染 + 异步画 Mermaid
  // 搜索词 / 知识库溯源词：渲染完再把命中处标出来（含滚动定位）
  if (focusTerm) {
    markKeywordIn(box, focusTerm);
    const first = box.querySelector('.kw-hit');
    if (first && typeof first.scrollIntoView === 'function') first.scrollIntoView({ block: 'center' });
  }
  renderToc(pane);
  // 重渲会清掉命中标记：浮条开着就地按当前词重算一遍（不抢焦点、不滚走）
  refreshFind();
}

/* ---------------- 大纲（目录，仿语雀） ---------------- */

/**
 * 从预览 DOM 抽取 h1~h4 生成大纲；点击条目滚动到对应标题。
 * 直接读渲染结果而不是解析源码：标题语义（几级、去样式标记后文本）由渲染器统一保证，
 * 与预览所见完全一致。正文没有标题时整个面板隐藏，不留空壳。
 */
function renderToc(pane) {
  const toc = pane && pane.querySelector ? pane.querySelector('#nt-toc') : null;
  if (!toc) return;
  const preview = pane.querySelector('#nt-preview');
  const heads = preview ? [...preview.querySelectorAll('h1, h2, h3, h4')] : [];
  if (!tocVisible || !heads.length) { toc.hidden = true; toc.innerHTML = ''; return; }
  toc.hidden = false;
  heads.forEach((h, i) => { h.dataset.tocIdx = String(i); });
  toc.innerHTML = `
    <div class="nt-toc-head">大纲</div>
    <ul class="nt-toc-list">${heads.map((h, i) => {
      const level = Number(h.tagName.slice(1)) || 1;
      const text = (h.textContent || '').trim() || `标题 ${i + 1}`;
      return `<li>
        <button type="button" class="nt-toc-item lv-${level}" data-toc-idx="${i}" title="${esc(text)}">${esc(text)}</button>
      </li>`;
    }).join('')}</ul>`;
  // onclick 赋值幂等（重渲不会叠加监听）；滚动容器是 .nt-dp-scroll，scrollIntoView 只会滚它
  toc.onclick = (e) => {
    const btn = e.target.closest('[data-toc-idx]');
    if (!btn) return;
    const idx = Number(btn.dataset.tocIdx);
    const target = preview && preview.querySelector(`[data-toc-idx="${idx}"]`);
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
  };
}

/** 大纲显隐切换（记忆到 localStorage，下次打开沿用） */
function toggleToc() {
  tocVisible = !tocVisible;
  try { localStorage.setItem('nt-toc-visible', tocVisible ? '1' : '0'); } catch (e) { /* 忽略 */ }
  const pane = detailPane();
  if (!pane) return;
  const btn = pane.querySelector('[data-nt-act="toc-toggle"]');
  if (btn) btn.classList.toggle('active', tocVisible);
  renderToc(pane);
}

/* ---------------- 全屏预览 / 编辑 ---------------- */

/**
 * 全屏：`.nt-dp` 本身改成 `position: fixed; inset: 0`（右栏与弹窗两种宿主通用）。
 *
 * 全屏由详情面板自己铺满窗口（不是编辑器自带的 fullscreen）：正文、大纲、
 * 工具条、保存状态、操作按钮全都跟着一起放大；Esc 退出。
 *
 * 铺满后要在下一帧重新测量 CodeMirror（宽度变了不 refresh 会让光标横向错位）——
 * mountEditor 里那个 ResizeObserver 也会兜住，这里补一次是为了切换当帧就准。
 */
function applyFullscreen(pane) {
  const p = pane || detailPane();
  document.body.classList.toggle('nt-fs-open', fullscreen);
  if (!p) { setFsKeyBound(false); return; }
  p.classList.toggle('is-fs', fullscreen);
  const btn = p.querySelector('[data-nt-act="fs-toggle"]');
  if (btn) {
    btn.classList.toggle('active', fullscreen);
    btn.title = fullscreen ? '退出全屏（Esc）' : '全屏预览 / 编辑（Esc 退出）';
    const label = btn.querySelector('.nt-dp-fs-text');
    if (label) label.textContent = fullscreen ? '退出全屏' : '全屏';
  }
  setFsKeyBound(fullscreen);
  requestAnimationFrame(() => {
    if (editor) editor.syncToolbarState();
    // 全屏后正文宽度变了 → mermaid 图是按容器宽度画的，不重画会留着旧的（偏窄的）尺寸
    const box = p.querySelector('#nt-preview');
    if (box) enhanceMarkdown(box);
  });
}

function toggleFullscreen() {
  fullscreen = !fullscreen;
  try { localStorage.setItem('nt-fullscreen', fullscreen ? '1' : '0'); } catch (e) { /* 忽略 */ }
  applyFullscreen();
}

/** 退出全屏（关闭面板 / 切走视图时都要拆掉键盘监听，否则 Esc 会被一直吞着） */
function exitFullscreen() {
  if (!fullscreen) { setFsKeyBound(false); document.body.classList.remove('nt-fs-open'); return; }
  fullscreen = false;
  try { localStorage.setItem('nt-fullscreen', '0'); } catch (e) { /* 忽略 */ }
  applyFullscreen();
}

function setFsKeyBound(on) {
  if (on && !fsKeyBound) { document.addEventListener('keydown', onFsKey, true); fsKeyBound = true; }
  else if (!on && fsKeyBound) { document.removeEventListener('keydown', onFsKey, true); fsKeyBound = false; }
}

/**
 * 全屏时的 Esc。挂在 document 捕获阶段（早于弹窗自己的 Esc），
 * 但浮层（查找条 / 取色板）开着时让位：先关最上面那一层，别一次按掉两个东西。
 */
function onFsKey(e) {
  if (!e || e.key !== 'Escape' || !fullscreen) return;
  if (isFindOpen() || paletteEl || document.querySelector('.nt-overlay')) return;
  e.preventDefault();
  e.stopPropagation();
  toggleFullscreen();
}

/**
 * 标签文本归一：分隔符统一成半角逗号、去首尾空白、丢掉空项。
 * 比较（没改动就不写库）与落库都用同一份文本，避免「a，b」和「a, b」被当成两次改动。
 */
function normTagText(raw) {
  return String(raw || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean).join(',');
}

/** 当前表单值（自动保存与「保存」按钮共用，保证两条路径写入一致） */
function readPayload() {
  const pane = detailPane();
  if (!pane || !currentNote) return null;
  // 标题允许留空：新建笔记时用户可能先写正文（标题先被清空过），
  // 以前这里返回 null 会让整篇笔记（含正文）都保存不了 —— 表现就是「新建笔记没用」。
  // 空标题在列表里统一显示为「未命名笔记」。
  return {
    title: (pane.querySelector('.nt-dp-title')?.value || '').trim(),
    content_md: editor ? editor.value() : '',
    folder_id: Number(pane.querySelector('.nt-folder-select')?.value) || null,
    // 标签以**输入框里的文本**为准，不再读缓存的 currentTagIds：
    // 那份缓存以前只在 change（失焦）时才更新，而自动保存在 input 后 900ms 就写库，
    // 于是「打完标签不点别处」会先把旧标签（往往是空的）写回去并标成「已保存」，
    // 失焦后补的那次解析又因为面板已销毁而落空 —— 标签就这么静默丢了。
    // 名称 → id 的解析统一交给主进程 updateNote(tagNames)，见 main/db.js。
    tagNames: normTagText(pane.querySelector('.nt-tag-input')?.value),
  };
}

function setSaveState(st, msg) {
  const pane = detailPane();
  const el = pane ? pane.querySelector('.nt-dp-state') : null;
  if (!el) return;
  dirty = st === 'pending' || st === 'error';
  el.textContent = st === 'error'
    ? `${SAVE_STATE_TEXT.error}：${msg || ''}`
    : (st === 'pending' ? `● ${SAVE_STATE_TEXT.pending}` : (st === 'saved' ? `${SAVE_STATE_TEXT.saved} ${nowLabel()}` : SAVE_STATE_TEXT[st] || ''));
  el.className = `nt-dp-state is-${st}`;
  el.title = st === 'error' ? '保存失败，点击重试' : '修改会自动保存，也可点「保存」立即写入';
}

/** 保存状态的时间戳（"已保存 14:03" 比干巴巴的"已保存"更有说服力） */
function nowLabel() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 标题 / 目录 / 标签 / 正文的即时保存（与任务详情同一套防抖保存器） */
function bindSaver(pane, note) {
  disposeSaver();
  saver = createAutoSave({
    delay: 900,
    read: readPayload,
    save: async (payload) => {
      const updated = await api.notes.update(note.id, payload);
      currentNote = updated;
      // 不重绘详情（会打断输入 / 丢失光标），只同步列表行与字数
      updateListItem(updated);
      updateDetailMeta(pane, updated);
      // 侧栏标签列表也跟上：现敲的新标签是这次保存才在库里建出来的
      syncSideTags();
      // 基线跟着「已保存」往前走：否则自动保存写库后再点「取消」会把已保存的内容一起撤掉，
      // 用户看到「已保存 14:53」却回到更早的版本，语义自相矛盾。取消 = 撤销自上次保存以来的改动。
      baseline = {
        id: note.id,
        title: payload.title || '',
        content_md: payload.content_md || '',
        folder_id: payload.folder_id ?? null,
        tagNames: payload.tagNames || '',
      };
      return updated;
    },
    onStatus: setSaveState,
    onError: (e) => notify((e && e.message) || '保存失败'),
  });
  // 基线 = 打开时的内容：没改动就不写库（否则每次开关都会白白刷新「更新于」）
  try { saver.setBaseline(readPayload()); } catch (e) { /* 读失败时退化为「首轮必写」 */ }
  setSaveState('idle');
}

/** 立即写入（点「保存」/ 切换笔记前） */
async function flushNow() {
  if (!saver || discardSave) return;
  await saver.flush().catch((e) => { notify((e && e.message) || '保存失败'); });
}

/**
 * 「取消」：回滚到「最后一次保存到库的状态」（每次保存成功后 baseline 都会前移）。
 * 已在编辑器里但还没落库的改动会被丢弃；自动保存过的内容不会被误撤。
 */
async function cancelEdit() {
  if (!baseline || !currentNote) return;
  const cur = readPayload();
  const same = cur && cur.title === baseline.title
    && cur.content_md === baseline.content_md
    && (cur.folder_id || null) === (baseline.folder_id || null)
    && (cur.tagNames || '') === (baseline.tagNames || '');
  if (same) { notify('没有需要放弃的改动'); return; }
  if (saver) saver.cancel();
  const updated = await api.notes.update(baseline.id, {
    title: baseline.title,
    content_md: baseline.content_md,
    folder_id: baseline.folder_id,
    tagNames: baseline.tagNames || '',
  }).catch(() => null);
  if (!updated) { notify('放弃改动失败，请重试'); return; }
  currentNote = updated;
  dirty = false;
  const pane = detailPane();
  if (pane) {
    pane.querySelector('.nt-dp-title').value = updated.title || '';
    pane.querySelector('.nt-tag-input').value = (updated.tags || []).map((t) => t.name).join('，');
    const sel = pane.querySelector('.nt-folder-select');
    if (sel) sel.value = String(updated.folder_id ?? UNFILED);
    updateDetailMeta(pane, updated);
  }
  refreshPreview(updated.content_md || '');
  updateListItem(updated);
  setSaveState('idle');
  notify('已放弃未保存的改动');
}

/**
 * 有未落库的改动时提示用户（切换笔记 / 关闭详情前调用）。
 * @returns {Promise<boolean>} true = 可以继续；false = 留在原处
 */
async function guardUnsaved() {
  if (!dirty) return true;
  const choice = await new Promise((resolve) => {
    openPanelModal({
      title: '有未保存的改动',
      className: 'modal-note-unsaved',
      html: `<div class="nt-del-hint">这篇笔记的改动还没保存到本地。要先保存吗？</div>
        <div class="nt-del-ops">
          <button class="primary-btn" data-us="save">保存</button>
          <button class="ghost-btn chip-danger" data-us="discard">放弃改动</button>
          <button class="ghost-btn" data-us="stay">留在原处</button>
        </div>`,
      okText: '留在原处',
      onMount: (mask, close) => {
        // 先 resolve 再 close：close() 会触发 onClose（那里也有一次 resolve('stay')），
        // Promise 只认第一次决议，顺序反了会让操作静默失效。
        mask.querySelector('[data-us="save"]')?.addEventListener('click', () => { resolve('save'); close(false); });
        mask.querySelector('[data-us="discard"]')?.addEventListener('click', () => { resolve('discard'); close(false); });
        mask.querySelector('[data-us="stay"]')?.addEventListener('click', () => { resolve('stay'); close(false); });
      },
      onClose: () => resolve('stay'),
    });
  });
  if (choice === 'save') { await flushNow(); return true; }
  if (choice === 'discard') { await cancelEdit(); return true; }
  return false;
}

/** 关闭右栏（空出宽度给列表） */
async function closeDetailPane() {
  if (!(await guardUnsaved())) return;
  closeDetailPaneSilent();
}

/** 静默收掉右栏（打开弹窗前用：editor / saver 是模块级单例，不能两处同时挂） */
function closeDetailPaneSilent() {
  exitFullscreen(); // 面板要拆了：先收全屏，别留一个 Esc 监听器在 document 上
  disposeEditor();
  activeNoteId = null;
  currentNote = null;
  baseline = null;
  closePalette();
  const box = boundRoot && boundRoot.querySelector ? boundRoot.querySelector('#nt-detail') : null;
  if (box) box.innerHTML = '';
  markListActive(null);
  renderDetailPlaceholder(boundRoot);
}

/* ---------------- 弹窗编辑器（任务详情 → 关联笔记时弹出，不跳视图） ---------------- */

/**
 * 以弹窗打开笔记编辑器。
 * 与右栏共用同一套 detailHtml / mountEditor / bindSaver（modalRoot 让 detailPane 优先
 * 命中弹窗里的面板），事件委托单独绑在弹窗节点上——弹窗挂在 body 下，不在 #view 里。
 * @param {number} id 笔记 id
 */
export async function openNoteModal(id) {
  const noteId = Number(id);
  if (!noteId) return null;
  if (modalRoot) { if (modalClose) modalClose(); return null; } // 已开着：不叠第二层
  // 右栏若开着别的编辑器先收掉（静默收，有未落库改动直接兜底写掉）
  if (activeNoteId) {
    if (dirty && saver) await saver.flush().catch(() => {});
    closeDetailPaneSilent();
  }
  const note = await api.notes.get(noteId).catch(() => null);
  if (!note) { notify('笔记不存在或已被删除'); return null; }

  return openPanelModal({
    title: '笔记',
    className: 'modal-note-editor',
    html: '<div id="nt-detail"></div>',
    okText: '完成',
    showClose: true,
    resizable: true,
    resizeKey: 'note-editor',
    minWidth: 640,
    minHeight: 480,
    onMount: async (mask, close) => {
      modalRoot = mask;
      modalClose = close;
      bindModalEvents(mask);
      await openNote(noteId); // 默认预览：先看内容，要改再切「编辑 / 分栏」
    },
    // Esc / ✕ / 「完成」：把最后一次输入写掉再拆编辑器（discardSave 时跳过，笔记已删）
    onClose: () => {
      closePalette();
      if (!discardSave) flushNow().catch(() => {});
      exitFullscreen(); // 全屏状态下关弹窗：fixed 面板跟着 mask 走，监听器必须显式拆掉
      disposeEditor();
      modalRoot = null;
      modalClose = null;
      // 列表摘要 / 引用徽章可能变了，笔记视图若在就局部重绘
      if (boundRoot) refresh(boundRoot).catch(() => {});
      onChanged();
    },
  });
}

/** 弹窗内的事件委托（与 bindEvents 的右栏分支同语义，但只服务弹窗面板） */
function bindModalEvents(mask) {
  mask.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-nt-act]');
    if (!el) return;
    const act = el.dataset.ntAct;
    if (act === 'mode') setEditing(mode !== 'edit');
    else if (act === 'toc-toggle') toggleToc();
    else if (act === 'fs-toggle') toggleFullscreen();
    else if (act === 'dp-close') { if (modalClose) modalClose(); }
    else if (act === 'dp-save') { await flushNow(); notify('已保存'); }
    else if (act === 'dp-cancel') await cancelEdit();
    else if (act === 'dp-pin') await togglePin();
    else if (act === 'dp-desktop') await toggleDesktopPin();
    else if (act === 'dp-archive') await toggleArchive();
    else if (act === 'dp-delete') await deleteFromDetail();
    else if (act === 'refs-jump') jumpToRefs();
  });
  mask.addEventListener('input', (e) => {
    if (e.target.closest && (e.target.closest('.nt-find') || !e.target.closest('.nt-dp'))) return;
    if (saver) saver.schedule();
  });
  mask.addEventListener('change', async (e) => {
    if (!e.target.closest || !e.target.closest('.nt-dp')) return;
    if (e.target.classList.contains('nt-tag-input')) {
      // 与右栏同语义：不 flush，交给防抖保存（否则「取消」回滚不掉 tag）
      if (saver) saver.schedule();
    } else if (e.target.classList.contains('nt-folder-select')) {
      if (saver) await saver.flush();
    }
  });
  // 与右栏同一套快捷键（弹窗挂在 body 下，#view 的委托够不到它，得自己绑一份）
  mask.addEventListener('keydown', handleFindShortcut, true);
  mask.addEventListener('mousedown', focusPreviewOnPress);
  mask.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S') && e.target.closest && e.target.closest('.nt-dp')) {
      e.preventDefault();
      flushNow().then(() => notify('已保存'));
    }
  });
}

/* ---------------- 弹窗形态的完整笔记界面（任务视图 → 顶栏「笔记」） ---------------- */

/**
 * 以弹窗打开「整块笔记界面」（目录 / 标签 + 列表 + 详情），不切换当前视图。
 *
 * 复用同一套 renderNotes / bindEvents / 右栏逻辑，只是把宿主从 #view 换成弹窗里的容器：
 * boundRoot 的语义本来就是「当前活着的笔记宿主」，换宿主后 markListActive、refresh、
 * 编辑器挂载、自动保存全都自然跟着走 —— 不给笔记模块再开一套并行实现，也就不会有两份
 * 状态互相打架（笔记模块里 editor / saver 是单例）。
 *
 * 关窗时 boundRoot 复位（容器随之被移除，留着会让 refresh 打到已脱离文档的 DOM 上）；
 * activeNoteId 故意保留 —— 再次打开还是上次那篇，和侧栏笔记视图的体验一致。
 */
export async function openNotesDock() {
  if (dockMask) return null;  // 已开着：不叠第二层
  if (modalRoot) return null; // 单篇笔记弹窗开着时让位（理论上点不到，遮罩挡住了）
  // 真的停在笔记视图里（正常入口是侧栏，此时顶栏按钮本来就是隐藏的）：弹窗形态没有意义
  if (boundRoot && boundRoot.isConnected && boundRoot.querySelector('.nt-wrap')) return null;

  return openPanelModal({
    title: '笔记',
    className: 'modal-notes-dock',
    html: '<div class="nt-dock" id="nt-dock"></div>',
    okText: '完成',
    showClose: true,
    resizable: true,
    resizeKey: 'notes-dock',
    minWidth: 820,
    minHeight: 480,
    headHtml: '<button type="button" class="modal-icon-btn" data-dock="max" title="最大化 / 还原">⤢</button>',
    // Esc 先给笔记搜索框清空用：和侧栏笔记视图里「Esc 退出搜索」保持一致，
    // 否则打了关键词按 Esc 会把整个弹窗关掉（见 modal.js 的 escGuard）
    escGuard: () => {
      const el = document.activeElement;
      return !!(el && el.id === 'nt-search' && el.value);
    },
    onMount: async (mask) => {
      dockMask = mask;
      dockHost = mask.querySelector('#nt-dock');
      mask.querySelector('[data-dock="max"]')?.addEventListener('click', () => {
        const panel = mask.querySelector('.modal');
        if (panel && typeof panel.__toggleMax === 'function') panel.__toggleMax();
      });
      // 骨架建在弹窗里：与侧栏笔记视图完全同一份 HTML / 同一个 bindEvents
      await renderNotes(dockHost);
    },
    onClose: () => {
      closePalette();
      // 与切走笔记视图同一策略：不弹确认打断用户，未落库的改动直接写掉
      if (!discardSave) flushNow().catch(() => {});
      exitFullscreen(); // 全屏面板是 fixed 的，弹窗没了它会浮在别的视图上
      disposeEditor();
      currentNote = null;
      baseline = null;
      dockMask = null;
      dockHost = null;
      boundRoot = null; // 宿主随弹窗一起被移除
      // 列表摘要 / 关联角标可能变了：让外层把当前视图刷一遍（与单篇笔记弹窗一致）
      onChanged();
    },
  });
}

/* ---------------- 事件绑定 ---------------- */

/**
 * 点在预览正文上时把键盘焦点收进详情面板。
 *
 * 预览区里没有可聚焦控件，点过正文后 activeElement 会停在 body —— 而 Ctrl+F / Ctrl+S
 * 都靠「事件目标就在 .nt-dp 里」来判断要不要接管，判定落空时快捷键看起来就是失灵。
 * `.nt-dp-scroll` 带 tabindex="-1"（见 detailHtml），可编程聚焦，正好当宿主。
 * 只接管「当前没有任何焦点控件」的情况，不抢输入框 / 链接的焦点。
 */
function focusPreviewOnPress(e) {
  const t = e.target;
  if (!t || typeof t.closest !== 'function') return;
  if (!t.closest('#nt-preview')) return;
  if (t.closest('a, button, input, textarea, select, [contenteditable="true"]')) return;
  const scroll = t.closest('.nt-dp-scroll');
  const active = document.activeElement;
  if (!scroll || (active && active !== document.body)) return;
  try { scroll.focus({ preventScroll: true }); } catch (err) { scroll.focus(); }
}

function bindEvents(root) {
  root.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-nt]');
    if (btn) { await onToolbar(btn.dataset.nt); return; }
    const el = e.target.closest('[data-nt-act]');
    if (!el) return;
    const act = el.dataset.ntAct;
    const id = Number(el.dataset.id);
    if (act === 'folder') { folderId = el.dataset.id === 'all' ? 'all' : Number(el.dataset.id); await refresh(root); }
    else if (act === 'folder-edit') { e.stopPropagation(); await editFolder(id); }
    else if (act === 'folder-del') { e.stopPropagation(); await removeFolder(id); }
    else if (act === 'tag') { tagId = tagId === id ? null : id; await refresh(root); }
    else if (act === 'tag-edit') { e.stopPropagation(); await editTag(id); }
    else if (act === 'tag-del') { e.stopPropagation(); await removeTag(id); }
    else if (act === 'open') { await openNote(id); }
    else if (act === 'restore') { await api.notes.restore(id); notify('笔记已恢复'); await refresh(root); }
    else if (act === 'purge') { await purgeNote(id); }
    else if (act === 'archive') { await toggleArchiveById(id); }
    else if (act === 'delete') { await confirmDeleteById(id); }
    // ---- 右栏 ----
    else if (act === 'mode') { setEditing(mode !== 'edit'); }
    else if (act === 'toc-toggle') { toggleToc(); }
    else if (act === 'fs-toggle') { toggleFullscreen(); }
    else if (act === 'dp-close') { await closeDetailPane(); }
    else if (act === 'dp-save') { await flushNow(); notify('已保存'); }
    else if (act === 'dp-cancel') { await cancelEdit(); }
    else if (act === 'dp-pin') { await togglePin(); }
    else if (act === 'dp-desktop') { await toggleDesktopPin(); }
    else if (act === 'dp-export') { await exportCurrentNote(); }
    else if (act === 'dp-archive') { await toggleArchive(); }
    else if (act === 'dp-delete') { await deleteFromDetail(); }
    else if (act === 'refs-jump') { jumpToRefs(); }
  });

  // 输入框混用两种绑定方式会踩坑：
  // bindEvents 只在「骨架首次创建」时执行一次（容器进了 WeakSet 就不再重复绑），
  // 而切走再回来时骨架会重建、#nt-search 是全新节点 —— 直接挂在旧节点上的监听就永远失联了，
  // 表现为「顶部搜索框打不出结果」。所以搜索框与其他输入一样走容器级委托。
  root.addEventListener('input', (e) => {
    if (e.target.id === 'nt-search') { scheduleSearch(root, e.target.value); return; }
    // 查找 / 替换浮条的输入框也在 .nt-dp 里，但不属于笔记内容：不能让打字把状态位变成「未保存」
    if (e.target.closest('.nt-find')) return;
    if (e.target.closest('.nt-dp') && saver) saver.schedule();
  });
  root.addEventListener('change', async (e) => {
    if (!e.target.closest('.nt-dp')) return;
    if (e.target.classList.contains('nt-tag-input')) {
      // 标签失焦：交给防抖保存（readPayload 直接读输入框文本，写库时一定是最新值）。
      // 这里**不能** flush —— 那会在「点取消」的 mousedown 阶段先把标签写进库，
      // 基线随之前移，取消就再也回滚不了这次标签改动了。
      if (saver) saver.schedule();
    } else if (e.target.classList.contains('nt-folder-select')) {
      if (saver) await saver.flush();
    }
  });
  // 点状态标签 → 立即重试
  root.addEventListener('click', (e) => {
    if (e.target.classList && e.target.classList.contains('nt-dp-state') && saver) saver.flush();
  });
  // 点在预览正文上时把键盘焦点收进面板（见 focusPreviewOnPress）
  root.addEventListener('mousedown', focusPreviewOnPress);
  // 捕获阶段吃掉 Ctrl+F / Ctrl+H：CodeMirror 的默认键表里本身就绑了 Ctrl-F → find
  // （lib/codemirror.js 的 pcDefault）—— 虽然 search 插件没一起打包、实际不会执行，
  // 但在捕获阶段先拦最稳，避免以后补了插件再跟它抢按键
  root.addEventListener('keydown', handleFindShortcut, true);
  root.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S') && e.target.closest('.nt-dp')) {
      e.preventDefault();
      flushNow().then(() => notify('已保存'));
      return;
    }
    // 搜索框：Enter 立即检索（不等防抖），Esc 退出搜索
    if (e.target.id === 'nt-search') {
      if (e.key === 'Enter') { e.preventDefault(); runSearch(root, e.target.value); }
      else if (e.key === 'Escape') { e.preventDefault(); clearSearch(); }
    }
  });
}

/* ---------------- 顶部搜索（标题 / 正文全文） ---------------- */

/** 输入停顿 220ms 才检索；本地 FTS + LIKE 兜底，足够快 */
let searchTimer = null;
function scheduleSearch(root, value) {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => runSearch(root, value), 220);
}

/** 执行一次检索（防抖到期 / Enter 都会走到这里） */
async function runSearch(root = boundRoot, value = '') {
  const next = String(value == null ? '' : value).trim();
  if (next === keyword) return;
  keyword = next;
  if (keyword) showTrash = false; // 搜索优先：不用再手动退出回收站才看得到结果
  if (!root) return;
  await loadList(root);
  syncToolbar(root);
}

/* ---------------- 正文查找 / 替换（Ctrl+F / Ctrl+H） ---------------- */

/**
 * 正文查找：所见即所得下只有一份渲染 DOM，读态 / 编辑态都走 dom 后端。
 * 源码不复存在，所以 Ctrl+H 只开查找条；替换改成「选中文字直接改写」。
 */
function findTarget() {
  const pane = detailPane();
  return {
    pane,
    backend: 'dom',
    getCm: () => null,
    getRoot: () => (pane ? pane.querySelector('#nt-preview') : null),
    onChange: () => { if (saver) saver.schedule(); schedulePreviewRefresh(); },
  };
}

/** 预览区里选中的词：Ctrl+F 预填，与编辑态的「拿编辑器选区」对齐（只取第一行） */
function selectionInPreview(pane) {
  try {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return '';
    const text = String(sel.toString() || '').split('\n')[0].trim();
    if (!text) return '';
    const root = pane && pane.querySelector('#nt-preview');
    if (!root || !sel.anchorNode || !root.contains(sel.anchorNode)) return '';
    return text.slice(0, 80);
  } catch (e) { return ''; }
}

/**
 * 打开查找浮条。源码态已移除，Ctrl+H 也只开查找（替换改为选中文字直接改写）。
 * @param {{replace?:boolean, seed?:string}} [o]
 */
function openNoteFind({ replace = false, seed } = {}) {
  const pane = detailPane();
  if (!pane) return;
  const target = findTarget();
  const seedText = seed != null ? seed : selectionInPreview(pane);
  const ok = openFindBar({
    pane: target.pane,
    backend: 'dom',
    getCm: () => null,
    getRoot: target.getRoot,
    replace: false,
    seed: seedText,
    onChange: target.onChange,
  });
  if (!ok) notify('正文还没准备好，请稍后再试');
  else if (replace) notify('所见即所得下没有源码，替换请直接选中文字改写');
}

/**
 * 快捷键判定（右栏与弹窗共用）。
 * 只吃「焦点落在笔记详情面板内」的 Ctrl+F / Ctrl+H —— 列表搜索框等处的 Ctrl+F 不受影响。
 * @returns {boolean} 是否已消费该按键
 */
function handleFindShortcut(e) {
  if (!e || e.altKey) return false;
  const k = String(e.key || '');
  const t = e.target;
  const inPane = !!(t && typeof t.closest === 'function' && t.closest('.nt-dp'));
  if (!inPane) return false;

  // 浮条开着时 Esc 也能关（焦点可能仍在正文里，浮条自己的 keydown 收不到）
  if (k === 'Escape') {
    if (!isFindOpen()) return false;
    e.preventDefault();
    e.stopPropagation();
    closeFindBar();
    return true;
  }

  if (!(e.ctrlKey || e.metaKey)) return false;
  const lower = k.toLowerCase();
  if (lower !== 'f' && lower !== 'h') return false;
  e.preventDefault();
  e.stopPropagation();
  openNoteFind({ replace: lower === 'h' });
  return true;
}

async function onToolbar(act) {
  const root = boundRoot;
  if (act === 'new') await createNote();
  else if (act === 'new-folder') await createFolder();
  else if (act === 'new-tag') await createTag();
  else if (act === 'clear-search') await clearSearch();
  else if (act === 'toggle-trash') { showTrash = !showTrash; if (showTrash) showArchived = false; await refresh(root); }
  else if (act === 'toggle-archived') { showArchived = !showArchived; if (showArchived) showTrash = false; await refresh(root); }
  else if (act === 'empty-trash') await emptyTrash();
  else if (act === 'kb') await openKbModal();
  else if (act === 'import') await importMarkdown();
  else if (act === 'export') await exportNotes();
}

/**
 * 导出「正在看的这一篇」：不弹筛选面板，直接落成单个 .md（图片 base64 内嵌）。
 * 先 flush 再导 —— 否则用户刚打的字还没落库，导出的会是上一版。
 */
async function exportCurrentNote() {
  const id = currentNote && currentNote.id;
  if (!id) { notify('没有打开的笔记'); return; }
  await flushNow();
  try {
    const r = await api.sync.exportNotes({ noteId: id, pack: 'single' });
    if (r && r.canceled) return;
    if (!r || !r.ok) { notify('导出失败'); return; }
    notify(`已导出：${r.filePath}`);
  } catch (e) {
    notify(`导出失败：${(e && e.message) || e}`);
  }
}

/**
 * 导出笔记：拉起笔记导出面板，入口就在「导入」旁边。
 * 目录 / 标签按当前筛选预置：正在看某个目录就默认导这个目录。
 */
async function exportNotes() {
  const mod = await import('./sync.js').catch(() => null);
  if (!mod || typeof mod.openNoteExportModal !== 'function') { notify('导出面板加载失败'); return; }
  try {
    await mod.openNoteExportModal({
      folderId: folderId === 'all' || folderId === UNFILED ? null : Number(folderId),
      tagId: tagId == null ? null : Number(tagId),
    });
  } catch (e) {
    notify(`打开导出面板失败：${(e && e.message) || e}`);
  }
}

/* ---------------- 导入 Markdown 笔记 ---------------- */

/** 供应用菜单 / 其它视图调用：先切到笔记视图（骨架要在），再弹导入框 */
export async function importNotesFromDisk() {
  await onSwitchView();
  await importMarkdown();
}

/**
 * 导入本地 Markdown：先选「文件 / 文件夹 + 落到哪个目录」，再弹系统文件框。
 * 目录导入会按子目录结构自动建笔记目录，相对路径的本地图片一并搬进附件目录。
 */
async function importMarkdown() {
  const rows = flattenFolders(folderList);
  const current = folderId === 'all' || folderId === UNFILED ? UNFILED : Number(folderId);
  let picked = null;
  const res = await openFormModal({
    title: '批量导入 Markdown 笔记',
    okText: '选择文件…',
    grid: false,
    fields: [
      {
        name: 'kind',
        label: '导入方式',
        type: 'choices',
        value: 'files',
        options: [
          { value: 'files', label: '选择文件（可多选）' },
          { value: 'dir', label: '整个文件夹（递归，保留目录结构）' },
        ],
        hint: '文件：只导入选中的 .md；文件夹：递归扫描并按子目录建笔记目录。',
      },
      {
        name: 'folderId',
        label: '导入到',
        type: 'select',
        value: String(current),
        options: [
          { value: String(UNFILED), label: '未分类' },
          ...rows.map((f) => ({ value: String(f.id), label: `${'　'.repeat(f.depth || 0)}${f.name}` })),
        ],
      },
      {
        name: 'titleFrom',
        label: '标题取自',
        type: 'choices',
        value: 'h1',
        options: [
          { value: 'h1', label: '首个一级标题（没有就用文件名）' },
          { value: 'file', label: '文件名' },
        ],
      },
      {
        name: 'importImages',
        label: '图片',
        type: 'choices',
        value: 'yes',
        options: [
          { value: 'yes', label: '连同本地图片一起导入（推荐）' },
          { value: 'no', label: '只导入文字，图片保持原链接' },
        ],
        hint: '相对路径的本地图片会复制进附件目录，正文中改写成 todo-media:/// 引用。',
      },
    ],
    onSubmit: (values) => { picked = values; },
  });
  if (!res || !picked) return;
  const kind = picked.kind === 'dir' ? 'dir' : 'files';
  const r = await api.notes.importMd(kind, {
    folderId: Number(picked.folderId) || null,
    tags: [],
    titleFrom: picked.titleFrom === 'file' ? 'file' : 'h1',
    importImages: picked.importImages !== 'no',
  }).catch((e) => ({ ok: false, message: (e && e.message) || String(e) }));

  if (r.canceled) return;
  if (!r.ok) { notify(r.message || '导入失败'); return; }
  if (!r.imported) { notify('没有可导入的 Markdown 文件'); return; }
  showTrash = false;
  showArchived = false;
  // 处在搜索 / 归档 / 回收站筛选态时新笔记会被过滤掉，先回到全量列表再打开
  keyword = '';
  const search = boundRoot && boundRoot.querySelector('#nt-search');
  if (search) search.value = '';
  await refresh(boundRoot);
  const img = r.images ? `，${r.images} 张图片` : '';
  const skip = (r.skipped && r.skipped.length) ? `，${r.skipped.length} 个文件跳过` : '';
  notify(`已导入 ${r.imported} 篇笔记${img}${skip}`);
  if (r.notes && r.notes.length) await openNote(r.notes[0].id);
}

async function clearSearch() {
  keyword = '';
  const search = boundRoot && boundRoot.querySelector('#nt-search');
  if (search) search.value = '';
  await refresh(boundRoot);
}

/* ---------------- 新建 / 目录 / 标签 ---------------- */

export async function createNote(preset = {}) {
  const note = await api.notes.create({
    title: preset.title || '未命名笔记',
    contentMd: preset.contentMd || '',
    folderId: preset.folderId ?? (folderId === 'all' || folderId === UNFILED ? null : Number(folderId)),
  }).catch((e) => { notify((e && e.message) || '新建失败'); return null; });
  if (!note) return null;
  showTrash = false;
  showArchived = false;
  // 搜索态下新建的笔记会被关键词过滤掉（看起来像「新建无效」），先退出搜索
  if (keyword) {
    keyword = '';
    const search = boundRoot && boundRoot.querySelector('#nt-search');
    if (search) search.value = '';
  }
  await refresh(boundRoot);
  notify('已新建笔记：输入标题与正文，会自动保存');
  // 新笔记直接进编辑态并选中标题占位文案，打字即可替换
  await openNote(note.id, { mode: 'edit', focusTitle: true });
  return note;
}

async function createFolder() {
  const ok = await openFormModal({
    title: '新增笔记目录',
    width: 460,
    fields: [
      { name: 'name', label: '目录名', placeholder: '如：技术方案 / 会议沉淀' },
      {
        name: 'parentId', label: '上级目录', type: 'select',
        options: [{ value: '', label: '（顶级目录）' }, ...flattenFolders(folderList).map((f) => ({
          value: String(f.id), label: `${'　'.repeat(f.depth || 0)}${f.name}`,
        }))],
      },
    ],
    onSubmit: async (v) => {
      if (!v.name.trim()) return '目录名不能为空';
      await api.noteFolders.create({ name: v.name.trim(), parentId: v.parentId ? Number(v.parentId) : null });
      await refresh(boundRoot);
      return undefined;
    },
  });
  if (ok) notify('目录已创建');
}

async function editFolder(id) {
  const f = folderList.find((x) => x.id === id);
  if (!f) return;
  await openFormModal({
    title: '编辑目录',
    width: 460,
    fields: [
      { name: 'name', label: '目录名', value: f.name },
      {
        name: 'parentId', label: '上级目录', type: 'select', value: f.parent_id == null ? '' : String(f.parent_id),
        options: [{ value: '', label: '（顶级目录）' }, ...flattenFolders(folderList)
          .filter((x) => x.id !== id)
          .map((x) => ({ value: String(x.id), label: `${'　'.repeat(x.depth || 0)}${x.name}` }))],
      },
    ],
    onSubmit: async (v) => {
      if (!v.name.trim()) return '目录名不能为空';
      await api.noteFolders.update(id, { name: v.name.trim(), parentId: v.parentId ? Number(v.parentId) : null });
      await refresh(boundRoot);
      return undefined;
    },
  });
}

async function removeFolder(id) {
  const f = folderList.find((x) => x.id === id);
  if (!f) return;
  const ok = await openPromptModal({
    title: '删除目录',
    label: `删除「${f.name}」？子目录会提升到上级，目录内的笔记移到上级（不会删除笔记）。输入目录名确认：`,
    placeholder: f.name,
    okText: '删除目录',
    onSubmit: async (v) => {
      if (String(v).trim() !== f.name) return '输入的目录名不一致';
      await api.noteFolders.remove(id);
      if (String(folderId) === String(id)) folderId = 'all';
      await refresh(boundRoot);
      return undefined;
    },
  });
  if (ok) notify('目录已删除');
}

async function createTag() {
  const ok = await openPromptModal({
    title: '新增笔记标签',
    label: '标签名',
    placeholder: '如：方案 / 复盘 / 规范',
    onSubmit: async (v) => {
      if (!String(v).trim()) return '标签名不能为空';
      await api.noteTags.create(String(v).trim());
      await refresh(boundRoot);
      return undefined;
    },
  });
  if (ok) notify('标签已创建');
}

/** 编辑标签（重命名 / 改色）；改名后右栏与详情里的标签显示要同步刷新 */
async function editTag(id) {
  const t = tagList.find((x) => Number(x.id) === Number(id));
  if (!t) return;
  const ok = await openFormModal({
    title: '编辑标签',
    width: 420,
    grid: false,
    fields: [
      { name: 'name', label: '标签名', value: t.name, placeholder: '标签名' },
      { name: 'color', label: '颜色', type: 'color', value: t.color || '#8896ab' },
    ],
    onSubmit: async (v) => {
      if (!String(v.name || '').trim()) return '标签名不能为空';
      await api.noteTags.update(id, { name: String(v.name).trim(), color: v.color });
      await refresh(boundRoot);
      return undefined;
    },
  });
  if (!ok) return;
  await syncOpenNoteTags();
  notify('标签已更新');
}

/**
 * 删除标签：引用关系由库级联清理（笔记本身保留），删除后即时刷新并持久化。
 * 若右栏正开着笔记，把它的标签显示与 baseline 一并同步——否则「取消」会把
 * 已删除的标签 id 写回保存，界面看起来像「删了又回来了」。
 */
async function removeTag(id) {
  const t = tagList.find((x) => Number(x.id) === Number(id));
  if (!t) return;
  const count = Number(t.note_count) || 0;
  const ok = await new Promise((resolve) => {
    openPanelModal({
      title: `删除标签「${t.name}」`,
      className: 'modal-note-delete',
      html: `<div class="nt-del-hint">该标签被 ${count} 篇笔记使用。删除后笔记本身保留，仅移除这个标签（引用关系立即清理，不可恢复）。</div>
        <div class="nt-del-ops">
          <button class="ghost-btn chip-danger" data-del="yes">删除标签</button>
        </div>`,
      okText: '取消',
      onMount: (mask, close) => {
        mask.querySelector('[data-del="yes"]')?.addEventListener('click', () => { resolve(true); close(false); });
      },
      onClose: () => resolve(false),
    });
  });
  if (!ok) return;
  await api.noteTags.remove(id);
  if (tagId === id || Number(tagId) === Number(id)) tagId = null;
  await refresh(boundRoot);
  await syncOpenNoteTags();
  onChanged();
  notify('标签已删除');
}

/** 标签增删改后，同步右栏正在编辑的笔记：标签输入框显示与保存基线 */
async function syncOpenNoteTags() {
  if (!activeNoteId || !currentNote) return;
  const fresh = await api.notes.get(currentNote.id).catch(() => null);
  if (!fresh) return;
  currentNote = { ...currentNote, tags: fresh.tags };
  const input = detailPane()?.querySelector('.nt-tag-input');
  if (input) input.value = (fresh.tags || []).map((x) => x.name).join('，');
  if (baseline && Number(baseline.id) === Number(currentNote.id)) {
    baseline = { ...baseline, tagNames: normTagText((fresh.tags || []).map((x) => x.name).join('，')) };
  }
}

/* ---------------- 右栏行内操作 ---------------- */

async function togglePin() {
  if (!currentNote) return;
  await flushNow();
  currentNote = await api.notes.pin(currentNote.id, !currentNote.pinned);
  const btn = (modalRoot || boundRoot)?.querySelector?.('[data-nt-act="dp-pin"]');
  if (btn) btn.textContent = currentNote.pinned ? '取消置顶' : '📌 置顶';
  updateListItem(currentNote);
  notify(currentNote.pinned ? '已置顶' : '已取消置顶');
}

/**
 * 笔记也能钉到桌面：浮窗是「投影」，内容仍从库里实时读，钉住只是多一个入口。
 * 这里只管主窗口这侧的按钮态 —— 真实的开关在主进程（desktop-window.js），
 * 所以每次都以 list() 的结果为准，不自己记状态。
 */
async function toggleDesktopPin() {
  if (!currentNote) return;
  try {
    const list = await api.desktop.list();
    const hit = (list || []).find((p) => p.kind === 'note' && Number(p.refId) === Number(currentNote.id));
    if (hit) {
      await api.desktop.unpin(hit.id);
      notify('已取消钉住');
    } else {
      await api.desktop.pin('note', currentNote.id);
      notify('已钉到桌面：在小窗里可以直接编辑');
    }
  } catch (e) {
    notify((e && e.message) || '操作失败');
  }
  await paintDesktopPinBtn();
}

/** 按钮文案跟着「是否已钉」走（详情每次挂载后都刷一次） */
async function paintDesktopPinBtn() {
  const btn = (modalRoot || boundRoot)?.querySelector?.('[data-nt-act="dp-desktop"]');
  if (!btn || !currentNote) return;
  let hit = null;
  try {
    const list = await api.desktop.list();
    hit = (list || []).find((p) => p.kind === 'note' && Number(p.refId) === Number(currentNote.id)) || null;
  } catch (e) {
    return; // 读失败保留原样，不要闪成「未钉」
  }
  btn.textContent = hit ? '🖥 取消钉住' : '🖥 钉到桌面';
  btn.title = hit
    ? '从桌面移除这个笔记小窗（也可以在小窗的 ⋯ 菜单里点「取消钉住」）'
    : '在桌面上单独开一个小窗显示这篇笔记，可直接在小窗里编辑';
}

async function toggleArchive() {
  if (!currentNote) return;
  await flushNow();
  currentNote = await api.notes.archive(currentNote.id, !currentNote.archived);
  const btn = (modalRoot || boundRoot)?.querySelector?.('[data-nt-act="dp-archive"]');
  if (btn) btn.textContent = currentNote.archived ? '取消归档' : '🗄 归档';
  updateListItem(currentNote);
  notify(currentNote.archived ? '已归档（仍可被检索与引用）' : '已取消归档');
  if (showArchived !== !!currentNote.archived) await loadList(boundRoot);
  onChanged();
}

/** 右栏的「删除」：说明影响面后让用户选回收站 / 彻底删除 */
async function deleteFromDetail() {
  if (!currentNote) return;
  const note = currentNote;
  if (!(await guardUnsaved())) return;
  const choice = await askDeleteChoice(note);
  if (choice === 'trash') {
    await api.notes.trash(note.id);
    discardSave = true;
    notify('笔记已移入回收站');
    await afterDelete(note.id);
  } else if (choice === 'purge') {
    discardSave = true;
    const res = await api.notes.purge(note.id).catch((e) => { notify((e && e.message) || '删除失败'); return null; });
    if (res) {
      notify(res.unlinkedTasks?.length
        ? `已彻底删除，并解除 ${res.unlinkedTasks.length} 个任务的引用`
        : '已彻底删除');
      await afterDelete(note.id);
    }
  }
}

async function afterDelete(id) {
  exitFullscreen(); // 面板整块要被清空：先退出全屏，别把 Esc 监听器留在 document 上
  disposeEditor();
  activeNoteId = null;
  currentNote = null;
  baseline = null;
  const scope = modalRoot || boundRoot;
  const box = scope && scope.querySelector ? scope.querySelector('#nt-detail') : null;
  if (box) box.innerHTML = '';
  if (boundRoot) await refresh(boundRoot);
  onChanged();
  // 弹窗里删的：笔记已经没了，把弹窗一起收掉
  if (modalRoot && modalClose) modalClose();
  void id;
}

/** 常驻引用抽屉：≥5 条默认折叠成一行；展开态按笔记 id 记，重绘后保持 */
const REF_FOLD_LIMIT = 5;
const refsExpanded = new Set();

async function renderRefs(pane, note) {
  const box = pane.querySelector('#nt-refs');
  if (!box) return;
  const tasks = await api.taskNotes.byNote(note.id).catch(() => []);
  const expanded = refsExpanded.has(note.id);
  const foldable = tasks.length >= REF_FOLD_LIMIT;
  const shown = foldable && !expanded ? [] : tasks;

  // meta 区徽章：数量入口，点击展开抽屉（抽屉就在底栏上方，不需要滚动）
  const chip = pane.querySelector('#nt-ref-chip');
  const count = pane.querySelector('#nt-ref-count');
  if (chip) {
    chip.hidden = tasks.length === 0;
    chip.setAttribute('aria-expanded', String(expanded));
  }
  if (count) count.textContent = String(tasks.length);

  box.hidden = tasks.length === 0;
  box.classList.toggle('is-expanded', expanded);
  box.innerHTML = `
    <button type="button" class="nt-refs-head" data-nt-act="refs-toggle"
            aria-expanded="${expanded}" title="${expanded ? '收起引用列表' : '展开引用列表'}">
      <span class="nt-refs-mark" aria-hidden="true">↗</span>
      <span class="nt-refs-label">被 ${tasks.length} 个任务引用</span>
      <span class="nt-refs-meta">${foldable ? (expanded ? '收起' : `展开全部 ${tasks.length} 条`) : '点击查看'}</span>
      <span class="nt-refs-caret" aria-hidden="true">${expanded ? '▾' : '▸'}</span>
    </button>
    ${shown.length ? `<ul class="nt-ref-list">${shown.map((t, i) => `
      <li>
        <span class="nt-ref-index" aria-hidden="true">${String(i + 1).padStart(2, '0')}</span>
        <span class="nt-ref-name" title="${esc(t.title)}">${t.completed ? '✓ ' : ''}${esc(t.title)}</span>
        <button class="mini-btn" data-nt-act="open-task" data-id="${t.id}">打开</button>
        <button class="mini-btn" data-nt-act="unlink-task" data-id="${t.id}" data-note="${note.id}">取消关联</button>
      </li>`).join('')}</ul>` : ''}`;

  box.querySelectorAll('[data-nt-act="open-task"]').forEach((b) => {
    b.addEventListener('click', () => openDetail(Number(b.dataset.id)));
  });
  box.querySelectorAll('[data-nt-act="unlink-task"]').forEach((b) => {
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      await api.taskNotes.unlink(Number(b.dataset.id), Number(b.dataset.note));
      notify('已取消任务关联');
      await renderRefs(pane, note);
      onChanged();
    });
  });
  box.querySelector('[data-nt-act="refs-toggle"]')?.addEventListener('click', () => toggleRefs(note.id));
}

function toggleRefs(noteId) {
  if (refsExpanded.has(noteId)) refsExpanded.delete(noteId); else refsExpanded.add(noteId);
  const pane = detailPane();
  if (pane && currentNote && currentNote.id === noteId) renderRefs(pane, currentNote);
}

/** meta 区徽章：展开引用抽屉并给一次短暂视觉脉冲，让视线自然落到常数行高的抽屉上 */
function jumpToRefs() {
  const pane = detailPane();
  const current = currentNote;
  if (!pane || !current) return;
  const box = pane.querySelector('#nt-refs');
  if (!refsExpanded.has(current.id)) {
    refsExpanded.add(current.id);
    renderRefs(pane, current);
  }
  if (box) {
    box.classList.remove('is-pulsing');
    void box.offsetWidth; // 重置动画
    box.classList.add('is-pulsing');
    setTimeout(() => box.classList.remove('is-pulsing'), 900);
  }
}

function disposeSaver() {
  if (saver) { saver.dispose(); saver = null; }
}

function disposeEditor() {
  disposeSaver();
  clearTimeout(previewTimer);
  previewTimer = null;
  // 查找 / 替换浮条挂在详情面板里：整个 innerHTML 重建前必须撤掉
  closeFindBar({ keepFocus: true });
  try { if (editor && editor.dispose) editor.dispose(); } catch (e) { /* 编辑器已随 DOM 移除 */ }
  editor = null;
  dirty = false;
}

/** 视图被切走时调用（避免已销毁的自动保存器继续写库） */
export function disposeNotes() {
  // 切视图不再弹窗打断用户：有未落库的改动就直接兜底写掉，绝不丢内容
  if (dirty && saver) saver.flush().catch(() => {});
  closePalette();
  // 全屏面板是 position:fixed 的，视图容器的隐藏盖不住它 —— 不先退出会一直浮在别的视图上
  exitFullscreen();
  disposeEditor();
  currentNote = null;
  baseline = null;
  activeNoteId = null;
}

/* ---------------- 归档 / 删除策略 ---------------- */

/** 列表行上的归档 / 取消归档（不必打开详情） */
async function toggleArchiveById(id) {
  const row = lastList.find((n) => n.id === id);
  const next = !(row && row.archived);
  await api.notes.archive(id, next);
  notify(next ? '已归档（仍可被检索与引用）' : '已取消归档');
  await refresh(boundRoot);
  if (Number(activeNoteId) === Number(id)) {
    currentNote = await api.notes.get(id).catch(() => null);
    const btn = boundRoot && boundRoot.querySelector('[data-nt-act="dp-archive"]');
    if (btn && currentNote) btn.textContent = currentNote.archived ? '取消归档' : '🗄 归档';
  }
  onChanged();
}

async function emptyTrash() {
  const ok = await openPromptModal({
    title: '清空回收站',
    label: `将彻底删除回收站里的 ${lastList.length} 篇笔记（不可恢复，图片一并删除）。输入「清空」确认：`,
    placeholder: '清空',
    okText: '清空回收站',
    onSubmit: async (v) => {
      if (String(v).trim() !== '清空') return '请输入「清空」确认';
      const res = await api.notes.emptyTrash();
      notify(`已彻底删除 ${res.removed || 0} 篇笔记`);
      if (activeNoteId) await afterDelete(activeNoteId);
      else await refresh(boundRoot);
      onChanged();
      return undefined;
    },
  });
  void ok;
}

/**
 * 删除确认：先告知影响面，再让用户选「移入回收站」还是「彻底删除」。
 * - 移入回收站：正文与任务引用都保留，恢复后引用自动复原；笔记从知识库索引里摘除。
 * - 彻底删除：先摘掉所有任务引用（task_notes），再删正文与图片，不可恢复。
 */
async function askDeleteChoice(note) {
  const tasks = await api.taskNotes.byNote(note.id).catch(() => []);
  const listHtml = tasks.length
    ? `<div class="nt-del-warn">⚠️ 这篇笔记被 ${tasks.length} 个任务引用：</div>
       <ul class="nt-del-list">${tasks.map((t) => `<li>${t.completed ? '✅' : '⏳'} ${esc(t.title)}</li>`).join('')}</ul>`
    : '<div class="nt-del-warn">这篇笔记没有被任务引用，可直接删除。</div>';
  const purgeText = tasks.length ? `彻底删除（解除 ${tasks.length} 个任务引用）` : '彻底删除';
  // 两个动作都放在弹窗内容里（而不是底部 extraButtons）：extraButtons 的 handler 拿不到
  // 关闭回调，会让「彻底删除」之后的 await 永远等下去。
  return new Promise((resolve) => {
    openPanelModal({
      title: `删除《${note.title || '未命名笔记'}》`,
      className: 'modal-note-delete',
      html: `${listHtml}
        <div class="nt-del-hint">移入回收站后仍可恢复，任务里的引用也会保留；彻底删除不可恢复（连图片一起删）。</div>
        <div class="nt-del-ops">
          <button class="ghost-btn" data-del="trash">移入回收站</button>
          <button class="ghost-btn chip-danger" data-del="purge">${esc(purgeText)}</button>
        </div>`,
      okText: '取消',
      onMount: (mask, close) => {
        mask.querySelector('[data-del="trash"]')?.addEventListener('click', () => { resolve('trash'); close(false); });
        mask.querySelector('[data-del="purge"]')?.addEventListener('click', () => { resolve('purge'); close(false); });
      },
      onClose: () => resolve(null),
    });
  });
}

async function confirmDeleteById(id) {
  const note = await api.notes.get(id).catch(() => null);
  if (!note) return;
  if (Number(activeNoteId) === Number(id)) await flushNow();
  const choice = await askDeleteChoice(note);
  if (choice === 'trash') {
    await api.notes.trash(note.id);
    notify('笔记已移入回收站');
    if (Number(activeNoteId) === Number(id)) await afterDelete(id);
    else await refresh(boundRoot);
    onChanged();
  } else if (choice === 'purge') {
    await purgeNote(note.id);
  }
}

async function purgeNote(id) {
  const res = await api.notes.purge(id).catch((e) => { notify((e && e.message) || '删除失败'); return null; });
  if (!res) return;
  notify(res.unlinkedTasks?.length
    ? `已彻底删除，并解除 ${res.unlinkedTasks.length} 个任务的引用`
    : '已彻底删除');
  if (Number(activeNoteId) === Number(id)) await afterDelete(id);
  else await refresh(boundRoot);
  onChanged();
}

/* ---------------- 知识库问答（智能检索） ---------------- */

/** 历史条目的时间标签：今天显示时分，其余显示月-日 时分 */
function fmtHistTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const now = new Date();
  return d.toDateString() === now.toDateString()
    ? `今天 ${hm}`
    : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`;
}

/* 与 AI 检索共用同一套 .search-* 骨架与样式：左边历史、右边结果。
   知识库特有的一点是「检索范围」目录多选，收窄成 hero 下方一条紧凑 chips。 */
let kbRootEl = null;
const kbq = (id) => (kbRootEl ? kbRootEl.querySelector(`#${id}`) : null);
const KB_SAMPLES = ['最近讨论的灰度发布方案', '这个项目的背景是什么', '会议里定下的截止时间', '接口鉴权是怎么设计的'];

function kbPanelHtml() {
  return `
    <div class="search-panel">
      <div class="search-hero">
        <div class="search-field">
          <span class="sf-ico" aria-hidden="true">🔍</span>
          <input id="kb-q-input" type="text" spellcheck="false" autocomplete="off"
                 placeholder="就你的笔记提问，例如：上次讨论的灰度发布方案是什么？" />
        </div>
        <button id="kb-ask-btn" class="primary-btn">提问</button>
      </div>
      <div class="kb-scope">
        <span class="kb-scope-label">检索范围</span>
        <div class="kb-scope-opts" id="kb-scope"></div>
      </div>
      <div class="search-note" id="kb-note"></div>
      <div class="search-main">
        <aside class="search-side">
          <div class="sh-head">
            <span class="sh-title">提问历史</span>
            <span class="sh-count" id="kb-history-count"></span>
          </div>
          <ul class="sh-list" id="kb-history"><li class="sh-empty">加载中…</li></ul>
        </aside>
        <section class="search-stage">
          <div class="search-empty" id="kb-empty">
            <div class="se-ico" aria-hidden="true">🧠</div>
            <div class="se-title">就你的笔记提问</div>
            <div class="se-sub">把你沉淀的笔记当知识库：AI 从相关片段里总结答案，点引用来源可打开原文定位</div>
            <div class="se-chips">
              ${KB_SAMPLES.map((k) => `<button type="button" class="se-chip">${esc(k)}</button>`).join('')}
            </div>
          </div>
          <div class="search-summary markdown-body" id="kb-summary" hidden></div>
          <ul class="search-results" id="kb-results"></ul>
        </section>
      </div>
    </div>`;
}

function kbPlaceholder(on) {
  const el = kbq('kb-empty');
  if (el) el.hidden = !on;
}

/** 以笔记库为检索来源向 AI 提问；无 AI 配置时降级为「只展示召回片段」 */
async function openKbModal() {
  const existing = document.querySelector('.modal-mask .modal-kb');
  if (existing) {
    // 已开着：不叠第二层，只聚焦（两层 openPanelModal 会让一次 Esc 连关两层）
    const input = existing.querySelector('#kb-q-input');
    if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
    return;
  }
  await openPanelModal({
    title: '知识库问答（检索来源：笔记）',
    className: 'modal-kb',
    showClose: true,
    okText: '关闭',
    resizable: true,
    resizeKey: 'kb-search',
    minWidth: 620,
    minHeight: 420,
    // 与 AI 检索一致：只有显式「关闭」/ ✕ 退出，遮罩误点 / Esc 都不许把结果弄丢
    closeOnMask: false,
    closeOnEsc: false,
    html: kbPanelHtml(),
    onMount: async (root) => {
      kbRootEl = root;
      const input = kbq('kb-q-input');
      const askBtn = kbq('kb-ask-btn');
      const note = kbq('kb-note');
      const scopeBox = kbq('kb-scope');
      let scopeIds = [];

      /* ---- 检索范围（分类多选）：不选任何分类 = 全部笔记；目录含子目录 ---- */
      const folders = await api.noteFolders.list().catch(() => []);
      if (!kbRootEl) return; // 读目录期间窗已关
      const paintScope = () => {
        if (!scopeBox) return;
        const chips = [{ id: 0, name: '全部' }, ...folders.map((f) => ({ id: f.id, name: f.name }))];
        scopeBox.innerHTML = chips.map((c) => {
          const active = c.id === 0 ? !scopeIds.length : scopeIds.includes(Number(c.id));
          return `<button type="button" class="kb-scope-chip${active ? ' active' : ''}" data-scope="${c.id}">${esc(c.name)}</button>`;
        }).join('');
      };
      scopeBox?.addEventListener('click', (e) => {
        const chip = e.target.closest('[data-scope]');
        if (!chip) return;
        const fid = Number(chip.dataset.scope);
        if (fid === 0) scopeIds = []; // 「全部」一键清空
        else {
          const i = scopeIds.indexOf(fid);
          if (i >= 0) scopeIds.splice(i, 1); else scopeIds.push(fid);
        }
        paintScope();
      });
      paintScope();

      // 知识库状态：作为提问前的提示语（有内容才显示，与 .search-note 的空态一致）
      const s = await api.kb.stats(1).catch(() => null);
      if (s && note) note.textContent = `已沉淀 ${s.note_count} 篇笔记，索引 ${s.indexed_note_count} 篇 / ${s.chunk_count} 个分块`;

      const ask = async () => {
        const question = (input.value || '').trim();
        if (!question) { notify('请输入问题'); return; }
        kbPlaceholder(false);
        note.textContent = '检索中（改写查询 → 多路召回：全文 / 笔记级 / 模糊 → AI 重排）…';
        const summary = kbq('kb-summary');
        const results = kbq('kb-results');
        if (summary) { summary.hidden = true; summary.innerHTML = ''; }
        if (results) results.innerHTML = '<li class="sr-loading"><i></i>正在从笔记里找答案…</li>';
        askBtn.disabled = true;
        // folderIds：把检索与回答限定在所选分类（含子目录）内；空数组 = 全部笔记
        const res = await api.kb.ask({ question, topK: 8, folderIds: scopeIds.slice() }).catch((e) => ({ __err: e.message }));
        askBtn.disabled = false;
        if (!kbRootEl) return; // 等待期间用户可能已关窗
        paintKbResult(res, question);
        kbLoadHistory(); // 本次提问已落库，刷新历史
      };
      askBtn.addEventListener('click', ask);
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); ask(); } });
      root.querySelectorAll('.se-chip').forEach((chip) => {
        chip.addEventListener('click', () => { input.value = chip.textContent.trim(); ask(); });
      });

      // 底部左侧说明：与 AI 检索同款，「不关就是能关」这件事得写出来
      const foot = root.querySelector('.modal-foot');
      if (foot) {
        const hint = document.createElement('span');
        hint.className = 'search-foot-hint';
        hint.textContent = '提问会存进历史 · 点引用来源打开原文 · 只有点「关闭」或 ✕ 才退出';
        foot.prepend(hint);
      }
      kbBindHistory();
      kbLoadHistory();
      input.focus();
    },
    onClose: () => { kbRootEl = null; },
  });
}

/** 回填一次问答结果（新提问与回看历史共用），结构与 AI 检索的结果区对齐 */
function paintKbResult(res, question) {
  if (!kbRootEl) return;
  const summary = kbq('kb-summary');
  const results = kbq('kb-results');
  const note = kbq('kb-note');
  const input = kbq('kb-q-input');
  if (!summary || !results) return;
  kbPlaceholder(false);
  if (input && question) input.value = question;
  if (!res || res.__err) {
    if (note) note.textContent = '检索失败';
    results.innerHTML = `<li class="sr-empty"><div class="sr-empty-title">检索失败：${esc((res && res.__err) || '未知错误')}</div></li>`;
    return;
  }
  const hits = res.hits || [];
  const flag = (res.meta && res.meta.reranked) ? ' · 已 AI 重排' : '';
  // 回答放 .search-summary（markdown-body），与 AI 检索的总结块同一个视觉位置
  if (res.answer) {
    summary.innerHTML = renderSafeMarkdown(res.answer);
    summary.hidden = false;
    enhanceMarkdown(summary);
  } else {
    summary.hidden = true;
    summary.innerHTML = '';
  }
  if (res.degraded && res.reason === 'no-hit') {
    if (note) note.textContent = '知识库里没有命中相关内容';
    results.innerHTML = '<li class="sr-empty"><div class="sr-empty-title">没有找到相关内容</div><div class="sr-empty-sub">换个说法，或在「检索范围」里切到全部笔记再试</div></li>';
    return;
  }
  if (res.degraded && res.reason === 'no-ai') {
    if (note) note.textContent = `未配置 AI 接口，以下是本地召回的 ${hits.length} 条片段`;
    results.innerHTML = `<li class="sr-banner sr-banner-multi">📚 <b>${hits.length} 条召回片段</b>：可在「AI 设置」里配置接口后获得总结与语义重排</li>${kbHitsHtml(hits)}`;
  } else if (res.degraded) {
    if (note) note.textContent = `AI 调用失败（${res.reason || ''}），展示本地召回片段`;
    results.innerHTML = `<li class="sr-banner sr-banner-multi">⚠️ AI 总结失败（${esc(res.reason || '')}），以下为本地召回结果</li>${kbHitsHtml(hits)}`;
  } else {
    if (note) note.textContent = `已生成回答 · 引用 ${hits.length} 篇笔记${flag}`;
    results.innerHTML = hits.length
      ? `<li class="sr-banner sr-banner-unique">📚 <b>${hits.length} 条引用来源</b>：点标题打开原文并定位</li>${kbHitsHtml(hits)}`
      : '';
  }
  // 引用来源：整条可点，关窗后右栏打开笔记并高亮命中词（保留知识库特有的溯源能力）
  results.querySelectorAll('.kb-hit').forEach((li) => {
    li.addEventListener('click', async () => {
      const id = Number(li.dataset.id);
      if (!id) { notify('这条来源没有关联笔记'); return; }
      kbRootEl?.querySelector('[data-modal="ok"]')?.click();
      await openNote(id, { focusTerm: li.dataset.term || question || '' });
    });
  });
}

function kbHitsHtml(hits = []) {
  if (!hits.length) return '';
  return hits.map((h, i) => {
    const pct = Math.max(8, Math.min(100, Number(h.relevance) || 0));
    const conf = pct >= 70 ? 'high' : (pct >= 40 ? 'mid' : 'low');
    const confText = { high: '高相关', mid: '中等', low: '弱相关' }[conf];
    const matchTxt = h.matchedBy ? matchLabel(h.matchedBy) : '';
    const why = [
      `<span class="sr-conf sr-conf-${conf}">[${i + 1}] ${confText}</span>`,
      matchTxt ? `<span class="sr-reasons">命中：${esc(matchTxt)}</span>` : '',
      `<span class="sr-score" title="相关度 ${pct}%"><i style="width:${pct}%"></i></span>`,
    ].filter(Boolean).join('');
    return `<li class="search-result-item kb-hit" data-id="${h.noteId ?? ''}" data-term="${esc(h.matchTerm || '')}" title="点击打开原文并定位">
      <div class="sr-row">
        <span class="sr-status">📄</span>
        <span class="sr-title">${esc(h.title || '未命名笔记')}</span>
        ${h.headingPath ? `<span class="sr-meta">${esc(h.headingPath)}</span>` : ''}
        <span class="sr-arrow">›</span>
      </div>
      <div class="sr-why">${why}</div>
      <div class="kb-hit-body">${highlightKeyword(h.snippet || String(h.content || '').slice(0, 220), h.matchTerm || '')}</div>
    </li>`;
  }).join('');
}

/* ---- 提问历史（左栏，与 AI 检索同款 .sh-* 结构） ---- */
async function kbLoadHistory() {
  const box = kbq('kb-history');
  const count = kbq('kb-history-count');
  if (!box) return;
  const list = await api.kb.qaList(30).catch(() => []);
  if (!kbRootEl || !box.isConnected) return; // 读历史期间窗已关
  if (count) count.textContent = list.length ? `${list.length} 条` : '';
  if (!list.length) {
    box.innerHTML = '<li class="sh-empty">还没有提问记录<br>问过的问题会留在这里，方便回看</li>';
    return;
  }
  box.innerHTML = list.map((h) => `<li class="sh-item" data-id="${h.id}" title="${esc(h.question)}">
    <div class="sh-main">
      <div class="sh-kw">${esc(h.question)}</div>
      <div class="sh-sub">${esc(fmtHistTime(h.created_at))} · ${h.hit_count} 条引用${h.degraded ? ' · 无回答' : ''}</div>
    </div>
    <button type="button" class="sh-del" data-act="del" title="删除这条记录">✕</button>
  </li>`).join('');
}

function kbBindHistory() {
  const box = kbq('kb-history');
  if (!box || box.__kbBound) return;
  box.__kbBound = true;
  box.addEventListener('click', async (e) => {
    const item = e.target.closest('.sh-item');
    if (!item) return;
    const id = Number(item.dataset.id);
    if (e.target.closest('[data-act="del"]')) {
      await api.kb.qaRemove(id).catch(() => {});
      kbLoadHistory();
      return;
    }
    const rec = await api.kb.qaGet(id).catch(() => null);
    if (!rec) { notify('读取这条记录失败'); return; }
    if (!kbRootEl) return;
    const note = kbq('kb-note');
    if (note) note.textContent = `回看历史：${fmtHistTime(rec.created_at)}`;
    paintKbResult({
      answer: rec.answer, hits: rec.hits, degraded: rec.degraded,
      reason: rec.reason, meta: rec.meta || {},
    }, rec.question);
  });
}

function matchLabel(matchedBy) {
  const map = { fts: '全文', note: '笔记级', fuzzy: '模糊语义', like: '模糊', ai: 'AI 重排' };
  return String(matchedBy || '').split('+').map((k) => map[k] || k).join(' + ');
}

/* ---------------- 编辑快捷键速查 ---------------- */

function showGuide() {
  const rows = [
    ['进入 / 退出编辑', '右上角「✎ 编辑」；Esc 或「✓ 完成」退出'],
    ['加粗 / 斜体 / 下划线 / 删除线', 'Ctrl+B / Ctrl+I / Ctrl+U / Ctrl+Shift+X'],
    ['正文 / 一级 / 二级 / 三级标题', 'Ctrl+Alt+0 / 1 / 2 / 3'],
    ['无序列表 / 有序列表', 'Ctrl+Shift+8 / Ctrl+Shift+7'],
    ['插入链接', 'Ctrl+K（选中文字后）'],
    ['插入代码块', 'Ctrl+Alt+C（弹出语言列表，选中即插入）'],
    ['格式刷 🖌', 'Ctrl+\\（先选源文字取格式，再选目标文字应用；双击按钮可连续刷）'],
    ['清除样式', 'Ctrl+Shift+Backspace（清除选中文字的行内格式，工具条也有按钮）'],
    ['撤销 / 重做', 'Ctrl+Z / Ctrl+Shift+Z'],
    ['保存', 'Ctrl+S（也会自动保存）'],
    ['查找', 'Ctrl+F'],
  ];
  openPanelModal({
    title: '编辑快捷键',
    html: `<div class="nt-guide nt-guide-keys">
      <p>默认进入<strong>只读展示</strong>：不显示工具条，也不能输入、删除或粘贴。
         点右上角「✎ 编辑」后才会出现工具条并允许修改；退出后自动回到只读。
         正文里不会显示任何 Markdown 标记，排版在两种状态下完全一致。</p>
      <table><thead><tr><th>操作</th><th>方式</th></tr></thead><tbody>
        ${rows.map(([a, b]) => `<tr><td>${esc(a)}</td><td><code>${esc(b)}</code></td></tr>`).join('')}
      </tbody></table>
      <p>引用、代码块、自定义行列表格、分割线、图片、字体颜色与背景高亮都在工具条上；
         格式刷 🖌 先选源文字再点刷子图标，随后选中目标文字即自动应用，双击可连续应用；
         旁边的带删除线 A 是清除样式，只去行内格式、不动段落结构；
         图片也可以直接粘贴或拖进正文。Tab 在列表里缩进一层。</p>
    </div>`,
  });
}
