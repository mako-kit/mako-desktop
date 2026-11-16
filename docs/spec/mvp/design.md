# mako-desktop × mako-core v8 — 设计（design）

> 对应 `requirements.md`。状态：**已实现并通过本轮验收（2026-11-01）。**
> 一句话：**Electron 主进程是唯一持有 C ABI 句柄和 poll 循环的宿主线程；preload 只暴露固定 IPC；React renderer 只画事件和收集用户动作。core 负责一切推进与判定。**

## 1. 总体结构与线程模型

```text
┌──────────────────────────────────────────────────────────────┐
│ Electron main process (Node.js 主线程 = 唯一 C ABI OS 线程)   │
│                                                              │
│  config.js ── 非敏感配置 + MAKO_API_KEY 环境变量              │
│       │                                                      │
│  binding.js ── koffi → libmako_core.so/.dylib/.dll           │
│       │            全部 20 个 mako_* / 枚举 / 常量            │
│  session.js ── engine/run 生命周期、状态入口、poll、drain     │
│       │                                                      │
│  ipc handlers ── 固定 window.mako 契约                        │
└───────┬──────────────────────────────────────────────────────┘
        │ contextBridge / IPC（只传结构化消息，不传句柄）
┌───────▼──────────────────────────────────────────────────────┐
│ preload                                                       │
│   window.mako: getState / submit / decide / cancel / config…  │
│   不暴露 C ABI、env、文件系统、进程对象                        │
└───────┬──────────────────────────────────────────────────────┘
        │
┌───────▼──────────────────────────────────────────────────────┐
│ React renderer                                                │
│   reducer: EventEnvelope → conversation items                 │
│   components: 流式文本 / 动作卡 / 确认卡 / 错误 / 输入框       │
│   零业务判断、零 deal with core                               │
└──────────────────────────────────────────────────────────────┘
```

**不可破坏的约束**

1. 所有 `mako_*` 调用、以及失败后的同线程 `mako_last_error`，都在 Electron main 主线程执行。不得放进 worker、renderer 或异步线程池。
2. `MakoEngine *` / `MakoRun *` 只保存在 main 的模块作用域，作为不可序列化的 opaque handle。
3. core 不回调；main 主动 `mako_poll_event`。poll 使用异步让出（`setTimeout`/timer），不在 FFI 里阻塞等待。
4. 同一 taskdir 同时只允许一个 engine；main 维持单活动会话，不做并发 engine。
5. 一个 run 的销毁顺序固定为 `run_destroy` → `engine_destroy`；句柄不重复销毁。

## 2. Host Protocol → v8 C ABI 的落地映射

架构文档里的 Host Protocol 是上层意图，当前 v8 C ABI 是它的具体绑定。两者不完全一一对应，desktop 必须按**现状 ABI**接，不伪造不存在的接口。

| Host Protocol 意图 | v8 C ABI 现实 | desktop 处理 |
|---|---|---|
| 提交任务 | `mako_submit` / `mako_continue_task` | 按 `task_status` 选择；首轮/终态后区分 |
| 推进/暂停/取消 | cancel 有；**没有 pause**；resume 是崩溃恢复 | 不实现暂停按钮；取消走 `mako_cancel` + drain；恢复走 poisoned 流程 |
| 注入 model 实现 | **没有 callback/注入函数**；core 按 config 构造 OpenAI 兼容模型 | 只传 `base_url` / `model`；key 从 env |
| 注入 tool 实现 | **没有宿主 tool callback**；core 内建工具，config 可收窄 | 壳不注入工具，只展示 `action_request` / `action_result` |
| 授权回调 | 没有宿主 callback；用 `need_confirm` + `mako_decide` | 事件显示确认卡，用户决定回传 |
| 导出/导入 TaskMemo | `mako_export` / `mako_load` | 绑定 + 集成往返测试；本轮无 UI |
| 文本增量 | `text_delta` / `stream_reset` / `text` | reducer 临时预览 + 最终消息 |
| 动作请求/结果 | `action_request` / `action_result` | 动作卡 / 结果卡 |
| 需要授权/确认 | `need_confirm` | 与同 `call_id` 的 action 卡合并 |
| 完成/出错 | `done` / `error` | 终态并清理 run |

**设计结论**：当前 ABI 没有 Host Protocol 设想中的模型/工具/授权回调注入；最小闭环使用 core 的 OpenAI 兼容模型配置和 core 内建工具。这个差异列入 dogfood 反馈，不在壳里模拟。

## 3. binding.js：完整、薄、可诊断

### 3.1 声明面

`binding.js` 声明并导出以下 20 个符号：

```text
engine_create, load, engine_destroy, run_destroy,
submit, continue_task, submit_input, continue_task_input,
resume, task_status, poll_event, decide, cancel,
steer, enqueue, cancel_queued, queue_snapshot, next_run,
export, last_error
```

同时导出：

- `MAKO_OK`、`MAKO_ERR_*`；
- `MAKO_POLL_OK/EMPTY/CLOSED/BUFFER_TOO_SMALL`；
- `MAKO_STATUS_*`；
- `MAKO_DECISION_REJECT/APPROVE`；
- `MAKO_STEER_INJECTED`、`MAKO_EXPORT_ALL`；
- 平台库文件名映射。

建议包装层 API 统一返回 JS 值，不把原始 FFI out 参数泄漏到 session：

```js
const core = {
  engineCreate(configJson) -> handle,
  load(configJson, envelopeJson) -> handle,
  submit(engine, goal) -> run,
  continueTask(engine, goal) -> run,
  submitInput(engine, goal, imagesFrame) -> run,
  continueTaskInput(engine, goal, imagesFrame) -> run,
  resume(engine) -> run,
  taskStatus(engine) -> statusNumber,
  pollEvent(run) -> { code, event? },
  decide(run, callId, decisionCode) -> void,
  cancel(run) -> void,
  steer(run, text) -> queuedId,
  enqueue(engine, goal) -> queuedId,
  cancelQueued(engine, id) -> boolean,
  queueSnapshot(engine) -> JSON,
  nextRun(engine) -> run | null,
  exportTaskMemo(engine, uptoSeq) -> JSON,
  lastError() -> string,
  engineDestroy(engine) -> void,
  runDestroy(run) -> void,
};
```

### 3.2 字节与缓冲区规则

1. 所有字符串先 `Buffer.from(value, 'utf8')`，长度用 `buf.length`，绝不使用 `string.length`。
2. 出参统一走两步缓冲：

```js
function readOut(attempt) {
  const outLen = [0];
  let code = attempt(null, 0, outLen);
  if (code !== BUFFER_TOO_SMALL) {
    return { code, bytes: Buffer.alloc(0) };
  }
  const buf = Buffer.alloc(outLen[0]);
  code = attempt(buf, buf.length, outLen);
  if (code !== MAKO_OK && code !== MAKO_POLL_OK) {
    return { code, bytes: Buffer.alloc(0) };
  }
  return { code, bytes: buf.subarray(0, outLen[0]) };
}
```

3. `poll_event` 的 buffer-too-small 是 **poll 码 `MAKO_POLL_BUFFER_TOO_SMALL`**，且同一个事件会被保留到下一次 poll；查询失败不得丢弃事件。
4. `export` / `queue_snapshot` / `last_error` 的 buffer-too-small 是普通 `MAKO_ERR_BUFFER_TOO_SMALL`。
5. `last_error` 没有 handle，但必须和失败调用在同一线程调用；绑定层在捕获错误时立即读取，避免被其它调用覆盖诊断。
6. `next_run` 是特殊语义：`MAKO_POLL_OK` 才有 run；`MAKO_POLL_EMPTY` 返回 `null`；其它负码走错误转换。

### 3.3 v8 图片帧

只实现编码器和空帧冒烟，不接图片 UI：

```text
u32 count (little-endian)
repeat count:
  u8 kind
  u16 mime_len (little-endian)
  u8[mime_len] mime
  u32 data_len (little-endian)
  u8[data_len] data
```

`encodeImages([])` 返回 4 字节全零帧；`submitInput` / `continueTaskInput` 接收 `Buffer`。测试验证空帧可进入文字入口，不验证图片内容。

### 3.4 错误翻译

```js
function throwCode(op, code) {
  if (code === MAKO_OK) return;
  const detail = safeLastError();
  throw new Error(`${op} failed: ${code}${detail ? ` (${detail})` : ''}`);
}
```

- `mako_ERR_STATE_MISUSE` 原样暴露为状态错误，session 可据此提示「当前有任务在跑」。
- 错误消息不得包含 API key；不把完整 config JSON 打进日志。
- 绑定层不解析事件语义；`pollEvent` 只把 `Buffer` 解成 `JSON.parse` 后的 envelope 交给 session。

## 4. session.js：唯一生命周期控制点

### 4.1 状态

```js
const state = {
  engine: null,
  run: null,
  phase: 'starting' | 'idle' | 'needs-resume' | 'running'
       | 'cancelling' | 'recovering' | 'fatal',
};
```

`phase` 是宿主生命周期，不是 core 业务状态的替代。core 状态仍以 `mako_task_status` / 事件为准。

### 4.2 启动

1. 读取非敏感配置；从 `process.env.MAKO_API_KEY` 取得 key。
2. 缺 key → `needs-credential`，显示明确提示；不启动 engine。
3. 组装 core config JSON：`taskdir`、`workspace_root`、`base_url`、`model` 等；**永不加入 `api_key`**。
4. `mako_engine_create`；成功后查询 `mako_task_status` 决定初始 phase：
   - `IDLE` → `idle`；
   - `RUNNING` → 进入恢复路径（`mako_resume`）；
   - 其它终态 → `idle`，下一轮走 `continue_task`。

### 4.3 入口分发

```js
async function submit(text) {
  if (!text.trim()) return;
  if (state.run || state.phase === 'running') {
    throw new Error('当前任务仍在运行');
  }

  const status = binding.taskStatus(state.engine);
  if (status === STATUS_RUNNING) {
    throw new Error('任务仍在运行，请使用恢复流程');
  }

  const run = status === STATUS_IDLE
    ? binding.submit(state.engine, text)
    : binding.continueTask(state.engine, text);

  state.run = run;
  state.phase = 'running';
  return drive(run);
}
```

入口分发只做 ABI 契约要求的 `status → 函数` 映射；不推断任务内容、不判断「是否同一轮」。

### 4.4 poll 循环

```js
async function drive(run) {
  let sawTerminal = false;

  while (true) {
    const result = binding.pollEvent(run);

    if (result.code === POLL_OK) {
      const envelope = result.event;
      if (isTerminalType(envelope.event.type)) sawTerminal = true;
      this.onEvent(envelope);
      continue;
    }

    if (result.code === POLL_EMPTY) {
      await delay(POLL_INTERVAL_MS);
      continue;
    }

    if (result.code === POLL_CLOSED) {
      cleanupRun(run);
      if (!sawTerminal) {
        await recoverPoisoned();
      } else {
        state.phase = 'idle';
      }
      return;
    }

    throw binding.errorForPoll(result.code);
  }
}
```

poll 间隔应足够小以保证流式观感，同时用异步 sleep 让出主线程；不得用 `while` 忙等。

### 4.5 确认

```js
function decide(callId, approve) {
  if (!state.run) throw new Error('没有正在等待决定的任务');
  binding.decide(
    state.run,
    callId,
    approve ? DECISION_APPROVE : DECISION_REJECT,
  );
  state.phase = 'running';
}
```

确认卡只由 core 的 `need_confirm` 事件驱动；desktop 不维护「哪些工具需要确认」的规则表。

### 4.6 取消

```js
function cancel() {
  if (!state.run) return;
  state.phase = 'cancelling';
  binding.cancel(state.run);
  // 不 return；drive 继续 poll 到 error/CLOSED。
}
```

- 取消不在 UI 里立即结束对话，必须等事件流收敛。
- 取消由 core 的 `error`（当前文案 `run cancelled`）和随后的 `POLL_CLOSED` 收敛；shell 不维护本地取消标记，不解析错误字符串决定生命周期，也不伪造取消事件。
- 清理 run 后才能允许下一轮，否则 core 会报 `RunAlreadyActive`/状态错误。

### 4.7 poisoned 恢复

```js
async function recoverPoisoned() {
  state.phase = 'recovering';

  // drive() 已经在异常 CLOSED 时 run_destroy，再按契约销毁 engine。
  binding.engineDestroy(state.engine);
  state.engine = binding.engineCreate(configJson);

  if (binding.taskStatus(state.engine) === STATUS_RUNNING) {
    state.run = binding.resume(state.engine);
    state.phase = 'running';
    // 只允许自动恢复一次；恢复后的 run 再异常直接 fatal。
    await executeRun(state.run, { allowRecovery: false });
    return;
  }

  state.phase = 'idle';
}
```

自动恢复上限为一次，避免坏 journal 造成无限循环。恢复后的 run 再次异常 CLOSED 时进入 fatal，用户可重启应用；不在 poisoned engine 上重试 submit/continue。

## 5. 事件 → UI 模型

### 5.1 数据结构

renderer 的 conversation reducer 接收 `EventEnvelope`，只维护展示结构：

```js
{
  items: [...],
  streaming: {
    runId: string | null,
    text: string,
  },
  pendingConfirm: Map<callId, itemId>,
}
```

### 5.2 映射表

| 事件 | reducer 行为 | 展示 |
|---|---|---|
| `text_delta` | 累积当前 `runId` 的 `streaming.text` | 临时助手气泡，带流式光标 |
| `stream_reset` | 清空 `streaming.text` | 临时预览消失，等待最终文本 |
| `text` | 追加正式助手消息；清空当前 streaming | markdown 助手消息 |
| `action_request` | 按 `call_id` 建/更新动作卡 | 工具名 + 参数 |
| `need_confirm` | 按 `call_id` 建/更新确认卡 | 同一张卡显示批准/拒绝 |
| `action_result` | 追加结果卡 | 摘要 + error 标记 |
| `done` | 标记本轮完成；`answer` 去重 | 完成态，不清空历史 |
| `error` | 追加错误；标记本轮结束 | 错误文案；取消时可由本地 flag 改写 |

### 5.3 去重规则

1. `action_request` 和 `need_confirm` 的 `call_id` 相同 → 只保留一张卡，后者把动作卡转为确认态。
2. `done.answer` 与最近一场本 run 的 `text` 相同 → 不再追加正文，只更新完成状态。
3. `text_delta` 不写入 `items` 的持久消息数组；它只存在于 `streaming`。
4. 不同 `run_id` 的 streaming 不混合；新一轮开始时清空旧预览。

### 5.4 安全渲染

- 助手文本继续走 `react-markdown + remark-gfm + rehype-highlight + rehype-sanitize`。
- 用户消息保持纯文本。
- 不放宽 CSP，不直注 HTML，不把工具参数当 HTML。
- 动作卡参数用格式化 JSON 文本显示，避免脚本/样式注入。

## 6. IPC 契约

保持现有 `window.mako` 契约的语义，不因本次 ABI 接入破坏 renderer 结构：

```text
renderer → main（preload 暴露七个方法）
  getState()                  → invoke mako:state
  submit(text)                → invoke mako:submit
  decide(callId, decision)    → invoke mako:decide
  cancel()                    → invoke mako:cancel
  resume()                    → invoke mako:resume
  setWindowTheme(theme)       → send   mako:window-theme
  onMessage(callback)         → on     mako:message

main → renderer（统一走 mako:message）
  { type: 'state', phase, status }
  { type: 'event', envelope }
  { type: 'notice', message }
```

新增要求：

- `submit` 参数是纯文本；图片入口不暴露给 renderer。
- `event` 只包含 core 的事件 envelope 和必要的展示派生字段，不含句柄/文件路径/key。
- preload 不暴露 `process.env`、`require`、`fs`、`binding` 或任意函数字符串。

## 7. 配置与密钥

### 7.1 配置来源

优先级建议：

```text
环境变量（非敏感覆盖） > 本应用 app.getPath('userData')/mako.config.json > 默认值
```

允许字段：`base_url`、`model`、`taskdir`、`workspace`。

`MAKO_API_KEY` 不参与配置文件合并、不持久化、不在设置页显示。缺 key 时进入 `fatal`，提示用户从启动环境注入。

### 7.2 D1 处置（已落地）

- 采用 env-only：`MAKO_API_KEY` 只从进程环境读取；
- config 中出现 `api_key` 直接报错，避免把密钥当普通配置；
- 删除 `safeStorage` / 持久化凭证 / 设置页密钥输入路径；
- 主进程不回写 `process.env.MAKO_API_KEY`，不把 key 放进 core config JSON、renderer、preload 或日志。

### 7.3 fake server 与真实模型

- 集成测试使用本地 Node HTTP fake OpenAI-compatible endpoint，key 用固定测试值，仅为让 core 通过启动检查；不记录到日志。
- 真实模型手动 dogfood 使用用户环境的 `MAKO_API_KEY`；截图/日志必须脱敏。
- fake server 与真实模型的结论分开：fake 证明 ABI/事件/工具/审批链路，真实模型证明 provider 兼容性。

## 8. TaskMemo

### 8.1 绑定

`exportTaskMemo(engine, MAKO_EXPORT_ALL)` 使用两步缓冲，返回 UTF-8 JSON 字符串。

`load(configJson, envelopeJson)` 返回新 engine；目标 taskdir 必须为空。成功后用 `task_status` 判断状态，不能假设 `load` 发送事件。

### 8.2 测试

1. 在 taskdir A 跑一轮，导出 envelope。
2. 在空的 taskdir B 用同一配置结构 `mako_load`。
3. 断言行 B engine 可创建、状态合理、能继续一轮。
4. 记录「load 不重放历史事件」为 dogfood 问题，不在本轮补 journal 解析或 UI 回放。

## 9. 验证设计

### 9.1 单元测试

- `binding.test.js`：
  - 20 个符号声明；
  - UTF-8 字节长度；
  - 两步缓冲；
  - `next_run` 的 poll 码；
  - v8 空图片帧。
- `session-flow.test.js`：
  - IDLE/终态/RUNNING 分发；
  - POLL_OK/EMPTY/CLOSED；
  - 取消 drain；
  - 未见终态 CLOSED 的恢复；
  - 恢复上限。
- `session-lifecycle.test.js`：
  - run→engine 销毁序；
  - 单活动 run；
  - poisoned 后不重试旧句柄。
- `renderer-state.test.js`：
  - delta 累积、reset 清空；
  - `text`/`done.answer` 去重；
  - action + need_confirm 合并；
  - error/cancel 终态。
- `architecture.test.js`：
  - renderer/preload 不引用 binding/C ABI；
  - 不出现 safeStorage 密钥持久化路径（D1 裁决后）；
  - 不放宽 CSP。

### 9.2 集成测试

使用真实 dylib + 本地 fake OpenAI server：

1. 创建 engine，状态 `IDLE`。
2. `submit` 文本流：服务端 SSE 返回增量，客户端收到 `text_delta`，最终收到 `text` + `done`。
3. 工具轮：模型返回 tool call，core 发 `action_request` + `need_confirm`；批准后 `action_result`，最终文本。
4. 拒绝：`mako_decide(REJECT)` 后工具不执行，core 产生对应错误/继续语义。
5. 第二轮 `continue_task` 带上第一轮上下文。
6. `mako_cancel` 后 drain 到 error + `POLL_CLOSED`，再开下一轮。
7. export/load 往返。
8. `submit_input` / `continue_task_input` 空帧。

### 9.3 实机

- 用 `npm run dev` 启动 Electron；用 fake server 或真实 endpoint。
- 保留：启动命令、环境变量名称（值脱敏）、事件日志、确认前后截图、终态截图。
- 人工检查：流式文本不闪回、确认卡不重复、取消后不卡死、错误有可读提示。

## 10. Dogfood 问题记录格式

最终报告按以下表记录，不把猜测写成结论：

| # | 接口/现象 | 影响 | 壳侧临时处理 | 是否阻塞 | 建议 owner |
|---|---|---|---|---|---|
| 1 | Host Protocol 有 model/tool/授权注入，C ABI 无对应函数 | 宿主无法替换实现，只能靠 core 内置/model config | 用 core 内置实现跑最小闭环 | 否，但影响协议完整性 | core owner |
| 2 | 无 pause | 不能实现真正暂停 | 不提供暂停按钮 | 否 | core owner |
| 3 | 无独立授权事件 | 只能通过 need_confirm/decide | UI 合并确认卡 | 否 | core owner |
| 4 | cancel 仅泛化 error | 宿主区分取消/失败弱 | 不解析字符串；直接显示 core 文案，生命周期只认终态事件 | 否 | core owner |
| 5 | next_run 使用 poll 码 | 通用 wrapper 易误判 | 单独分支 | 否 | core owner |
| 6 | 两步缓冲分散在两套错误码 | 宿主重复封装 | `readOut` 统一 | 否 | core owner |
| 7 | steer/export 哨兵 | 类型/值易误用 | 导出常量并测试 | 否 | core owner |
| 8 | 无 ABI 版本查询 | dylib/头文件错配难诊断 | 启动冒烟 + 文档锁定 v8 | 否 | core owner |
| 9 | load 不重放事件 | 导入后 UI 无历史 | 本轮不做历史 UI | 否 | core owner |
| 10 | taskdir 单 engine | 多实例/崩溃恢复约束 | 单实例、串行会话 | 否 | desktop + core |

实测新增问题继续追加，不删减。

## 11. 不做的实现

- 不写 core 或改 C ABI。
- 不做项目树/会话列表/多会话/多窗口。
- 不做队列/steering/图片/TaskMemo 产品 UI。
- 不模拟暂停、流式或确认判定。
- 不新增依赖；需要时先上报。
