# mako-desktop MVP — 需求（requirements）

> 范围：mako 的第一个桌面载体。Electron 壳，经 core v3 C ABI 驱动 core，把"持续多轮对话 + 工具 + 确认 + 取消"做成可用的桌面 Agent。
> 上位依据：`../../../../docs/arch/review原则.md`（§二壳零业务逻辑、§十二版本粒度）、`../../../../mako-core/include/mako_core.h`（唯一对接面）。
> 前置：core v3 C ABI 已验收（dylib + `mako_core.h` + 13 个 `mako_*` 符号）。
> 定调：desktop 是 mako 最重要的价值载体。MVP 先追平 CLI 的能力面（多轮/工具/确认/取消），经 C ABI + GUI 呈现。

## 目标

做一个**零业务逻辑的 Electron 壳**：UI 收输入 → 经 C ABI 调 core → poll 事件流渲染成界面 → 收用户确认/取消。推进逻辑、状态、ReAct、多轮拼接、确认判定全在 core。desktop 的价值是把 core 能力变成人能持续对话的桌面应用。

## 明确不做（边界）

- ❌ 图片输入入口（core 图片输入 C 入口归 v4，MVP 不碰；`image_support` 仅用于 load 带图历史）。
- ❌ MCP / Skills（core v5，未落地）。
- ❌ 多窗口 / 多会话并发 / 标签页。MVP 单窗口单会话。
- ❌ 花哨主题 / 插件系统 / 设置面板。纯事件流 + 输入框 + 确认/取消按钮。
- ❌ 在壳里实现任何推进/状态/消息逻辑——全经 C ABI 问 core。

---

## 需求 0：C ABI 绑定（desktop 与 core 的唯一接触面）

**用户故事**：作为 Electron 应用，我要能从 Node 侧调用 `libmako_core` 的 C 函数，不碰 Rust。

验收标准：
1. SHALL 经 Node FFI（koffi / node-ffi-napi 等，实现自选）加载 `libmako_core` 动态库，绑定 `mako_core.h` 声明的全部 `mako_*` 函数与错误码/状态码/poll 码枚举。
2. 绑定层 SHALL 遵守 C 头的线程/所有权契约：**同一 engine/run 句柄的全部调用 + 对应 `mako_last_error` 必须同一 OS 线程**；一个 taskdir 同时只一个 engine；销毁序 `mako_run_destroy` → `mako_engine_destroy`。
3. 长度前缀约定：入参传 `(ptr, len)`；出参先以 `out_cap=0` 查所需长度、再按长度分配缓冲重取（poll / export / last_error 同此）。
4. 绑定层 SHALL NOT 解析事件语义、SHALL NOT 自建会话状态——它只做"Node 值 ↔ C 值"的搬运。

## 需求 1：会话循环（poll 驱动）

**用户故事**：作为用户，我在输入框发一条消息，看到 Agent 的推进过程实时显示，一轮结束后能接着发下一条。

验收标准：
1. 启动后 SHALL `mako_engine_create`（taskdir/workspace/model 等经 config JSON，api_key 走 `MAKO_API_KEY` env），失败则显示明确错误、不进主界面。
2. 发送一条输入：SHALL 读 `mako_task_status` 选入口——`IDLE` → `mako_submit`；终态（DONE/FAILED/CANCELLED/BUDGET_EXCEEDED/INTERRUPTED）→ `mako_continue_task`；`RUNNING` → 提示用"恢复"而非新发。壳只读 status 分发，零回放判断。
3. 一轮 run SHALL 由一个 **poll 循环**驱动：定时/事件触发 `mako_poll_event`，`POLL_OK` 渲染事件、`POLL_EMPTY` 等下次、`POLL_CLOSED` 结束本轮。core 不回调，壳主动 poll。
4. 本轮终态（Done/Error 事件后 CLOSED）SHALL 回到可输入态，不退应用。
5. 空输入 SHALL 忽略。

## 需求 2：事件渲染

**用户故事**：我要看到助手文本、将执行的动作、动作结果、完成/错误，按发生顺序显示在对话流里。

验收标准：
1. SHALL 把 `mako_poll_event` 返回的 `EventEnvelope` JSON 反序列化，按 `event.type` 渲染：`text` / `action_request` / `action_result`（标注 error）/ `need_confirm` / `done` / `error`。
2. 渲染 SHALL 保持事件到达顺序。
3. `done` / `error` SHALL 标记本轮结束、回到可输入态（不退应用）。
4. 渲染是纯显示；SHALL NOT 据事件内容推断状态或拼接历史（状态只问 `mako_task_status`）。

## 需求 3：确认流

**用户故事**：当 Agent 要执行需确认的动作时，我能在界面上批准或拒绝。

验收标准：
1. WHEN 收到 `need_confirm` 事件 THEN SHALL 显示工具名 + 参数 + 批准/拒绝交互，调 `mako_decide(run, call_id, APPROVE/REJECT)`。
2. 确认判定逻辑 SHALL 全在 core（`Tool::needs_confirm`）；壳只转发用户决定，SHALL NOT 自己判断哪些动作要确认。
3. 等待确认期间 SHALL 仍能响应取消。

## 需求 4：取消

**用户故事**：我能随时取消当前这一轮。

验收标准：
1. SHALL 提供取消交互，调 `mako_cancel(run)`。
2. `mako_cancel` 只发信号——壳 SHALL 继续 poll 事件直到终态（取消在事件流里表现为 `error` 消息 "run cancelled"，随后 `POLL_CLOSED`），才回到可输入态。SHALL NOT 发信号就立即允许下一轮（否则撞 `RunAlreadyActive`）。
3. 取消 drain 完成后 SHALL 可立即开始下一轮。

## 需求 5：异常断开恢复（poisoned engine）

**用户故事**：若后台 run 异常终止，应用不能卡死在一个废 engine 上。

验收标准：
1. WHEN poll 在**未收到任何 done/error 终态事件**的情况下返回 `POLL_CLOSED` THEN 壳 SHALL 判定 engine 为 poisoned。
2. 恢复路径 SHALL 为：`mako_run_destroy` → `mako_engine_destroy` → 对同一 taskdir `mako_engine_create` → `mako_task_status==RUNNING` → `mako_resume` 续上未完成那轮（C 头明确的契约）。
3. 壳 SHALL NOT 对 poisoned engine 重试 submit/continue。

## 硬约束（review 卡点）

- **壳零业务逻辑**：判准"这段逻辑换个壳（mobile）要不要重写？要 → 进 core"。多轮拼接、状态判定、ReAct、确认判定、上下文/消息构造一律不在 desktop。
- **唯一接触面是 C ABI**：desktop 只经 `mako_*` 调 core，不直连 Rust、不碰 core 内部。
- **线程/所有权契约**：按 C 头——句柄线程亲和、taskdir 单 engine、销毁序、core 不回调（壳主动 poll）。
- **安全**：api_key 只走 `MAKO_API_KEY` env，SHALL NOT 进 config JSON / 渲染进程 / 日志 / 前端。

## 验收测试清单（轻验证）

- [ ] 绑定层：加载 dylib，`mako_engine_create` + `mako_task_status` 返回 IDLE（可对真实 dylib 跑一个 Node 侧冒烟）。
- [ ] 会话循环：两轮输入，第二轮基于第一轮上下文（经 core continue_task；真实或 fake base_url 下验证 status 分发 + 事件渲染）。
- [ ] 确认：`need_confirm` → 批准执行 / 拒绝不执行两路。
- [ ] 取消：取消后 drain 到 `error "run cancelled"` + CLOSED，再可发下一轮。
- [ ] poisoned 恢复：后台异常 → 未见终态即 CLOSED → 重建 engine + resume 成功。
- [ ] 安全：api_key 不出现在前端 / 渲染进程 / 日志。
- [ ] 壳零业务逻辑：代码扫描确认无会话状态自建、无事件语义推断状态、无确认自判。

## 验证形态（对齐原则第九条）

- 绑定层逻辑用 Node 单测 + 对真实 dylib 的冒烟，验证"调得通 + 契约守住"，不堆 UI 自动化。
- 真实模型只手动 dogfood，不沉淀为验证框架。
