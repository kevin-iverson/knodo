'use strict';
/**
 * 预加载脚本：通过 contextBridge 向渲染进程暴露安全的最小 API 面。
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

/**
 * 统一包装 invoke：
 * - 主进程返回 { __error } 时在这里抛出可读错误，渲染层用一个 try/catch 就能拿到 message；
 * - 主进程 handler 缺失 / 已崩溃时 Electron 抛的 "Error invoking remote method ..." 也转成简洁文案。
 * 背景：以前渲染层若忘记 catch，invoke 失败会被静默吞掉——按钮点了没任何反应。
 */
function call(channel, ...args) {
  return ipcRenderer.invoke(channel, ...args).then(
    (res) => {
      if (res && typeof res === 'object' && res.__error) {
        const err = new Error(res.__error);
        err.channel = channel;
        // 业务错误码（NO_VISION / NO_API_KEY / STALE …）：渲染层靠它决定给哪个出口，
        // 只透传 message 的话卡片就只能一律显示"失败"两个字
        if (res.__code) err.code = res.__code;
        throw err;
      }
      return res;
    },
    (e) => {
      const raw = e && e.message ? e.message : String(e);
      const err = new Error(raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, ''));
      err.channel = channel;
      throw err;
    }
  );
}

/**
 * 截图建任务专用信封。
 * 不能用 call()：contextBridge 跨世界复制 Error 时只保留 message / stack，
 * 自定义的 err.code（NO_API_KEY / NO_VISION / STALE …）会被丢掉 ——
 * 而卡片要靠这个码决定是"去配置"还是"重试"。所以这里把结果原样带回来，
 * 由 renderer/js/shot-task.js#shotApi 还原成异常。
 */
function envelope(channel, ...args) {
  return ipcRenderer.invoke(channel, ...args).then(
    (res) => (res && typeof res === 'object' && res.__error
      ? { ok: false, code: res.__code || '', message: res.__error }
      : { ok: true, data: res }),
    (e) => ({ ok: false, code: 'IPC', message: String((e && e.message) || e) })
  );
}

contextBridge.exposeInMainWorld('api', {
  // 分组
  groups: {
    list: () => call('groups:list'),
    create: (p) => call('groups:create', p),
    update: (id, p) => call('groups:update', id, p),
    remove: (id) => call('groups:delete', id),
    reorder: (ids) => call('groups:reorder', ids),
    // 移动分组：{ parentId, index } —— 换父级 / 调整同级顺序（index 省略 = 排到末尾）
    move: (id, p) => call('groups:move', id, p),
  },
  // 任务
  tasks: {
    list: (f) => call('tasks:list', f),
    get: (id) => call('tasks:get', id),
    create: (p) => call('tasks:create', p),
    update: (id, p) => call('tasks:update', id, p),
    moveParent: (id, parentId) => call('tasks:moveParent', id, parentId),
    remove: (id) => call('tasks:delete', id),
    toggle: (id) => call('tasks:toggle', id),
    reorder: (ids) => call('tasks:reorder', ids),
    archiveCompleted: (groupId) => call('tasks:archiveCompleted', groupId),
    archive: (id) => call('tasks:archive', id),
    unarchive: (id) => call('tasks:unarchive', id),
    subtasks: (parentId) => call('tasks:subtasks', parentId),
  },
  // 重复事项 / 习惯：规则模板 CRUD + 生成预览 + 打卡统计。
  // 一条重复事项 = 一条普通任务；规则只是这条任务的属性，完成记录按发生日单独存。
  recurrences: {
    list: () => call('recur:list'),
    get: (id) => call('recur:get', id),
    create: (p) => call('recur:create', p),
    update: (id, p) => call('recur:update', id, p),
    setEnabled: (id, on) => call('recur:setEnabled', id, on),
    remove: (id) => call('recur:remove', id),
    skips: (id) => call('recur:skips', id),
    clearSkips: (id) => call('recur:clearSkips', id),
    overrides: (id) => call('recur:overrides', id == null ? null : id),
    setOverride: (id, date, patch) => call('recur:setOverride', id, date, patch),
    clearOverride: (id, date) => call('recur:clearOverride', id, date),
    clearOverrides: (id) => call('recur:clearOverrides', id),
    instances: (f) => call('timeline:instances', f || {}),
    stats: (id) => call('recur:stats', id),
    sync: () => call('recur:sync'),
    meta: () => call('recur:meta'),
    preview: (p) => call('recur:preview', p),
    forTask: (taskId) => call('recur:forTask', taskId),
    completions: (id) => call('recur:completions', id),
    completionsAll: (f) => call('recur:completionsAll', f || {}),
    setCompletion: (id, date, done) => call('recur:setCompletion', id, date, done),
    skipDay: (id, date) => call('recur:skipDay', id, date),
  },
  // 标签
  tags: {
    list: () => call('tags:list'),
    create: (name, color) => call('tags:create', name, color),
    remove: (id) => call('tags:delete', id),
  },
  // 任务附件：文件本体存在主进程的数据目录里，渲染层只拿元数据
  attachments: {
    pick: (taskId) => call('attachments:pick', taskId),
    addPaths: (taskId, paths) => call('attachments:addPaths', taskId, paths),
    open: (taskId, attId) => call('attachments:open', taskId, attId),
    reveal: (taskId, attId) => call('attachments:reveal', taskId, attId),
    saveAs: (taskId, attId) => call('attachments:saveAs', taskId, attId),
    remove: (taskId, attId) => call('attachments:remove', taskId, attId),
  },
  // 统计
  stats: {
    overview: (p) => call('stats:overview', p),
    trend: (p) => call('stats:trend', p),
  },
  // AI 配置（对话 + 语音）
  ai: {
    getConfig: () => call('ai:getConfig'),
    saveConfig: (p) => call('ai:saveConfig', p),
    clearKey: () => call('ai:clearKey'),
    test: (p) => call('ai:test', p),
    clearAsrKey: () => call('ai:clearAsrKey'),
    testAsr: (p) => call('ai:testAsr', p),
    // 视觉模型（截图识别）：与对话模型、语音转写并列的第三组配置，可整组不配（回落到对话模型）
    testVision: (p) => call('ai:testVision', p),
    clearVisionKey: () => call('ai:clearVisionKey'),
    polish: (p) => call('ai:polish', p),
    savePolish: (p) => call('ai:savePolish', p),
  },
  // 报告（含历史记录持久化）
  report: {
    generate: (p) => call('report:generate', p),
    outputTemplates: () => call('report:output-templates'),
    // 生成进度：主进程按 requestId 推送流式片段 / 重试 / 降级 / 完成，返回取消订阅函数
    onProgress: (cb) => {
      if (typeof cb !== 'function') return () => {};
      const listener = (_e, payload) => cb(payload);
      ipcRenderer.on('report:progress', listener);
      return () => ipcRenderer.removeListener('report:progress', listener);
    },
    export: (p) => call('report:export', p),
    save: (p) => call('report:save', p),
    list: (limit) => call('report:list', limit),
    get: (id) => call('report:get', id),
    update: (id, patch) => call('report:update', { id, patch }),
    remove: (id) => call('report:remove', id),
  },
  // 笔记（Markdown 编辑 / 目录 / 标签）
  notes: {
    list: (f) => call('notes:list', f),
    get: (id) => call('notes:get', id),
    create: (p) => call('notes:create', p),
    update: (id, patch) => call('notes:update', id, patch),
    archive: (id, archived) => call('notes:archive', id, archived),
    pin: (id, pinned) => call('notes:pin', id, pinned),
    trash: (id) => call('notes:trash', id),
    restore: (id) => call('notes:restore', id),
    purge: (id) => call('notes:purge', id),
    trashList: () => call('notes:trashList'),
    emptyTrash: () => call('notes:emptyTrash'),
    search: (keyword, opts) => call('notes:search', keyword, opts),
    // 导入本地 Markdown 文件 / 文件夹（kind: 'files' | 'dir'）
    importMd: (kind, opts) => call('notes:importMd', kind, opts || {}),
  },
  // 笔记图片 / 附件（复用任务附件落盘规则，宿主目录 note-<id>）
  noteAttachments: {
    list: (noteId) => call('noteAttachments:list', noteId),
    pick: (noteId) => call('noteAttachments:pick', noteId),
    addPaths: (noteId, paths) => call('noteAttachments:addPaths', noteId, paths),
    pasteImage: (noteId, dataUrl, name) => call('noteAttachments:pasteImage', noteId, dataUrl, name),
    remove: (noteId, attId) => call('noteAttachments:remove', noteId, attId),
    open: (noteId, attId) => call('noteAttachments:open', noteId, attId),
    reveal: (noteId, attId) => call('noteAttachments:reveal', noteId, attId),
    saveAs: (noteId, attId) => call('noteAttachments:saveAs', noteId, attId),
  },
  noteFolders: {
    list: () => call('noteFolders:list'),
    create: (p) => call('noteFolders:create', p),
    update: (id, p) => call('noteFolders:update', id, p),
    remove: (id) => call('noteFolders:delete', id),
  },
  noteTags: {
    list: () => call('noteTags:list'),
    create: (name, color) => call('noteTags:create', name, color),
    update: (id, p) => call('noteTags:update', id, p),
    remove: (id) => call('noteTags:delete', id),
  },
  // 任务 ↔ 笔记（多对多）
  taskNotes: {
    list: (taskId) => call('taskNotes:list', taskId),
    set: (taskId, noteIds) => call('taskNotes:set', { taskId, noteIds }),
    link: (taskId, noteId) => call('taskNotes:link', { taskId, noteId }),
    unlink: (taskId, noteId) => call('taskNotes:unlink', { taskId, noteId }),
    byNote: (noteId) => call('taskNotes:byNote', noteId),
    counts: (taskIds) => call('taskNotes:counts', taskIds),
  },
  // 知识库（笔记沉淀 / AI 检索）
  kb: {
    list: () => call('kb:list'),
    stats: (id) => call('kb:stats', id),
    reindex: () => call('kb:reindex'),
    indexNote: (id) => call('kb:indexNote', id),
    ask: (p) => call('kb:ask', p),
    retrieve: (p) => call('kb:retrieve', p),
    qaList: (limit) => call('kb:qaList', limit),
    qaGet: (id) => call('kb:qaGet', id),
    qaRemove: (id) => call('kb:qaRemove', id),
  },
  // 会议录制
  rec: {
    listSources: () => call('rec:listSources'),
    startSession: () => call('rec:startSession'),
    saveChunk: (p) => call('rec:saveChunk', p),
    discard: (sessionId) => call('rec:discard', sessionId),
    finalize: (p) => call('rec:finalize', p),
    importMedia: () => call('rec:importMedia'),
    openFolder: (filePath) => call('rec:openFolder', filePath),
  },
  // 会议纪要
  meeting: {
    list: () => call('meeting:list'),
    get: (id) => call('meeting:get', id),
    update: (id, patch) => call('meeting:update', id, patch),
    remove: (id) => call('meeting:remove', id),
    transcribe: (id, language) => call('meeting:transcribe', { id, language }),
    summarize: (id) => call('meeting:summarize', id),
    importTodos: (p) => call('meeting:importTodos', p),
  },
  // 笔记导出：笔记视图工具栏「📤 导出」与单篇「⬇ 导出」共用，产出图片内嵌的自包含 .md / .md 压缩包
  sync: {
    exportNotes: (p) => call('sync:exportNotes', p),
  },
  // 数据导入 / 导出
  data: {
    export: () => call('data:export'),
    import: () => call('data:import'),
  },
  // AI 检索（含历史记录持久化）
  search: {
    ai: (keyword) => call('search:ai', keyword),
    history: (limit) => call('search:history', limit),
    get: (id) => call('search:get', id),
    remove: (id) => call('search:remove', id),
  },
  // 主题 / 强调色 / 界面偏好
  // 主题是一份对象 { mode, style, backdrop }：set 走局部合并（只传要改的字段）
  theme: {
    get: () => call('theme:get'),
    set: (patch) => call('theme:set', patch),
    pickImage: () => call('theme:pickImage'),
    clearImage: () => call('theme:clearImage'),
    reset: () => call('theme:reset'),
  },
  // 国际化：get 拿当前语言，set 落库并让所有窗口重载（切换后界面整体重画）
  i18n: {
    get: () => call('i18n:get'),
    list: () => call('i18n:list'),
    set: (locale) => call('i18n:set', locale),
  },
  accent: {
    get: () => call('accent:get'),
    set: (hex) => call('accent:set', hex),
  },
  ui: {
    getDetailWidth: () => call('ui:getDetailWidth'),
    setDetailWidth: (w) => call('ui:setDetailWidth', w),
    getSidebarWidth: () => call('ui:getSidebarWidth'),
    setSidebarWidth: (w) => call('ui:setSidebarWidth', w),
    getTagFilter: () => call('ui:getTagFilter'),
    setTagFilter: (id) => call('ui:setTagFilter', id),
    getTodayDone: () => call('ui:getTodayDone'),
    setTodayDone: (p) => call('ui:setTodayDone', p),
    // 上班鼓励器的月薪 + 上下班时间（设置 → 趣味功能；存 settings，下次打开直接回填）
    getSalary: () => call('ui:getSalary'),
    setSalary: (p) => call('ui:setSalary', p),
    // 界面偏好键值（日历 / 上班鼓励器等）：存 settings，下次打开直接回填
    getToolPref: (key) => call('ui:getToolPref', key),
    setToolPref: (key, p) => call('ui:setToolPref', key, p),
    getCollapsedGroups: () => call('ui:getCollapsedGroups'),
    setCollapsedGroups: (keys) => call('ui:setCollapsedGroups', keys),
  },
  /**
   * 窗口控制（标题栏右上角的三颗自绘按钮）。
   * 主窗口是无边框窗口，系统不再画最小化 / 最大化 / 关闭，只能从这里叫；
   * maximized 状态由主进程通过 win:state 事件推送，避免两边各算一份对不上。
   * 关闭 = 隐藏到托盘（main.js 的既有行为），不是退出进程。
   */
  win: {
    minimize: () => call('win:minimize'),
    toggleMaximize: () => call('win:toggleMaximize'),
    close: () => call('win:close'),
    state: () => call('win:state'),
  },
  app: {
    quit: () => call('app:quit'),
    openExternal: (url) => call('app:openExternal', url),
    getVersion: () => call('app:getVersion'),
    // 检查更新：结果由主进程用原生对话框展示，这里只负责把动作叫起来
    checkUpdate: () => call('app:checkUpdate'),
    // 标题栏「有新版本」角标：拉一次当前更新状态（初始化时用，防事件早于页面加载）
    getUpdateState: () => call('app:getUpdateState'),
    // 「用了 N 天了」的一次性提示：天数与「是否已问过」都由主进程判定，
    // 渲染层只在「今天全部做完」时叫它一次
    sponsorPrompt: () => call('app:sponsorPrompt'),
    // 开机自启动：读的是系统里实际登记的启动项，写会走主进程同一套 setLoginItemSettings
    getAutoStart: () => call('app:getAutoStart'),
    setAutoStart: (enabled) => call('app:setAutoStart', enabled),
    // 换数据目录 / 备份恢复：都是带确认与进度的主进程对话框，这里只负责把它叫起来
    openStorageDialog: () => call('app:openStorageDialog'),
    openBackupDialog: () => call('app:openBackupDialog'),
    // 渲染层生成的图片（Mermaid 图导出）另存为：只接受 data:image/png
    saveImage: (p) => call('app:saveImage', p),
  },
  /**
   * 设置中心用的只读环境信息（数据目录在哪、备份有几份）。
   * openPath 只接受 'data' | 'backup'，主进程侧同样按枚举校验。
   */
  env: {
    getStorageInfo: () => call('app:getStorageInfo'),
    getBackupInfo: () => call('app:getBackupInfo'),
    /** 立即做一次全量备份（db.json + 附件 + 录音），自动策略是每 15 天一次 */
    runFullBackup: () => call('app:runFullBackup'),
    openPath: (kind) => call('app:openPath', kind),
  },
  /**
   * 桌面浮窗（单清单钉到桌面）。
   * 主窗口用它查询 / 切换「已钉」状态，浮窗自身用它读写自己那份投影。
   * 浮窗不拥有数据：所有内容都从主进程按 projection 实时读库。
   */
  desktop: {
    list: () => call('desktop:list'),
    pin: (kind, refId, opts) => call('desktop:pin', kind, refId, opts),
    unpin: (id) => call('desktop:unpin', id),
    togglePin: (kind, refId, opts) => call('desktop:togglePin', kind, refId, opts),
    get: (id) => call('desktop:get', id),
    toggleTask: (taskId) => call('desktop:toggleTask', taskId),
    deleteTask: (id, taskId) => call('desktop:deleteTask', id, taskId),
    addTask: (id, title) => call('desktop:addTask', id, title),
    openInMain: (taskId) => call('desktop:openInMain', taskId),
    update: (id, patch) => call('desktop:update', id, patch),
    fit: (id, h) => call('desktop:fit', id, h),
    size: (id, w) => call('desktop:size', id, w),
    hover: (id, on) => call('desktop:hover', id, on),
    menu: (id) => call('desktop:menu', id),
    show: (id) => call('desktop:show', id),
    hide: (id) => call('desktop:hide', id),
    resetPosition: (id) => call('desktop:resetPosition', id),
    redock: (id, side) => call('desktop:redock', id, side),
    // 贴桌面诊断（是否真的挂进桌面层 / 是否压在图标之上 / 原生能力是否可用），只读不改状态
    diagnostics: () => call('desktop:diagnostics'),
  },
  /**
   * 拖拽进来的 File 对象在 Electron 32+ 已没有 .path，必须用 webUtils 换绝对路径。
   * 拿到路径后再交给 attachments.addPaths 复制进数据目录。
   */
  pathForFile: (file) => {
    try {
      return (webUtils && webUtils.getPathForFile && webUtils.getPathForFile(file)) || '';
    } catch (e) {
      return '';
    }
  },
  /**
   * 全局快捷键（主进程 globalShortcut）。
   * 动作表只存在于主进程（main/shortcuts.js）：渲染层拿 list() 展示、拿 apply() 改键，
   * 不在两处各写一份默认值 —— 否则改默认键时必然漏掉一边。
   * apply 的返回里带 takenFrom（该组合原来属于哪个动作）与 message（可读的失败原因）。
   */
  keys: {
    list: () => call('keys:list'),
    apply: (actionId, accel) => call('keys:apply', actionId, accel),
    clear: (actionId) => call('keys:clear', actionId),
    reset: () => call('keys:reset'),
    clearAll: () => call('keys:clearAll'),
    health: () => call('keys:health'),
  },
  /**
   * 截图建任务（Ctrl+Alt+V 剪贴板 / Ctrl+Alt+S 框选）。
   * 图片字节只在主进程里流转：这里拿到的 preview 是 420px 缩略图，
   * 要看原图得单独调 image()。
   */
  shot: {
    status: () => envelope('shot:status'),
    clipboard: () => envelope('shot:clipboard'),
    screen: () => envelope('shot:screen'),
    recognize: () => envelope('shot:recognize'),
    commit: (p) => envelope('shot:commit', p),
    discard: () => envelope('shot:discard'),
    image: () => envelope('shot:image'),
  },
  /**
   * 快速语音录入任务（快捷键按一下开 / 再按一下停）。
   * 与 shot 同用信封：错误码（NO_ASR_KEY / NO_API_KEY / …）要能带到卡片的「去配置 / 重试」分流。
   */
  voiceTask: {
    status: () => envelope('voice:status'),
    submit: (p) => envelope('voice:submit', p || {}),
    commit: (p) => envelope('voice:commit', p || {}),
  },
  /**
   * 快速捕捉条（Ctrl+Alt+C）。
   * 捕捉条是独立窗口：它自己调 save / cycle / undo，主窗口只负责把"当前选中的清单"
   * 同步过去（setContext），让「从主窗口按 C」落到对的地方。
   */
  capture: {
    state: () => call('capture:state'),
    save: (title) => call('capture:save', title),
    undo: () => call('capture:undo'),
    cycle: () => call('capture:cycle'),
    setTarget: (id) => call('capture:setTarget', id),
    picker: (opts) => call('capture:picker', opts || {}),
    hide: () => call('capture:hide'),
    toggle: (opts) => call('capture:toggle', opts || {}),
    setContext: (groupId) => call('capture:setContext', groupId),
    openMain: () => call('capture:openMain'),
  },
  /**
   * 功能插件开关注册中心（常驻，与插件本身无关）。
   * 关闭态下只有这个命名空间和各插件自己的 pref 通道可用 —— 插件业务通道
   * （如 worklog:*）主进程没注册 handler，调用会立刻失败（「关=零成本」的验收点）。
   *
   * 兼容：无参 pref() / setPref(patch) 仍只操作工时（验收脚本与老代码都这么用）；
   * 新代码显式传插件名：pref('buddy') / setPref('buddy', { enabled: true })。
   */
  features: {
    pref: (name) => name ? call('features:get', name) : call('worklog:pref/get'),
    setPref: (nameOrPatch, patch) => (typeof nameOrPatch === 'string'
      ? call('features:set', nameOrPatch, patch || {})
      : call('worklog:pref/set', nameOrPatch || {})),
  },
  /**
   * 四象日记（插件，默认关闭）。纯透传：主进程持有 SQLite，渲染层只发指令 + 收快照。
   * 日记不进 FTS / AI，所有请求都走 journal:* 通道；关闭态主进程没有 handler。
   */
  journal: {
    day: (day) => call('journal:day/get', { day }),
    stats: () => call('journal:stats'),
    setCell: (p) => call('journal:cell/set', p || {}),
    noteAdd: (p) => call('journal:note/add', p || {}),
    noteUpdate: (p) => call('journal:note/update', p || {}),
    noteRemove: (id) => call('journal:note/remove', id),
    noteFold: (p) => call('journal:note/fold', p || {}),
  },
  /**
   * 工时（插件，默认关闭）。全部为纯透传：渲染层不持有任何计时状态，
   * 权威状态在主进程（wall clock 对账），这里只发指令 + 收快照。
   */
  worklog: {
    state: () => call('worklog:state'),
    start: (p) => call('worklog:start', p || {}),
    pause: () => call('worklog:pause'),
    resume: () => call('worklog:resume'),
    stop: () => call('worklog:stop'),
    task: (taskId) => call('worklog:task', taskId),
    range: (p) => call('worklog:range', p || {}),
    rangeEntries: (p) => call('worklog:rangeEntries', p || {}),
    manualAdd: (p) => call('worklog:manualAdd', p || {}),
    entryDelete: (id) => call('worklog:entryDelete', id),
    exportCsv: (p) => call('worklog:export', p || {}),
    notices: () => call('worklog:notices'),
    // 浮窗请求主窗口弹出全屏禅层（浮窗自身放不下全屏覆盖层）
    openZen: () => call('worklog:openZen'),
    // 工时记薪（时间价值）
    rates: () => call('worklog:rates'),
    rateSet: (p) => call('worklog:rateSet', p || {}),
    rateDelete: (id) => call('worklog:rateDelete', id),
    pay: (p) => call('worklog:pay', p || {}),
    entryBillable: (p) => call('worklog:entryBillable', p || {}),
  },
  // 主进程事件
  on: (channel, cb) => {
    const allowed = [
      'ui:quick-add', 'ui:focus-task', 'ui:ai-settings', 'ui:new-note',
      'ui:import-md',
      // 全局快捷键 Ctrl+Shift+H：唤起主窗口并打开「笔记」弹窗
      'ui:notes-dock',
      // 主题（主进程已改好 nativeTheme，推一份当前值让界面跟进）
      'ui:theme-changed',
      // 语言切换：收到即 reload，界面按新语言整体重画
      'locale:changed',
      // 自绘三键：最大化 / 还原态由主进程推（拖边吸附、Win+方向键、双击标题栏都会变）
      'win:state',
      // 全局快捷键：设置面板入口 / 快捷键变更（多条浮窗时同步刷新）/ 没有钉住清单时的提示
      'ui:settings', 'keys:changed', 'ui:no-desktop-pins',
      // 捕捉条显示（主进程在 show 之后推一份目标清单 / 草稿状态）
      'capture:show',
      // 桌面浮窗：浮窗重拉自己的投影 / 主窗口重绘 / 菜单里的已钉列表变化 / 清单被删除
      'desktop:invalidate', 'desktop:missing', 'desktop:collapsed', 'desktop:projection-changed',
      // 吸边窗被拖离那条边 → 变回普通浮窗，渲染层要重新量高度
      'desktop:undocked',
      // 普通浮窗被吸到某条边（拖到边缘自动吸附 / ⋯ 菜单）→ 变回吸边形态并收起，参数是 'top' | 'left' | 'right'
      'desktop:redocked',
      // 吸边窗的指针进出（主进程按系统指针位置判定，参数 true/false）：
      // 标题栏是 drag 区，DOM 收不到 mouseenter/mouseleave，悬停展开只能靠这条
      'desktop:pointer',
      'ui:data-changed',
      // 重复事项：File 菜单打开管理面板 / 后台跨天生成后让列表跟上
      'ui:recurrence-manager', 'ui:recurrence-generated',
      // 日历：全局键 Ctrl+Alt+M / File 菜单「归档已完成任务」
      'ui:calendar', 'ui:timeline', 'ui:archive-done',
      // 启动时的静默检查更新：发现新版只推一条轻提示，详情由 File → 检查更新 打开
      'ui:update-available',
      // 更新状态快照（角标显隐）：静默 / 手动检查完成后主进程都会推一次
      'ui:update-state',
      // 功能插件：开关变化（渲染层据此动态 mount / unmount 工时 / 搭子模块）
      'feature:changed',
      // 工时：主进程计时状态变化（开始 / 暂停 / 继续 / 结束 / 崩溃对账后的提示）
      'worklog:changed',
      // 四象日记：多窗口写同步（P0 桌面浮窗不消费）
      'journal:changed',
      // 工时：浮窗点 ☯ 后由主进程转发，主窗口据此弹出全屏禅层
      'ui:zen-open',
      // 趣味功能 → 上班鼓励器：主浮窗 / 卡片页（仅搭子插件开启时才由主进程推送）
      'ui:encourager', 'ui:encourager-card',
      // 截图建任务：取图成功 → 开确认卡；取图失败 / 框选超时 → 只要一句提示
      'ui:screenshot', 'ui:shot-error', 'ui:shot-timeout',
      // 快速语音录入：全局快捷键 → 渲染层切换录音（开 / 停）
      'ui:voice-toggle',
    ];
    if (allowed.includes(channel)) {
      const listener = (_e, ...args) => cb(...args);
      ipcRenderer.on(channel, listener);
      // 返回退订函数：动态插件 unmount 时必须摘掉自己的监听，
      // 否则关掉再开会叠两层监听（老调用方忽略返回值，行为不变）。
      return () => ipcRenderer.removeListener(channel, listener);
    }
    return () => {};
  },
});
