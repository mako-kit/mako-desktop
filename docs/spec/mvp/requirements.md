# mako-desktop × mako-core v8 — 需求（requirements）

> 状态：**v8 首接已实现并通过本轮验收（2026-11-01）。**
> 定位：mako-desktop 作为 mako-core C ABI 的第一个真实宿主（dogfood），接通「桌面壳 → C ABI → core → 模型/工具/审批 → 事件流 → 桌面 UI」的完整链路。
> 上位依据：
> - `xt-line/docs/工程准则.md`
> - `mako-kit/docs/arch/mako-core架构决策-v1.md`（Host Protocol 与 C ABI 约束）
> - `mako-kit/mako-core/include/mako_core.h`（唯一对接面，当前为 v8）
> - `BBQ/docs/interview/BT/叙述风格指南.md`

## 0. 一句话

把 mako-desktop 从「已有 UI 原型 + 旧 C ABI 绑定」升级为 **mako-core v8 的真实宿主**：绑定完整 ABI，按 core 的生命周期契约驱动一轮真实 ReAct，渲染完整事件流，跑通审批/取消/恢复，并把首次 dogfood 暴露的接口问题交回 core owner。

## 1. 目标

1. **完整绑定 v8 ABI**：`mako_core.h` 的 20 个 `mako_*` 函数、枚举、哨兵常量全部可见、可调用。
2. **真实最小闭环**：Electron 主进程创建 engine → 用户提交任务 → core 跑一轮 ReAct → 模型返回文本/工具调用 → 需要确认时壳展示并把用户决定回传 → core 执行工具并返回结果 → 壳渲染文本增量与最终结果。
3. **壳保持薄**：desktop 只做 UI、IPC、C ABI 搬运和句柄生命周期纪律。推进、状态、ReAct、上下文、确认判定、工具执行全部留在 core。
4. **首次 dogfood 反馈**：如实记录 C ABI / Host Protocol 在真实宿主接入中的缺口、歧义和易错点，不自行修改 core 或跨 crate 契约。
5. **可验收、可复现**：单元测试、真实 dylib 集成测试、构建、Electron 实机截图/日志全部留证。

## 2. 边界与 owner

### 2.1 desktop 壳负责

- Electron main / preload / React renderer 的组织与 IPC。
- `libmako_core` 的 Node FFI 绑定、JSON/二进制编解码、错误码翻译。
- 单一 engine/run 的句柄生命周期、同 OS 线程调用纪律、销毁顺序。
- poll 循环、事件转发、对话流 UI、确认/取消交互。
- 非敏感配置的读取与展示；环境变量读取。
- 测试、启动脚本、实机验收证据。

### 2.2 mako-core 负责

- 任务推进、ReAct、多轮上下文、工具调度与执行、确认策略、预算、取消收敛。
- TaskMemo/journal 的读写与导出/导入语义。
- 事件内容、终态、状态机、错误原因。
- C ABI 头文件与实现。

### 2.3 跨 crate 契约变更

若接入中发现 C ABI / Host Protocol 不顺，desktop **只记录并上报总架构**，不自行修改 `mako-core`、头文件或事件 schema。由总架构协调 core owner。

## 3. 当前 ABI 事实（接入基线）

- 头文件：`mako-core/include/mako_core.h`，当前为 **v8**。
- 20 个公开函数：
  `mako_engine_create`、`mako_load`、`mako_engine_destroy`、`mako_run_destroy`、
  `mako_submit`、`mako_continue_task`、`mako_submit_input`、`mako_continue_task_input`、
  `mako_resume`、`mako_task_status`、`mako_poll_event`、`mako_decide`、`mako_cancel`、
  `mako_steer`、`mako_enqueue`、`mako_cancel_queued`、`mako_queue_snapshot`、
  `mako_next_run`、`mako_export`、`mako_last_error`。
- core 不回调宿主；宿主主动 `mako_poll_event`。
- 同一 engine/run 的全部调用及对应的 `mako_last_error` 必须同 OS 线程。
- 同一 taskdir 同时只能有一个 live engine。
- 销毁序：`mako_run_destroy` → `mako_engine_destroy`。
- 字符串入参均为 `(ptr, len)`，长度是 UTF-8 字节数，不依赖 NUL 终止。

## 4. D1：密钥持久化（已裁决并落地）

裁决：采用 env-only 方案。

落地结果：

- 工作区不存在 `credential-store.js`、`safeStorage`、`storedApiKey` 或设置页密钥输入；
- `MAKO_API_KEY` 只由环境变量提供；`src/config.js` 遇到 config 中的 `api_key` 直接报错，错误信息不回显密钥；
- 传给 core 的 `config_json` 只含 `taskdir`、`workspace_root`、`base_url`、`model`；
- key 不写 config、不写磁盘、不进 renderer/preload、不进日志或证据；
- 启动缺 key 时进入 `fatal` 并给出「请通过环境变量 MAKO_API_KEY 提供」的提示。

测试：`test/config.test.js` 覆盖 config 禁止 `api_key`、缺 key 和密钥不回显；`test/architecture.test.js` 覆盖 renderer/preload 不接触 key。

## 5. 功能需求

### R0. C ABI 绑定完整性

**用户故事**：作为 desktop 宿主，我要能调用 core 当前公开的全部能力，而不是只绑定最小闭环用到的那一部分。

验收标准：

1. SHALL 绑定 `mako_core.h` 中全部 20 个公开函数，并导出 `MAKO_*` 错误码、poll 码、状态码、decision code、`MAKO_STEER_INJECTED`、`MAKO_EXPORT_ALL`。
2. SHALL 用 opaque handle 保存 engine/run；句柄不序列化、不跨 IPC、不进 renderer。
3. SHALL 使用 `Buffer.byteLength` 计算 UTF-8 字节长度，不得用 JS `string.length`。
4. SHALL 对 `poll_event`、`export`、`queue_snapshot`、`last_error` 实现「先查长度，再按 `out_len` 分配并重取」的两步缓冲。
5. `mako_next_run` SHALL 按 poll 语义处理：`MAKO_POLL_OK` 返回 run，`MAKO_POLL_EMPTY` 返回空，不得按普通 `MAKO_OK` 判断。
6. 绑定层 SHALL 只做值/缓冲区搬运，不解析事件业务含义、不自行维护会话状态。
7. 绑定层 SHALL 在失败时保留可诊断错误：使用同线程的 `mako_last_error`，但不得记录密钥。
8. v8 图片入口 SHALL 提供 little-endian 长度前缀帧编码器；本轮至少验证空帧（`count=0`），图片 UI 不在范围。

### R1. 最小真实闭环

**用户故事**：作为用户，我在桌面里输入一个任务，能看到 core 真实跑完一轮 ReAct，并在需要确认时参与审批。

验收标准：

1. 应用启动后 SHALL 创建 engine；配置至少包含 `taskdir`、`workspace_root`、`base_url`、`model`，API key 只从 `MAKO_API_KEY` 环境变量读取。
2. 用户提交非空任务时，SHALL 读取 `mako_task_status` 选择入口：
   - `IDLE` → `mako_submit`；
   - `DONE` / `FAILED` / `CANCELLED` / `BUDGET_EXCEEDED` / `INTERRUPTED` → `mako_continue_task`；
   - `RUNNING` → 不新提交；按恢复约定处理或提示当前有任务在跑。
3. 一轮 run SHALL 由主进程 poll 循环驱动：`POLL_OK` 转发事件，`POLL_EMPTY` 让出事件循环后重试，`POLL_CLOSED` 结束本轮。
4. 收到 `done` 或 `error` 后 SHALL 标记本轮结束，清理 run 句柄，并回到可输入态；应用不退出。
5. 轮末 SHALL 保留 engine 以支持 `continue_task` 的多轮上下文。
6. 模型调用、工具执行、上下文拼接、确认判定 SHALL 全部由 core 完成；壳不得用本地规则替代。

### R2. 事件流与渲染

**用户故事**：我要按顺序看到助手的流式文本、动作请求、动作结果、确认请求和最终结果。

验收标准：

1. SHALL 解析 `EventEnvelope`，按 `event.type` 处理：
   `text_delta`、`stream_reset`、`text`、`action_request`、`need_confirm`、`action_result`、`done`、`error`。
2. `text_delta` SHALL 作为当前轮的临时流式预览累积显示；不得写入持久历史。
3. `stream_reset` SHALL 清空当前轮已显示的流式预览；之后的 `text` 作为最终文本重新渲染。
4. `text` SHALL 作为正式的助手消息落 UI；`done.answer` 若与最近一条 `text` 相同，不得重复显示。
5. `action_request` 与同一 `call_id` 的 `need_confirm` SHALL 合并为一张待确认卡；确认卡包含工具名、参数、批准/拒绝。不得显示两张同内容卡。
6. `action_result` SHALL 显示摘要与错误标记；不要求把完整 detail 当正文渲染。
7. `error` SHALL 显示 core 返回的错误并结束本轮。取消以 core 的 `error` + `POLL_CLOSED` 收敛；壳不维护本地 `cancelRequested`，不解析错误字符串决定生命周期，也不伪造取消事件。当前 UI 直接显示 core 的 `run cancelled`。
8. 事件渲染 SHALL 保持到达顺序；对话流是事件的可视化，不是第二份状态机。

### R3. 审批

**用户故事**：当 core 要执行需要确认的动作时，我能批准或拒绝，决定真实影响 core 的执行。

验收标准：

1. `need_confirm` 到达时，SHALL 在对话流显示确认卡并禁用重复提交。
2. 用户批准 SHALL 调 `mako_decide(run, call_id, MAKO_DECISION_APPROVE)`；拒绝 SHALL 调 `mako_decide(..., MAKO_DECISION_REJECT)`。
3. 确认判定逻辑 SHALL 全在 core；壳不得自己判断哪些工具需要确认、不得绕过 core。
4. 等待确认期间 SHALL 仍允许取消。
5. `mako_decide` 失败 SHALL 显示错误并保持可诊断状态，不得假装已批准。

### R4. 取消、恢复与生命周期

**用户故事**：我能取消当前轮；异常断流时应用不会卡死。

验收标准：

1. 取消 SHALL 调 `mako_cancel(run)`，随后继续 poll 事件直到终态和 `POLL_CLOSED`；不得发信号后立即允许下一轮。
2. 未收到 `done`/`error` 就遇到 `POLL_CLOSED` SHALL 判定为 poisoned。
3. poisoned 恢复 SHALL 按 C 头契约执行：
   `mako_run_destroy` → `mako_engine_destroy` → 同 taskdir 重新 `mako_engine_create` →
   `mako_task_status == RUNNING` 时 `mako_resume` → 继续 poll。
4. 自动恢复 SHALL 有次数上限；二次异常进入 fatal，不得无限重建。
5. 应用退出或切任务前 SHALL 按顺序释放 run/engine，禁止复用已销毁句柄。
6. 同一 taskdir 同时只能存在一个 engine；主进程需保证单实例/单会话，不并发创建第二个 engine。

### R5. TaskMemo 导出/导入

**用户故事**：作为宿主，我要能验证 TaskMemo 的导出和导入；但本轮不要求完整历史回放 UI。

验收标准：

1. SHALL 绑定 `mako_export` / `mako_load`，并遵守两步缓冲与 `MAKO_EXPORT_ALL`。
2. 集成测试 SHALL 在一个任务导出 envelope，再导入到空的 target taskdir，验证新 engine 可用。
3. 导入后 SHALL 通过 `mako_task_status` 判断状态；不得假设 `mako_load` 会重放历史事件。
4. 本轮 SHALL NOT 实现 TaskMemo 文件选择、导入导出 UI 或历史渲染。

### R6. 配置与安全

**用户故事**：我能配置非敏感的模型地址/模型名/工作目录，同时密钥不出现在文件和 UI 里。

验收标准：

1. 非敏感配置 MAY 来自本应用 `app.getPath('userData')/mako.config.json` 或环境变量；不读取共享 `~/.mako` 或其它宿主配置；允许字段仅限 `base_url`、`model`、`taskdir`、`workspace` 等非敏感项。
2. API key SHALL 只从 `process.env.MAKO_API_KEY` 读取；SHALL NOT 写入 config JSON、safeStorage、renderer、preload、日志、截图、交换区或仓库。
3. `config_json` 传给 core 时 SHALL NOT 包含 `api_key` 字段。
4. preload 暴露的 `window.mako` 契约保持不变；不得向 renderer 暴露 C ABI、环境变量、文件系统或 key。
5. dev/prod CSP 保持分离；markdown 继续走现有 sanitize 链，不得放宽 CSP 或直注不可信 HTML。
6. 启动缺 key SHALL 给出明确错误；但不得把用户输入过的 key 回显到 UI。

### R7. Dogfood 反馈

**用户故事**：作为 core 的第一个真实宿主，我要把接口实战问题交回 core owner，而不是在壳里悄悄绕过。

验收标准：

1. 实现和验收过程中 SHALL 记录一份问题清单，至少覆盖：
   - Host Protocol 提到的 model/tool/授权回调注入，在 v8 C ABI 中没有对应函数；
   - Host Protocol 提到的「暂停」，C ABI 没有 pause；
   - 没有独立的「需要授权」事件，审批表现为 `need_confirm` + `mako_decide`；
   - 取消是泛化 `error`，没有结构化 cancel 事件；
   - `mako_next_run` 使用 poll 码而非普通 `MAKO_OK`；
   - 两步缓冲契约需要宿主自己封装；
   - `MAKO_STEER_INJECTED` / `MAKO_EXPORT_ALL` 哨兵易误用；
   - 没有 ABI 版本查询接口；
   - `mako_load` 不重放历史事件，宿主无法从 ABI 直接恢复对话 UI；
   - 同一 taskdir 单 engine 对 Electron 多实例/崩溃恢复的约束。
2. 每条问题 SHALL 标注：现象、影响、壳侧临时处理、是否阻塞、建议 owner。
3. 壳侧临时处理 SHALL NOT 改变 core 语义、伪造事件或自行补业务逻辑。
4. 最终反馈给总架构，由总架构协调 core owner；desktop 不直接改 core。

## 6. 非目标（本轮不做）

- 项目树、会话列表、多会话、多窗口、多标签页。
- 队列/steering 的产品 UI（ABI 绑定与基础测试保留）。
- MCP / Skills 管理 UI。
- 图片输入 UI（只做 v8 入口绑定与空帧冒烟）。
- TaskMemo 导入导出 UI、历史回放 UI。
- 暂停功能（C ABI 没有，壳不得模拟）。
- 在壳里实现 ReAct、上下文、工具执行或确认判定。
- 修改 mako-core / C ABI / 事件 schema。
- 新建依赖；若确实需要，先上报总架构。

## 7. 验收与证据

### 7.1 自动验证

- `npm run test:unit`
- `npm run test:integration`（真实 `libmako_core.dylib`）
- `npm run build`

集成测试至少覆盖：

1. 真实 dylib 创建 engine，`task_status` 返回 `IDLE`；
2. fake OpenAI-compatible server 驱动的两轮文本对话，第二轮走 `continue_task` 并共享上下文；
3. `text_delta` 累积、`stream_reset` 清理、最终 `text` 与 `done.answer` 去重；
4. 工具调用产生 `action_request` + `need_confirm`，批准后执行并收到 `action_result`；
5. 拒绝路径不执行工具；
6. 取消后 drain 到终态 + `POLL_CLOSED`，之后可开下一轮；
7. TaskMemo export/load 往返；
8. `submit_input` / `continue_task_input` 空图片帧可用；
9. 安全扫描：key 不出现在 config/preload/renderer/log 路径。

### 7.2 实机验证

- 启动真实 Electron，使用真实 dylib。
- 用本地 fake OpenAI-compatible server 做确定性最小闭环，保留启动日志、事件日志、截图。
- 若环境提供真实 `MAKO_API_KEY`，再对真实 OpenAI 兼容 endpoint 做一次手动 dogfood；真实模型与 fake server 的证据分开记录。
- 必须展示：提交任务 → 流式/最终文本 → 工具动作 → 审批卡 → 批准/拒绝 → 结果/终态。

### 7.3 收口

- 全部测试与构建绿。
- dogfood 问题清单完成。
- 本地 commit 固化；**严禁 push**。
- D1 已按 env-only 落地；提交前确认无 credential-store、`api_key` 配置或密钥文件。

## 8. 审核结论（已执行）

1. 批准本 spec 的边界与最小闭环定义；
2. D1 采用 env-only：移除密钥持久化路径；
3. 使用现有 koffi/React 栈，不新增依赖；
4. 接受「v8 ABI 完整绑定，但队列/steering/图片只做绑定与基础测试，不做产品 UI」的本轮范围。

实现与本轮验收结果见 `tasks.md`、`docs/交换区-不提交/evidence-run.log` 和 `docs/交换区-不提交/dogfood-反馈-v8.md`。
