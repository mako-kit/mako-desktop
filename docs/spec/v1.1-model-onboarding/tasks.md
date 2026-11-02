# mako-desktop V1.1 · 模型接入配置闭环 — Tasks

> 依据 `requirements.md` + `design.md`。整份 spec 是一个事务；里程碑只作为本地 commit 粒度。
> 每个里程碑完成前真跑对应测试；最终收口跑全量回归。
> **M0 未放行前不写源码。**

## M0 规格与安全前置

- [ ] 0.1 总架构确认 D1：K5 未落地时，是否接受“旧 dylib 只展示原始 message + 固定降级提示”的验收口径。
- [ ] 0.2 总架构确认 D2：renderer 仅在 `ModelAccessPanel` 本地 `useState` 短暂持有本次输入 key，不进 reducer / storage / 聊天记录。
- [ ] 0.3 总架构确认 D3：测试连接由 main 直接发最小 OpenAI 兼容请求，不创建 engine、不经过 core。
- [ ] 0.4 总架构确认 D4：`engine_create` 从调用进程读 `MAKO_API_KEY`，main 用同步短路径注入并恢复；记为 C ABI dogfood 接缝。
- [ ] 0.5 确认不新增依赖；仅使用 Node 内置能力、现有 Electron/Koffi/React/测试栈。
- [ ] 0.6 确认 `needs-credential` / `runtime-fatal` / `config-fatal` 的“启动失败仍可操作”边界。

## M1 配置、凭证与连接（纯模块）

- [ ] 1.1 `src/config.js`：`loadConfig()` 只返回 `{config, configPath}`；只接受 `api_key: "${MAKO_API_KEY}"`，缺 key 不阻断；新增 `updateModelConfig(configPath, {baseUrl, model})`。
- [ ] 1.2 `src/json-file.js`：`writeJsonAtomic(file, value, {mode, fsync})`；auth 使用 `0600`、文件 fsync、父目录 fsync、失败清理临时文件。
- [ ] 1.3 `src/credentials.js`（新增）：`env > auth > missing`；`resolve` / `describe` / `save`；env 优先时不读不写 auth；掩码不含完整 key。
- [ ] 1.4 `src/redaction.js`（新增）：脱敏完整 key、`Authorization` 值、`Bearer ...` 片段；main 推送前统一调用。
- [ ] 1.5 `src/model-access.js`（新增）：面板视图、字段校验、保存编排（校验 → config → 重读 → auth），返回 `applied:false`；config fatal 拒绝保存。
- [ ] 1.6 `src/model-connection.js`（新增）：URL 规范化、最小请求、10 秒超时、HTTP/传输分类、512 字符截断与脱敏。
- [ ] 1.7 单测：`test/config.test.js`、`test/credentials.test.js`、`test/model-access.test.js`、`test/model-connection.test.js`、`test/redaction.test.js`。
- [ ] 1.8 本地 commit。

## M2 main / preload 运行时

- [ ] 2.1 main 启动改为“注册 IPC + 建窗口 → loadConfig → resolve key → 按需建 binding/manager”；实现四类 `runtimeState`。
- [ ] 2.2 构造 `withApiKeyEnv()`，所有 `engineCreate` / 重建 / poisoned 恢复统一走注入函数；`finally` 恢复原 env。
- [ ] 2.3 `Session` 注入 `engineCreate`，新增 `onRunAccepted({text, hadImages})`；`SessionManager` 转发 `sessionId`。
- [ ] 2.4 main 按 session 维护 `recentGoals`；只在 core 接受 submit/continue 后覆盖，拒绝不覆盖。
- [ ] 2.5 保存成功后重读 config、置 `runtimeStale`；不销毁 idle engine，运行中保存返回 `applied:false`。
- [ ] 2.6 实现 submit 前 `ensureRuntimeForSubmit()`：stale 且 idle 时重建；无 manager 时按磁盘 config/key 创建。
- [ ] 2.7 实现 retry 分支：`config-fatal` 重读；无 manager 重建；idle+stale 应用新配置；运行中返回 `requires-cancel`；有最近目标才重放，图片只重放文字。
- [ ] 2.8 新增五个 IPC：`mako:model-access-get/test/save/retry/reveal`；`reveal` 只接受 `config | auth`。
- [ ] 2.9 事件推送前脱敏；启动异常、core error、错误 `ActionResult` 全走同一脱敏入口。
- [ ] 2.10 preload 合约增加五个 invoke；同步 `test/architecture.test.js` 的 `PRELOAD_INVOKE_CHANNELS`。
- [ ] 2.11 单测覆盖 runtime 状态机、key 注入恢复、保存只置 stale、运行中不重建、retry 分支、IPC 边界。
- [ ] 2.12 本地 commit。

## M3 renderer 配置面板与错误卡

- [ ] 3.1 `ErrorActions.jsx`：固定“配置模型接入 / 重试”，按 reason 与 `retryable` 决定主次和禁用。
- [ ] 3.2 `ModelAccessPanel.jsx`：base_url / model / key 密码输入 / key 状态 / 测试 / 保存 / 取消 / 双路径展示 / Finder 定位。
- [ ] 3.3 `StartupIssue.jsx`：`phase==='fatal'` 时在 `.chat-column` 内显示可操作启动错误卡，保留已有对话，禁用 Composer。
- [ ] 3.4 `App.jsx` 接入 `runtimeState`、`runtimeStale`、`startupIssue`；移除不可操作的 `#fatal-panel` 截断。
- [ ] 3.5 `EventItem` 的 `error` / 错误 `result` 分支接入 K5：reason 中文标签、`retryable`、`http_status`、`error_reason`；旧 core 显示固定降级提示。
- [ ] 3.6 renderer state 测试：启动错误卡、面板只读/可编辑、key 不回显、保存/测试反馈、错误主次、运行中重试提示。
- [ ] 3.7 确认 key 不进入 reducer、localStorage、sessionStorage、聊天记录、URL。
- [ ] 3.8 本地 commit。

## M4 集成与实机证据

- [ ] 4.1 `test/onboarding-integration.test.js`：真实 dylib + 本地 fake OpenAI endpoint。
- [ ] 4.2 覆盖：缺 key 不建 engine → 保存 config+auth → 注入 key → 重建 → 提交一轮 → 收到文本/完成。
- [ ] 4.3 覆盖：auth `0600`、env 恢复、运行中保存不销毁 engine、`applied:false`、idle 后 retry 才重建。
- [ ] 4.4 覆盖：最近目标只在 main、提交被拒不覆盖、图片只重放文字、config 成功/auth 失败 `savedKey:false`。
- [ ] 4.5 覆盖：测试连接请求最小、无 workspace/TaskMemo/历史、超时与分类、响应脱敏；不经过 core。
- [ ] 4.6 覆盖：旧 dylib 无 K5 只走降级；带 K5 fixture 的 reason/retryable/http_status/error_reason 原样展示。
- [ ] 4.7 `test/electron-evidence-onboarding.js` + `npm run evidence:onboarding`：真实 Electron 生成缺 key 卡、配置面板、测试结果、重试后真实一轮的截图与日志。
- [ ] 4.8 证据固定使用 fake key 与本地 fake endpoint，注明不冒充真实 provider。
- [ ] 4.9 本地 commit。

## M5 全量收口

- [ ] 5.1 `npm run test:unit` 全绿。
- [ ] 5.2 `npm run test:integration` 全绿。
- [ ] 5.3 `npm run build` 通过。
- [ ] 5.4 `npm run evidence:v1` 不回归。
- [ ] 5.5 `npm run evidence:onboarding` 通过并落证。
- [ ] 5.6 逐条自 review requirements §8 安全约束与 §9 验收。
- [ ] 5.7 更新交换区：spec 路径、改动、命令输出、K5 现状、未决问题、commit 列表。
- [ ] 5.8 本地 commit 固化；严禁 push。
