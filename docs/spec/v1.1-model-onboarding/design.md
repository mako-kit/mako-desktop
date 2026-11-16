# mako-desktop V1.1 · 模型接入配置闭环 — Design

> 状态：**待总架构审核放行，未开始实现**。
> 依据：`requirements.md`、`mako-core/include/mako_core.h`、当前 desktop 源码。
> 前提：V1 的 desktop ↔ core v8 闭环已完成；本轮只在壳侧补模型接入配置、凭证、连接测试、运行时重试和错误动作，不改 core / C ABI / Host Protocol。
>
> 后续裁决：本文早期的共享 `~/.mako`、明文 `auth.json` 与临时环境注入设计已废止。现行实现以本应用 `app.getPath('userData')/mako.config.json`、`credentials.enc.json` 和显式 per-engine key C ABI 为准；详见 `../model-connections-mvp.md`。

## 0. 一句话

把三个事实源分开并各归一个 owner：

- 非敏感配置：`config.js` 独占 `~/.mako/mako.config.json`；
- 凭证：`credentials.js` 独占 `MAKO_API_KEY` 与 `~/.mako/auth.json` 的解析和落盘；
- 运行时：main 独占 config 加载、engine 创建、`runtimeStale`、最近目标和重试。

错误原因不再由壳猜：core 有 K5 字段就展示 K5，没有就降级为原始 message；连接测试的分类只来自 HTTP/传输事实，不来自响应文本。

## 1. 边界与 owner

```text
renderer
  表单、按钮、错误卡、状态展示；key 只存在于 ModelAccessPanel 的本地输入 state
       │ window.mako IPC
preload
  固定 invoke 合约；不缓存 key，不接触 env / 文件系统 / FFI
       │
main
  config.js         非敏感配置读写与校验
  credentials.js    环境变量 / auth.json 的唯一解析与写入 owner
  redaction.js      key / Authorization / Bearer 片段的统一脱敏
  model-access.js   面板读写、保存顺序、字段校验、状态描述
  model-connection.js  测试连接的唯一网络 owner
  runtime           四类启动状态、engine 生命周期、runtimeStale、最近目标
       │ C ABI
core
  继续从 config_json 构造模型；engine_create 从当前进程的 MAKO_API_KEY 读 key
```

owner 约束：

1. `base_url` / `model` 只有一份：共享 config 文件。
2. key 只有两份来源：`MAKO_API_KEY` 环境变量、`~/.mako/auth.json`；不引入第三份凭证。
3. engine 生命周期只在 main。renderer 不直接触发重建，只请求 retry / save。
4. 最近一次被 core 接受的目标只在 main 内存中，按 session id 保存；renderer 不保存重试事实。
5. core 错误的 reason / retryable / http_status 是事实源。壳只做枚举到文案的映射，不从 message 猜。
6. 连接测试是 main 的配置辅助能力，不创建 engine、不经过 core。
7. 不使用 `safeStorage`、系统钥匙串、credential store 或加密凭证库。

## 2. 启动状态机

main 在进程内维护：

```text
runtimeState:
  ready | needs-credential | runtime-fatal | config-fatal

runtimeStale: boolean
loadedConfig: { config, configPath } | null
credentials: Credentials
manager: SessionManager | null
startupIssue: { kind, message } | null
recentGoals: Map<sessionId, { text, hadImages }>
```

### 2.1 启动顺序

```text
registerIpc()
  → createWindow()
  → loadConfig()
      ├─ 失败 → config-fatal；loadedConfig = null
      └─ 成功 → credentials.resolve()
          ├─ 无 key / auth 不可读 → needs-credential；不创建 manager
          └─ 有 key → createBinding + SessionManager + manager.boot()
              ├─ 成功 → ready
              └─ 失败 → runtime-fatal；manager 清理后置 null
  → 向 renderer 推送 state
```

窗口先创建、IPC 先注册。配置错误、缺 key、dylib/worker/engine 错误都不能让应用在窗口出现前退出。

### 2.2 四类状态

| 状态 | 条件 | 窗口 / 面板 | engine |
|---|---|---|---|
| `ready` | config 可解析，key 可用，manager 已 boot | 正常聊天 | 存在 |
| `needs-credential` | config 可解析，env/auth 没有非空 key，或 auth 不可读 | 错误卡 + 可编辑面板 | 不存在 |
| `runtime-fatal` | config 与 key 可用，但 dylib/worker/binding/engine/session 失败 | 错误卡 + 可编辑面板 | 不存在或不可用 |
| `config-fatal` | config 不可读、JSON 非法、顶层不是对象、非敏感字段非法 | 错误卡 + 只读面板 | 不存在 |

`config-fatal` 不使用残缺配置做读-改-写。`model-access-get` 仍返回两个绝对路径；`save` / `test` 直接拒绝，`reveal` 可用。

### 2.3 状态发布

所有 `state` 推送都带：

```js
{
  type: 'state',
  phase,                 // 现有会话 phase；启动失败时固定 fatal
  runtimeState,          // 四类之一
  runtimeStale,
  startupIssue: null | { kind, message }
}
```

renderer 用 `runtimeState` 区分不可操作原因，不再用一条不可操作的 `fatalMessage` 代替整个界面。

ready 后回合失败：

- 保留已显示对话；
- main 把 `runtimeState` 置为 `runtime-fatal`；
- 错误卡仍提供配置和重试；
- 不伪造 core 历史，也不自动换 engine。

### 2.4 重建与 stale

保存模型配置成功后：

```text
loadedConfig = 重新从磁盘 loadConfig()
runtimeStale = true
当前 engine 不销毁
```

只有下一次 retry 或 submit 才应用：

1. manager 不存在：重新读 config/key，创建 binding + manager + engine；
2. manager 存在且 idle：`manager.applyReconfigure()`；
3. manager 或 session 有活动 run：返回 `requires-cancel`，不热切换；
4. apply 成功：`runtimeStale = false`；
5. apply 失败：`runtimeState = runtime-fatal`，保留输入和已显示对话。

`runtimeStale` 不持久化。应用退出即丢弃，下次启动按磁盘 config/auth 重新建立运行时。

## 3. 模块设计

### 3.1 `src/config.js`

职责：只解析和写回非敏感配置，不解析 key。

读取：

- `readConfigFile(configPath)` 保持“缺文件返回空对象”；非法 JSON / 非对象继续抛错。
- `api_key` 只在一种情况下合法：

```json
{ "api_key": "${MAKO_API_KEY}" }
```

- `api_key` 缺失合法；明文、其他占位、空字符串、非字符串都使 config 非法。
- 错误信息只描述字段和路径，不包含字段值。
- `loadConfig()` 返回 `{ config, configPath }`，不再返回 `apiKey`，也不再调用 `requireApiKey()`。

写回：

```js
updateModelConfig(configPath, { baseUrl, model })
```

1. 读取原对象；JSON 非法或顶层不是对象时直接失败；
2. 只替换 `base_url` / `model`；
3. 原样保留未知字段、`mcp_servers`、`skill_dir`、`taskdir`、`workspace`、审批设置和既有 `${MAKO_API_KEY}`；
4. 用原子写落盘；
5. 永不新增明文 key 或凭证字段。

`toCoreConfig()` 保持现状：不加 key，只组装 core config。

### 3.2 `src/json-file.js`

现有 `writeJsonAtomic()` 保留为唯一 JSON 原子写入口，增加可选参数：

```js
writeJsonAtomic(file, value, {
  mode,       // 写入临时文件的权限
  fsync,      // 是否对文件 fsync
})
```

auth 使用 `mode: 0o600, fsync: true`。实现顺序：

```text
mkdir parent
→ 写唯一临时文件
→ chmod 0600
→ fsync 文件
→ rename 临时文件到目标
→ fsync 父目录（POSIX）
```

失败时清理临时文件，旧目标文件保持不变。配置写回不需要额外凭证权限，沿用普通原子写。

### 3.3 `src/credentials.js`（新增）

唯一凭证 owner，只被 main 使用；依赖注入 `env`、`authPath`、文件函数，便于单测。

```js
createCredentials({ authPath, env = process.env })

resolve() -> {
  key: string | null,
  source: 'env' | 'auth' | 'missing' | 'unreadable',
}

describe() -> {
  source: 'env' | 'auth' | 'missing' | 'unreadable',
  envPreferred: boolean,
  label: string,
  masked: string | null,
}

save(key) -> { ok: true, saved: true }
           | { ok: true, saved: false, skipped: 'env-preferred' }
           | { ok: false, message: string }
```

解析优先级：

1. `MAKO_API_KEY` trim 后非空：直接返回，不读取 auth；
2. 否则读取 `~/.mako/auth.json`；
3. auth 不存在：`missing`；
4. auth 不可读、JSON 非法、`api_key` 不是非空字符串：`unreadable`；
5. 没有可用 key：`missing`。

`describe()` 的 `label` 由 main 生成给 renderer：

- 环境变量：`来自环境变量 MAKO_API_KEY`；
- auth：`已保存 · sk-***8rlo`；
- 无 key：`未配置`；
- auth 损坏：`授权文件无法读取，请重新保存`。

掩码规则：长度足够时只显示尾 4 位；短 key 只显示 `***`。`describe()` 永不返回完整 key。

`save(key)`：

- key trim 后为空：调用方不调用本方法；
- env 非空：不写 auth，返回 `skipped: 'env-preferred'`；
- 否则写 `{"api_key":"..."}`，权限 `0600`、原子写、fsync；
- auth 原文件损坏时允许被新 key 覆盖；
- 失败只返回不含 key 的错误。

### 3.4 `src/model-access.js`（新增）

面板与保存编排，不依赖 binding/manager。

```js
describeModelAccess({ loaded, configPath, authPath, credentials, configError })

validateFields({ baseUrl, model }) -> { ok, baseUrl?, model?, message? }

saveModelAccess({ loaded, configPath, baseUrl, model, key, credentials })
  -> { ok, savedKey, skippedEnv, applied: false, config, configPath, message, warning? }

testModelAccess({ credentials, baseUrl, model, key, fetchImpl, timeoutMs })
  -> 连接测试结果
```

`describeModelAccess` 返回：

```js
{
  ok: true,
  readOnly: false,
  configPath: '/Users/.../.mako/mako.config.json',
  authPath: '/Users/.../.mako/auth.json',
  baseUrl: '...',
  model: '...',
  envPreferred: false,
  keyStatus: { source, label, masked },
}
```

config fatal 时 `readOnly: true`，`baseUrl` / `model` 返回空字符串，路径仍返回，`configError` 只含安全错误摘要。

字段校验：

- `base_url` trim 后非空；用 `new URL()` 解析；协议只允许 `http:` / `https:`；保存时去掉末尾 `/`；
- `model` trim 后非空；
- 失败不落盘，返回字段级错误，不含 key。

保存顺序固定：

```text
validate
  → updateModelConfig(configPath, { baseUrl, model })
  → 从磁盘重新 loadConfig
  → key 非空且 env 不存在时 credentials.save(key)
  → 返回 savedKey / skippedEnv
```

- config 写失败：不写 auth，返回 `ok:false`；
- config 成功、auth 失败：返回 `ok:true, savedKey:false, warning`；
- env 存在：不写 auth，`savedKey:false, skippedEnv:true`；
- key 为空：不动已有 auth。

本模块不创建 engine，不设置 `runtimeStale`；这两件事由 main 做。保存只落盘，返回的 `applied` 恒为 `false`，不表示运行时已热切换。

### 3.5 `src/model-connection.js`（新增）

唯一测试连接实现，纯 Node，不引入依赖。

```js
normalizeChatCompletionsUrl(baseUrl) -> string

testModelConnection({
  baseUrl,
  model,
  apiKey,
  fetchImpl = globalThis.fetch,
  timeoutMs = 10000,
}) -> {
  ok: boolean,
  status: number | null,
  kind: string,
  message: string,
  durationMs: number,
}
```

请求：

```http
POST /chat/completions
Content-Type: application/json
Authorization: Bearer <key>

{
  "model": "<model>",
  "messages": [{ "role": "user", "content": "ping" }],
  "max_tokens": 1
}
```

- 不含 workspace、TaskMemo、项目内容、工具定义、历史消息；
- URL 已以 `/chat/completions` 结尾时直接使用，否则去尾 `/` 后追加；
- `AbortController` 处理 10 秒超时；
- 响应体最多读取有限长度，最终 `message` 限长 512 字符并脱敏；
- 不解析 provider 文本推断原因。

分类只看 HTTP 状态 / 传输结果：

```text
无 key                         → missing_key
401 / 403                      → auth_failed
404                            → model_not_found
400 / 422                      → unsupported_param
429                            → rate_limited
5xx / DNS / 拒绝连接 / TLS     → endpoint_unreachable
AbortError / 超时              → timeout
其他非 2xx                     → internal
```

### 3.6 key 注入 core

core 的真实 ABI 是：`mako_engine_create()` 从调用进程读 `MAKO_API_KEY`。desktop 不修改 core，只在 main 的同步创建路径外包一层：

```js
function withApiKeyEnv(apiKey, createEngine) {
  const hadPrevious = Object.hasOwn(process.env, 'MAKO_API_KEY');
  const previous = process.env.MAKO_API_KEY;
  try {
    process.env.MAKO_API_KEY = apiKey;
    return createEngine();
  } finally {
    if (hadPrevious) process.env.MAKO_API_KEY = previous;
    else delete process.env.MAKO_API_KEY;
  }
}
```

约束：

- 只在 `binding.engineCreate(configJson)` 的同步调用期间生效；
- 调用返回或抛错都恢复原值；
- key 不进 `config_json`、不进 worker、不进日志；
- Session 通过注入的 `engineCreate` 函数创建 engine，自己不解析 env/auth；
- engine 重建、poisoned 恢复、会话切换都走同一个注入函数。

### 3.7 `src/session.js` / `src/session-manager.js`

只做两处壳侧扩展：

1. `Session` 接受可注入的 `engineCreate`，默认使用 `binding.engineCreate`；所有 engine 创建路径统一调用它。
2. `Session` 新增 `onRunAccepted({ text, hadImages })`：
   - 在 `submit` / `continueTask` 返回 run 后、开始 poll 前调用；
   - 只表示 core 已接受目标，不表示回合成功；
   - `SessionManager` 带上 `sessionId` 转发给 main。

main 只在这个回调里更新最近目标，提交被拒绝不覆盖。

### 3.8 `src/main/index.js`

main 只做编排：

1. 启动状态机；
2. 构造 credentials / model-access，并维护 `loadedConfig`、`runtimeStale`；
3. 构造带 key 注入的 `engineCreate`，创建/重建 `SessionManager`；
4. 注册新增 IPC；
5. 在事件推给 renderer 前脱敏；
6. 维护 `recentGoals` 和 retry 分支。

`mako:submit` 顺序：

```text
ensureRuntimeForSubmit()
  → 若 stale 且 idle，先 apply
  → 若无 manager，按磁盘 config/key 重建
  → 失败：返回 runtimeState / message，不消耗图片 token
  → 成功：take images → startTurn
```

`mako:model-access-retry` 顺序：

```text
config-fatal:
  reload config → 仍失败则返回 config-fatal
  → 继续按 needs-credential / runtime-fatal 分支处理

有活动 run:
  → { ok:false, action:'requires-cancel' }

没有 manager:
  → 读 config/key → 创建 binding + manager → boot

有 manager 且 idle 且 stale:
  → manager.applyReconfigure()

准备完成后:
  recentGoals.get(activeSessionId)
    ├─ 有目标 → startTurn(text, [])；hadImages 时返回/推送“图片需重新附加”
    └─ 无目标 → action:'restarted'
```

retry 不追加用户气泡；`run-started` 只用于 core 自动起队列 run，retry 不走它。

config fatal 时，所有依赖 `loadedConfig` 的 IPC 返回安全失败；不让 renderer 用旧 config 继续操作。

### 3.9 `src/preload/index.js`

只新增五个 invoke：

```js
getModelAccess()
testModelAccess(payload)
saveModelAccess(payload)
retryModelAccess()
revealModelAccess(target)   // 'config' | 'auth'
```

保持：

- 一条 `mako:message` push；
- 一条 `mako:window-theme` send；
- preload 不缓存 key；
- preload 不出现 `MAKO_API_KEY`、`api_key`、`process.env` 或文件系统。

### 3.10 IPC 形状

| channel | 入参 | 返回 |
|---|---|---|
| `mako:model-access-get` | 无 | `{ok, readOnly, configPath, authPath, baseUrl, model, envPreferred, keyStatus, configError?}` |
| `mako:model-access-test` | `{baseUrl, model, key?}` | `{ok, status, kind, message, durationMs}` |
| `mako:model-access-save` | `{baseUrl, model, key?}` | `{ok, savedKey, skippedEnv, applied: false, message, warning?}` |
| `mako:model-access-retry` | 无 | `{ok, action, message?, imagesDropped?}` |
| `mako:model-access-reveal` | `'config' \| 'auth'` | `{ok, message?}` |

`reveal` 只接受枚举值；main 用 `shell.showItemInFolder()`，文件不存在时打开其父目录。不接受 renderer 传任意路径。

## 4. renderer

### 4.1 组件

- `ModelAccessPanel.jsx`：模型接入表单、key 输入、状态、测试、保存、取消、路径展示。
- `StartupIssue.jsx`：启动错误卡，复用错误动作区。
- `ErrorActions.jsx`：配置模型接入 / 重试两个固定动作。
- 扩展现有 `EventItem` 的 `error` 与 `result` 分支，显示 K5 reason 和旧 core 降级提示。

### 4.2 面板状态

```text
open
baseUrl / model
key                      只在本组件 useState
showKey                  控制密码显隐，默认 false
view                     getModelAccess 返回的只读状态
testResult
fieldError / saveResult
pendingAction            test | save | retry
```

约束：

- key 不进入 App reducer、localStorage、sessionStorage、聊天记录、URL；
- 保存成功后清空 key；
- `envPreferred` 时 key 输入禁用，提示保存不会覆盖外部环境变量；
- `readOnly` 时 base_url / model / key / test / save 全部禁用，只保留取消和路径定位；
- 面板关闭或组件卸载即丢弃 key。

### 4.3 启动错误卡

`App` 不再用单独的 `#fatal-panel` 截断整个聊天区。`phase === 'fatal'` 时仍在 `.chat-column` 内显示：

```text
标题：模型接入不可用 / 需要配置模型接入 / 配置无法读取
原因：startupIssue.message
动作：[配置模型接入] [重试]
```

- `needs-credential`、`runtime-fatal`：配置主按钮，重试次按钮；
- `config-fatal`：面板可打开但只读，提示先修复文件；重试重新加载配置；
- 已显示对话保留；
- Composer 禁用。

### 4.4 错误卡动作

`Event::Error`：

```text
错误
<core.message 原始文本，第一信息>
原因：<reason 中文标签>  HTTP <status>
[配置模型接入] [重试]
```

主次规则：

- `missing_key` / `auth_failed` / `endpoint_unreachable` / `model_not_found` / `unsupported_param`：配置主、重试次；
- 其他未知 / 非接入 reason：重试主、配置次；
- `retryable === false`：重试禁用；
- `retryable` 缺失：允许重试；
- 未知 reason：原样显示枚举字符串，不猜；
- 旧 core 没有 K5：只显示原始 message，加固定提示“core 版本过旧，缺少结构化错误原因”，不生成 reason，不伪造 HTTP 状态；
- 无 reason 的旧 core 按“其他”处理：重试主、配置次。

`ActionResult` 失败：

- 读取 `event.error_reason` 显示中文标签；
- 没有该字段时只显示原 summary 和旧 core 提示；
- 工具执行失败不是模型接入终态错误卡，不强行放“重试整个回合”按钮。

### 4.5 保存 / 测试 / 重试反馈

- 测试连接：显示 HTTP 状态、分类、耗时、脱敏摘要；失败不阻止保存。
- 保存：
  - 成功：`已保存，将在重试或下次发送时生效`；
  - `savedKey:false, skippedEnv:true`：`配置已保存；当前使用环境变量密钥`；
  - `savedKey:false` 且 auth 失败：`配置已保存，但密钥未保存`；
  - 失败：面板内显示字段或写入错误，保留输入。
- 重试：
  - `requires-cancel`：提示先停止当前回合；
  - `restarted`：只提示运行时已重建；
  - `submitted`：不追加第二个用户气泡；`imagesDropped` 时提示“图片需重新附加”；
  - 失败：错误卡保留，可再次重试。

## 5. 错误与脱敏

### 5.1 core 事实

只读以下字段：

```text
Event::Error:
  message
  reason
  retryable
  http_status

Event::ActionResult:
  summary
  is_error
  error_reason
```

reason 合法枚举按 requirements R6.2。壳不根据 `message` / `summary` 文本正则推断。

### 5.2 脱敏

脱敏的唯一实现是 `src/redaction.js` 的纯函数，main 在以下内容发给 renderer 前统一调用：

- core error message；
- action result summary（仅错误结果）；
- notice / 连接测试 message；
- 启动异常 message。

脱敏至少覆盖：

- 当前解析出的完整 key；
- `Authorization: ...` 的值；
- `Bearer <token>` 片段。

日志只记录状态、事件类型、状态码、路径和耗时；不记录请求头、key、auth 文件内容。

## 6. 配置与凭证示例

config：

```json
{
  "base_url": "http://127.0.0.1:1234/v1",
  "model": "fake",
  "api_key": "${MAKO_API_KEY}",
  "workspace": "~/mako-workspace",
  "approval_mode": "on-request",
  "mcp_servers": []
}
```

占位符只说明 key 来自环境；shell 不从 config 取值。

auth：

```json
{
  "api_key": "sk-..."
}
```

- 固定路径 `~/.mako/auth.json`；
- 权限 `0600`；
- 明文可由用户直接编辑；
- 不进入 config、不进入 sessions.json、不进入 renderer。

## 7. 测试设计

### 7.1 单元

- `test/config.test.js`
  - 缺 config 默认值；
  - `${MAKO_API_KEY}` 合法；
  - 明文 / 其他占位 / 空 `api_key` 非法且错误不泄露值；
  - `loadConfig` 不要求 key；
  - `updateModelConfig` 只改两个字段、保留未知字段、非法输入不写、临时文件清理。

- `test/credentials.test.js`
  - `env > auth > missing`；
  - env 存在不读 / 不写 auth；
  - auth 缺失 / JSON 损坏 / 空 key；
  - 掩码与错误信息不含完整 key；
  - 新建、覆盖后 `0600`；
  - 写入失败保留旧文件；
  - 临时文件不放宽权限。

- `test/model-access.test.js`
  - 路径、只读视图、字段校验；
  - 保存顺序：config 失败不写 auth；
  - auth 失败返回 `ok:true, savedKey:false`；
  - env 存在 `skippedEnv`；
  - config 重读；
  - config fatal 拒绝保存。

- `test/model-connection.test.js`
  - URL 规范化；
  - 最小请求头 / 请求体；
  - 无 key 不发 fetch；
  - 401/403、404、400/422、429、5xx、超时、连接拒绝；
  - 响应截断 512、脱敏；
  - 不包含 workspace / TaskMemo / 历史。

- `test/redaction.test.js`
  - 完整 key、`Authorization`、`Bearer` 片段；
  - 多条 / 多次出现；
  - 不误伤普通文本。

- `test/renderer-state.test.js`
  - error / result K5 字段进入 reducer；
  - 旧 core 降级提示；
  - `retryable:false` 禁用重试；
  - 主次动作选择；
  - retry 不追加用户气泡；
  - startup issue 与 `runtimeState`。

- `test/architecture.test.js`
  - preload channel 清单同步；
  - renderer / preload 无 env、文件系统、FFI、`safeStorage`；
  - renderer / preload 无完整 key 处理；
  - main 是 credentials / engineCreate / 连接测试唯一 owner；
  - `api_key` 只出现在 main / config / auth 相关模块。

### 7.2 集成

新增 `test/onboarding-integration.test.js`，真实 dylib + 本地 fake OpenAI endpoint：

1. 空 env、空 auth 启动：`needs-credential`，不创建 engine；
2. 写回临时 config 的 base_url/model，写 auth fake key；
3. `engine_create` 期间能读到注入的 `MAKO_API_KEY`，返回后恢复原值；
4. 提交一轮，收到 `text` / `done`；
5. 运行中保存：engine 不销毁，save 返回 `applied:false`；
6. idle 后 retry：重建 engine，最近目标只由 main 重放；
7. 含图片目标重试只重放文字；
8. auth 写失败：config 保留，`savedKey:false`；
9. 旧 dylib 无 K5：只走降级展示；
10. fixture 带 K5：reason/retryable/http_status/error_reason 原样进入展示层；
11. 测试连接请求最小、无 workspace、无 TaskMemo。

`npm run test:integration` 同时跑现有 `integration.test.js` 和新增文件。

### 7.3 实机证据

新增 `test/electron-evidence-onboarding.js` 和 `npm run evidence:onboarding`：

1. 真实 Electron + 生产 renderer/preload + 真实 libmako_core；
2. 无 key 启动，截 `needs-credential` 错误卡；
3. 打开面板，填写本地 fake endpoint/model/fake key；
4. 点测试连接，截请求最小化与结果；
5. 保存，关闭面板，点重试；
6. core 真实跑一轮，截文本 / 结果 / 完成；
7. 日志只包含事件类型、HTTP 状态、URL、耗时；
8. 证据只用固定 fake key，注明本地 fake endpoint，不冒充真实 provider。

证据输出到 `docs/交换区-不提交/`。

## 8. 失败与回滚

| 场景 | 行为 |
|---|---|
| config 不可读 / 非法 | `config-fatal`；窗口和路径可用；面板只读；不写回 |
| 缺 key / auth 不可读 | `needs-credential`；不创建 engine；面板可保存 |
| dylib/worker/engine 创建失败 | `runtime-fatal`；不阻断面板；retry 重试创建 |
| config 写失败 | 原 config 不变；不写 auth；面板保留输入 |
| auth 写失败 | 保留已写 config；返回 `savedKey:false`；不回滚，不写明文补偿 |
| 运行中保存 | 只落盘和置 stale；不销毁 engine；retry 返回 `requires-cancel` |
| 重建失败 | `runtime-fatal`；保留对话与面板输入 |
| 测试连接失败 | 不阻止保存；面板显示“未通过连接测试” |
| K5 缺失 | 只展示原始文本 + 旧 core 固定提示；不推断 reason |

## 9. 明确不做

- 不改 core / C ABI / Host Protocol / 事件 schema；
- 不做 OAuth、账号、模型列表、供应商适配层；
- 不做系统钥匙串、加密凭证库、第二凭证文件；
- 不做运行中热切换；
- 不做历史回放、多引擎并行、多窗口；
- 不新增 npm 依赖；
- 不把连接测试做成 core 接口。

## 10. 待总架构裁决

- **D1 K5 节奏**：当前 core 的 `Event::Error` 只有 `message`，`ActionResult` 没有 `error_reason`。本设计按“K5 有则展示、旧 dylib 降级”编写；是否允许先按降级口径验收，还是等 K5 落地后放行实现。
- **D2 key 输入例外**：renderer 仅在 `ModelAccessPanel` 本地 `useState` 短暂持有本次输入 key，用于测试/保存；不持久化、不进 reducer、不进聊天记录。请确认可接受。
- **D3 连接测试归属**：main 直接发最小 OpenAI 兼容请求，不经 core。请确认属于壳侧配置辅助能力。
- **D4 进程 env 注入接缝**：真实 ABI 是 `engine_create` 从调用进程读 `MAKO_API_KEY`。记为 C ABI dogfood 反馈：单宿主单 key 可用，多 engine/多凭证并行会成为宿主接缝问题；本轮不修改 core。

## 11. 自 review（设计阶段）

- 单一 config owner，单一 credentials owner，单一 runtime owner；
- 没把“连接测试”和 core 错误分类混成一套；
- 没有文本推断 reason；
- 没有把 key 放进 config、worker、renderer 持久状态或日志；
- 保存不立即销毁 engine，运行中不热切换；
- 最近目标只在 main，且只在 core 接受提交后记录；
- 没有新增依赖、没有改 core、没有扩展产品范围；
- `safeStorage` 旧方案已从本 spec 撤回。
