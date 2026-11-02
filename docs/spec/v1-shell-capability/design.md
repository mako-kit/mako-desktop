# mako-desktop V1 · 壳能力接面 — Design

> 依据 `requirements.md`。守则：壳零业务逻辑；core 是唯一真相；单 engine / 单活动 run / 同 OS 线程（全部 FFI 调用都在 main 进程 JS 线程）；只用既有 `ipcMain.handle` + `mako:message` 推送这一套 IPC；binding 接口不变。

## 1. 模块划分（main 侧，CommonJS，与现有一致）

| 模块 | 职责 | 状态 |
|---|---|---|
| `src/binding.js` | FFI 搬运 | 只修 `encodeImages` 帧字段顺序（接口不变） |
| `src/session.js` | 单 taskdir 的 engine/run 生命周期 + poll 驱动 | 扩展：图片提交、steer、enqueue、队列、next_run 续跑 |
| `src/session-registry.js` | 会话目录登记（id、name、taskdir、createdAt、approvalMode），存 `userData/sessions.json` | 新增 |
| `src/session-manager.js` | 持有 registry + 唯一活动 `Session`；切换/新建/重配；把会话列表推给 renderer | 新增 |
| `src/config.js` | 读共享配置；`toCoreConfig` 过滤/剥除 `enabled`；能力写回 | 扩展 |
| `src/capabilities.js` | 从配置导出“能力视图”（MCP/skill 列表，env 只给变量名）与开关写回 | 新增 |
| `src/runtime-paths.js` | dylib / worker 路径解析（env → resources → dev） | 新增 |
| `src/main/index.js` | IPC 注册、窗口、启动自检、把 manager 事件转发给 renderer | 改：瘦身为编排 |
| `src/preload/index.js` | `window.mako` 合约 | 扩展（architecture 测试同步更新合约） |

依赖方向：main → manager → session → binding；config/capabilities/runtime-paths 为叶子模块，不依赖 binding。

## 2. 会话（R1）

### 2.1 registry（`session-registry.js`）
```
sessions.json = { version: 1, activeId, sessions: [{ id, name, taskdir, createdAt, approvalMode? }] }
```
- 首次加载：若无文件，种入 `{ id: 'default', name: '默认会话', taskdir: <config.taskdir> }`（R1.6）。
- `create(name?)`：id = `s-<时间戳36进制>-<随机4位>`；taskdir = `userData/sessions/<id>/task`；名称缺省“会话 N”。
- 写入：先写 `sessions.json.tmp` 再 rename（原子）。
- registry 只存**壳自己定义的东西**（名称、目录、审批模式偏好），不存任何 core 状态——满足第十五条。

### 2.2 manager（`session-manager.js`）
- `boot()`：读 registry → 打开 activeId 对应 Session。
- `list()`：registry 条目 + `active` 标记 + 仅当前会话的 `{phase, status}`。
- `activate(id)`：当前 Session `turnPromise` 非空 → 拒绝（notice）；否则 `session.dispose()` → 新 `Session(config(taskdir, approvalMode))` → `open()` → 推 `{type:'session-switched', id}` 与列表。
- `create(name)` → registry.create → activate。
- `reconfigure()`（审批模式或能力开关变化）：空闲 → dispose + 重新 open 同一 taskdir；运行中 → 置 `pendingReconfigure`，在 Session `onIdle` 回调里执行。
- engine config 组装：`toCoreConfig(loaded, { taskdir, approvalMode, workerPath })`——单一函数，main/测试共用。

## 3. Session 扩展（R2、R3）

### 3.1 提交
`startTurn(text, images = [])`：
- status IDLE → `images.length ? submitInput : submit`；终态 → `images.length ? continueTaskInput : continueTask`（无图时保持 v3 入口，行为与 MVP 一致）。
- images 形如 `{ kind: 'path', path, mime }`，直接交给 `binding.encodeImages`。

### 3.2 steer / enqueue / 队列
```
steer(text)        → { outcome: 'injected' } | { outcome: 'queued', id } | { outcome: 'rejected', message }
enqueue(text)      → { id }；若当前无 turn 在跑 → 立即 trackTurn(drainQueue)
cancelQueued(id)   → { removed: boolean }
queueSnapshot()    → [{ id: string, goal }]   // id 转字符串，避免 u64 精度问题
```
- `steer`：无活动 run → `rejected`（壳侧前置，提示“当前没有运行中的回合，可用排队”）；`binding.steer` 抛错 → `rejected` + 错误原文；返回值 `=== STEER_INJECTED` → `injected`；否则 `queued`。
- 每次 enqueue / cancel / steer 降级 / run 终态后，Session 调 `onQueue(snapshot)` 推给 renderer（快照永远来自 core）。

### 3.3 next_run 续跑
- `runTurn` / `resumeRun` / `drainQueue` 在 `executeRun` 正常结束后调用 `drainQueue()`：
  ```
  loop:
    run = binding.nextRun(engine)     // POLL_EMPTY → null
    if !run: break
    now = queueSnapshot()
    started = 最早的、出现在 knownGoals 中但已不在 now 里的 id
    onRunStarted({ source: 'queue', goal: knownGoals.get(started) ?? '' })
    await executeRun(run)
  ```
- 取 run 用 `awaitNextRun`：`POLL_EMPTY` 时若快照仍有待执行项或 status=RUNNING，则按 poll 间隔重取，上限 2s（core 时间窗，见 requirements K8）。
- 时序注意：core 在上一 run 终态时就已排空队列并自动起下一 run（头文件 `mako_next_run` 语义），因此**不能**用“取 run 前的快照 head”推断起跑项——那一刻该项可能已离开快照。改用差集：`knownGoals: Map<id, goal>` 由本 Session 的 enqueue / steer 降级返回值与每次快照合并而来（仅用于显示用户自己输入过的文字，不参与任何判定）。
- 仍在同一个 `trackTurn` 内，`turnPromise` 覆盖整段，切换会话/重配会等到队列排空或被取消。
- 异常 CLOSED（poisoned）沿用 MVP 恢复路径；恢复后不自动续跑队列（队列在 core 内存，engine 重建即失，头文件语义），提示“队列已随引擎重建清空”。

## 4. 图片（R2）
- IPC `mako:pick-images` → `dialog.showOpenDialog({ properties: ['openFile','multiSelections'], filters: images })`。
- 每个文件：`nativeImage.createFromPath(p).resize({ width: 160 })` 生成 data URL 缩略图（失败则无缩略图，仍可发送）；返回 `{ token, name, size, mime, thumbnail }`。
- main 维护 `pickedImages: Map<token, path>`；`mako:submit(text, tokens)` 只按 token 取路径，未知 token → 拒绝。renderer 永远拿不到路径，也不能传路径。
- `image_support` 从共享配置读取并原样传 core；renderer 通过 `mako:capabilities` 得知开关状态。

## 5. 审批（R4）
- 确认卡数据全部来自 `need_confirm` 事件（tool、args、call_id）+ 当前会话 `approvalMode`（来自 manager 列表）。
- 决定后卡片 `decision: 'approve' | 'reject'` 由 renderer 本地标记（纯显示状态）。
- approval_mode 存 registry 条目；`toCoreConfig` 优先取会话值，否则共享配置 `approval_mode`，否则不传（core 默认 on-request）。

## 6. 结果卡与诊断（R5、R7）
- reducer：`action_result` 按 `call_id` 查找已有 action/confirm 项取工具名；失败卡样式 `event-error`。
- `runtime-paths.js`：
  ```
  resolveCoreLibrary({ env, resourcesPath, devRoots, platform, exists }) → { path, tried[] }
  resolveWorker(同上)                                                   → { path, tried[] }
  ```
  `exists` 可注入（测试）；`devRoots` 为 `[cwd/../mako-core/target/release, __dirname/../../mako-core/target/release]`。
- main 启动：库解析失败 → fatal（列出 tried）；worker 缺失 → 推 `{type:'diagnostic', code:'worker-missing', message, tried}`，renderer 顶部横幅常驻；`worker_path` 仍传解析结果（缺失时不传，由 core 走自身默认查找）。
- 失败卡附加提示：仅当 diagnostics 含 `worker-missing` 时显示（不解析 summary）。

## 7. 能力管理（R6）
- `capabilities.js`：
  ```
  describe(fileConfig, { exists }) → { mcpServers: [{ name, command, args, envNames, effect, timeoutMs, enabled }],
                                       skill: { dir, exists, enabled } | null, imageSupport }
  setEnabled(configPath, { kind: 'mcp', name } | { kind: 'skill' }, enabled)   // 读-改-写，保留未知字段
  ```
- `toCoreConfig`：`mcp_servers.filter(s => s.enabled !== false).map(({ enabled, ...rest }) => rest)`；`skill_enabled === false` → 不传 `skill_dir`。
- 写回后 manager `reconfigure()`；renderer 显示“已生效 / 待本回合结束后生效”。

## 8. IPC 合约（preload `window.mako`）
保持单通道推送 `mako:message`，只增 invoke 方法：

| 方法 | 通道 | 说明 |
|---|---|---|
| submit(text, imageTokens) | mako:submit | 扩展参数 |
| decide / cancel / resume / getState / setWindowTheme / onMessage | 既有 | 不变 |
| steer(text) | mako:steer | 返回 outcome |
| enqueue(text) | mako:enqueue | 返回 id |
| cancelQueued(id) | mako:cancel-queued | 返回 removed |
| pickImages() | mako:pick-images | 返回缩略图 + token |
| listSessions / createSession(name) / activateSession(id) / setApprovalMode(id, mode) | mako:sessions-* | 会话 |
| getCapabilities / setCapabilityEnabled(target, enabled) | mako:capabilities-* | 能力 |

推送消息新增 `type`：`sessions`、`session-switched`、`queue`、`run-started`、`steer`、`diagnostic`、`capabilities`。

## 9. renderer
- `App.jsx` 只做组合；新增 hooks：`useSessions`、`useQueue`、`useAttachments`、`useCapabilities`、`useDiagnostics`、`usePopover`；组件：`SessionPanel`、`QueuePanel`、`AttachmentTray`、`CapabilitiesPanel`、`DiagnosticBanner`、`ApprovalModeSelect`。
- reducer（`conversation.mjs`）新增：`session-switched`（清空 items，插入“历史暂不可显示”提示）、`run-started`（来自队列的用户气泡）、`steer`（三种去向）、`user` 支持 `images`、`decide` 记录决定类型、result 关联工具名。
- Composer：运行中显示“插入”“排队”“停止”三个动作；Enter = 插入（运行中）/ 发送（空闲），⌘Enter = 排队。

## 10. 测试
- 单测（node:test + fake binding）：registry、manager 切换拒绝/重配延迟、session steer 三分支、enqueue→nextRun 续跑、cancelQueued、图片入口选择、runtime-paths、capabilities 过滤/写回、renderer reducer 新分支、architecture（合约与边界）。
- 集成（真实 dylib + worker + fake model，沿用 `test/integration.test.js` 形态）：图片请求体、steer 注入进入下一次请求、排队自动续跑与取消、full-access 不确认、`enabled:false` 剥除后 engine 可建、两会话切换后续跑。
- 实机证据：扩展 `test/electron-evidence.js`，走 requirements §5.3 链路，日志落 `docs/交换区-不提交/`。
