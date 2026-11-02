# mako-desktop V1 · 壳能力接面 — Tasks

> 依据 `requirements.md` + `design.md`。整份一个事务；里程碑只是 commit 粒度。每个里程碑 commit 前必须真跑：`npm run test:unit`、`npm run test:integration`、`npm run build`，结果写入交换区交付报告。

## M0 运行时定位（R7）
- [x] 0.1 `src/runtime-paths.js`：`resolveCoreLibrary` / `resolveWorker`（env → resources → dev，返回 path + tried）。
- [x] 0.2 main 启动用它解析并传 `createBinding({ libraryPath })` 与 `worker_path`；dylib 缺失 → fatal 列出 tried；worker 缺失 → `diagnostic` 推送。
- [x] 0.3 单测：三来源优先级、全部缺失、Windows 文件名。

## M1 会话（R1）
- [x] 1.1 `src/session-registry.js` + 单测（种默认会话、create、原子写、重载）。
- [x] 1.2 `src/config.js` `toCoreConfig(loaded, { taskdir, approvalMode, workerPath })`（单一组装函数）+ 单测。
- [x] 1.3 `src/session-manager.js`：boot / list / activate（活动回合拒绝）/ create / reconfigure（空闲即时、运行中延后）+ 单测（fake binding）。
- [x] 1.4 main IPC `mako:sessions-*`；preload 合约扩展；architecture 测试同步。
- [x] 1.5 renderer：`SessionPanel`（名称、当前会话状态标签、新建）；切换清空对话并显示“历史暂不可显示”。
- [x] 1.6 集成：两会话各一轮，切回第一个继续一轮。

## M2 图片输入（R2）
- [x] 2.1 Session `startTurn(text, images)` 入口选择 + 单测（四种组合）。
- [x] 2.2 main `mako:pick-images`（token 化路径、缩略图）；`mako:submit` 只认 token。
- [x] 2.3 renderer：附件按钮、`AttachmentTray`、用户气泡缩略图；`image_support=false` 禁用。
- [x] 2.4 集成：带图请求体含图片块；未知 token 被拒绝（main 单测）。

## M3 打断与队列（R3）
- [x] 3.1 Session `steer` / `enqueue` / `cancelQueued` / `queueSnapshot` / `drainQueue`（差集识别起跑项）+ 单测。
- [x] 3.2 main IPC `mako:steer` / `mako:enqueue` / `mako:cancel-queued`；推送 `queue` / `run-started` / `steer`。
- [x] 3.3 renderer：Composer 运行中三动作；`QueuePanel`；steer 三种去向的展示。
- [x] 3.4 集成：steer 注入进入下一次请求；排队两条取消一条、余下自动续跑；终态后 steer 降级返回 id。

## M4 审批（R4）
- [x] 4.1 registry `approvalMode` + manager `setApprovalMode`（空闲重建 / 运行中延后）。
- [x] 4.2 renderer：确认卡显示审批模式、决定结果；`ApprovalModeSelect`（完全访问二次确认）。
- [x] 4.3 集成：full-access 无 need_confirm；on-request 有。

## M5 工具结果卡（R5）
- [x] 5.1 reducer：结果卡关联工具名；diagnostic 状态；失败卡提示行。
- [x] 5.2 `DiagnosticBanner`；单测（reducer）。

## M6 Skills / MCP（R6）
- [x] 6.1 `src/capabilities.js` describe / setEnabled + 单测（保留未知字段、env 只给名）。
- [x] 6.2 `toCoreConfig` 过滤与剥除 + 单测；集成：`enabled:false` 条目下 engine 可建。
- [x] 6.3 main IPC `mako:capabilities-*`；renderer `CapabilitiesPanel`（标注“显示的是配置，不是实际装配结果”）。

## M7 收口
- [x] 7.1 新增 `test/electron-evidence-v1.js`（`npm run evidence:v1`，MVP 证据脚本保留不动）走完整链路（新建会话 → 带图 → steer → 排队/取消 → 审批 → 结果 → done），日志与截图落交换区。
- [x] 7.2 交付报告 `docs/交换区-不提交/交付-v1-shell-capability-<日期>.md`。
- [ ] 7.3 打包（electron-builder extraResources）——**待架构安装依赖后**另行执行（A4）。
