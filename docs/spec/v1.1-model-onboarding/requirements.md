# mako-desktop V1.1 · 模型接入配置闭环 — Requirements

> 状态：**待总架构审核放行**。
> 上位依据：`xt-line/docs/工程准则.md`；`mako-kit/docs/arch/mako-core架构决策-v1.md`；`mako-core/include/mako_core.h`。
> 前置：V1 已完成 desktop ↔ core v8 的真实闭环，本轮不重做 V1，也不扩展 core 能力。
>
> 后续裁决：本文早期的共享 `~/.mako` 与明文 `auth.json` 方案已废止。现行实现以本应用 `app.getPath('userData')/mako.config.json` 和 `credentials.enc.json` 为唯一持久化边界；详见 `../model-connections-mvp.md` 的“宿主隔离与兼容边界”。

## 0. 一句话

把“启动缺 key”或“模型调用失败”变成用户能自己走完的闭环：**打开模型接入配置 → 填地址/模型/key → 测试连接 → 保存 → 重试 → core 真实跑一轮**。

### 0.1 目标链路

```text
错误卡 / needs-credential
  → 配置模型接入
  → base_url + model + key
  → 测试连接
  → 保存 config + auth.json
  → 重试
  → 新建或重建 engine
  → core 真实跑一轮
```

### 0.2 边界

- 全在 desktop 壳侧：main / preload / React renderer / 测试 / 证据。
- 不改 `mako-core`、C ABI、事件 schema、Host Protocol。
- 不新增 npm 依赖；不引入系统钥匙串、`safeStorage`、credential store 或第二凭证文件。
- 不扩展 core 的能力；测试连接是 main 的配置辅助能力，不经过 core。

### 0.3 已定架构口径

1. 非敏感配置固定为 `~/.mako/mako.config.json`。
2. config 只允许 `api_key: "${MAKO_API_KEY}"` 这一种占位；明文 key、其他占位、其他 `api_key` 值都按配置非法处理。
3. 占位展开为空是正常业务状态，不得变成配置 fatal；运行时进入 `needs-credential`。
4. 凭证固定为 `~/.mako/auth.json`，格式 `{"api_key":"sk-..."}`，明文、权限 `0600`、原子写、可由用户直接编辑。
5. 运行时 key 优先级固定为：`MAKO_API_KEY` 环境变量 > `auth.json` > 空。
6. main 在 `engine_create` 的同步短路径内临时注入 `process.env.MAKO_API_KEY`，调用后 `finally` 恢复原值；worker 不参与模型认证。
7. key 不进 config、renderer 持久状态、preload、聊天记录、日志、事件、截图或 IPC 返回值。
8. 保存配置只标记 runtime 过期，不立即销毁 idle engine；下一次重试或下一次提交才重建。
9. 运行中保存不热切换当前 engine。
10. 重试只由 main 重放最近一次已被 core 接受的目标，不在 renderer 另存一份重试事实。
11. 错误展示只消费 core 的 K5 结构化字段，不根据错误文本猜原因。
12. config fatal 与运行时不健康分离：配置不可读/非法时面板只读；缺 key 或引擎创建失败时配置仍可操作。
13. 不使用第二套配置协议；保存仍走 `config.js` 与 `writeJsonAtomic` 的单一路径。

### 0.4 待总架构裁决

- **D1：K5 落地节奏。** 当前 `mako-core` checkout 的 `Event::Error` 仍只有 `message`，`ActionResult` 没有 `error_reason`，头文件也没有 `reason/retryable/http_status`。本 spec 按“K5 有则完整展示，旧 dylib 缺失则降级”编写；请确认是否允许先按降级口径验收，还是等 core owner 落 K5 后再放行实现。
- **D2：renderer 一次性 key 输入例外。** 用户只能在 `ModelAccessPanel` 的本地输入状态中短暂持有 key，用于本次测试或保存；不写 localStorage/sessionStorage，不进入 reducer、聊天记录或任何持久状态。请确认该例外可接受。
- **D3：测试连接归属。** `测试连接` 由 main 直接发最小 OpenAI 兼容请求，不创建 engine、不经过 core；它只验证地址/模型/key 是否能连通。请确认这是壳侧配置辅助能力。
- **D4：`engine_create` 的进程环境注入。** 真实 ABI 是 core 在调用进程读 `MAKO_API_KEY`，不是“向 worker 子进程注入 key”。本 spec 在 main 的同步短路径临时设置/恢复环境变量；请把该接缝记为 C ABI dogfood 反馈，不由 desktop 改 core。

## 1. 启动状态与运行时生命周期

### R1.1 窗口先活，运行时后建

应用启动顺序 SHALL 为：

1. 注册 IPC、创建窗口；
2. 读取 config；
3. 解析 key；
4. 仅在配置可解析且有可用 key 时创建 binding / manager / active engine。

配置读取失败或缺少 key 时，窗口与模型接入面板仍可用，不得先退出或只显示不可操作的 fatal 文本。

### R1.2 四类启动状态

main SHALL 向 renderer 暴露且只暴露以下四类运行时状态：

- `ready`：config 可解析，key 可用，active engine 已创建。
- `needs-credential`：config 可解析，但 env/auth 都没有非空 key，或 `auth.json` 无法读取/解析。
- `runtime-fatal`：config 与 key 可用，但 dylib、worker、binding、engine 或当前会话创建失败。
- `config-fatal`：config 不可读、JSON 非法、顶层不是对象，或非敏感字段非法。

`needs-credential` 不是 config fatal；`runtime-fatal` 不是 config fatal；`config-fatal` 时不得用残缺配置做读-改-写。

### R1.3 状态与 UI

- `needs-credential`、`runtime-fatal`、`config-fatal` SHALL 在对话区显示可操作的启动错误卡，不另写第二套错误交互。
- `needs-credential` 与 `runtime-fatal` 的配置面板可编辑、可测试、可保存。
- `config-fatal` 的面板只读，保存/测试禁用，提示先修复配置文件；仍显示 config/auth 绝对路径并允许在 Finder 中定位。
- `ready` 后失败则回到 `runtime-fatal`，保留已显示对话内容，不伪造 core 历史。

### R1.4 重建触发

- 保存成功只置 `runtimeStale = true`，不立即销毁当前 engine。
- 下一次 `retry` 或下一次 `submit` 在应用新配置前，先完成重建。
- 运行中保存不得中断当前回合并热切换；提示“当前回合不会被热切换”。
- 运行中点击重试 SHALL 返回 `requires-cancel`，不得重复提交。

## 2. 模型接入配置面板

### R2.1 入口

所有终态错误卡 SHALL 提供：

- `配置模型接入`
- `重试`

启动错误使用同一动作区。`missing_key`、`auth_failed`、`endpoint_unreachable`、`model_not_found`、`unsupported_param` 以配置为主按钮；其余 reason 以重试为主按钮。`retryable === false` 时禁用重试。

### R2.2 字段

面板 SHALL 显示并编辑：

- `base_url`：文本输入；
- `model`：文本输入；
- key：密码输入，只用于本次测试/保存，不回显已有 key；
- key 状态：来源、掩码或错误摘要；
- `测试连接`；
- `保存`；
- `取消`。

面板 SHALL 显示两份配置的绝对路径：

- config 文件；
- auth 文件。

每份路径提供“在 Finder 中显示”。IPC 只接受枚举值 `config | auth`，不接受任意路径。文件不存在时打开其所在目录。

### R2.3 key 状态

key 状态 SHALL 只显示安全摘要：

- `来自环境变量 MAKO_API_KEY`
- `已保存 · sk-***8rlo`（只显示尾 4 位；短 key 显示 `***`）
- `未配置`
- `授权文件无法读取，请重新保存`

环境变量存在时：

- key 输入框禁用；
- 保存 key 的操作不写 `auth.json`；
- 明确提示当前使用环境变量，用户保存的外部环境变量不会被覆盖；
- `base_url` / `model` 仍可保存。

### R2.4 保存

保存顺序固定为：**校验 → 写 config → 写 auth**。

- config 校验或写入失败：返回 `ok:false`，不写 auth，面板保留输入。
- config 成功、auth 失败：返回 `ok:true, savedKey:false`，提示“配置已保存，但密钥未保存”。
- 两者成功：返回 `ok:true, savedKey:true`，提示“已保存，将在重试或下次发送时生效”。
- key 输入为空：不改已有 auth；只保存 config。
- 环境变量存在：不写 auth，`savedKey:false`。
- 保存只落盘，返回的 `applied` 恒为 `false`；运行时不热切换。
- 日志、notice、IPC 返回值不得包含完整 key。

### R2.5 字段校验

- `base_url` 非空，必须是 `http://` 或 `https://` URL；去掉末尾 `/` 后保存；不做供应商路径猜测。
- `model` 非空。
- 非法输入不落盘，错误显示在面板内。

## 3. config 文件

### R3.1 读取

- `~/.mako/mako.config.json` 不存在时按空对象加载，继续使用既有默认值。
- 只允许 `api_key` 字段为精确字符串 `${MAKO_API_KEY}`；该字段只作说明，不提供 key。
- `api_key` 为明文、其他占位或空字符串时，config 视为非法。
- 非法 config 进入 `config-fatal`，`configPath` 仍返回绝对路径。

### R3.2 写回

- 仅更新 `base_url` / `model`。
- 读-改-写 SHALL 保留所有未知字段、`mcp_servers`、`skill_dir`、`taskdir`、`workspace`、审批设置与既有 `${MAKO_API_KEY}` 占位。
- 使用临时文件 + rename 原子写；失败不破坏原文件。
- config 中永不新增明文 key 或其他凭证字段。
- 保存成功后 main 从磁盘重读 config，保证后续 engine 拿到同一份内容。

## 4. auth.json

### R4.1 格式与权限

- 路径固定为 `~/.mako/auth.json`。
- 内容固定为 JSON 对象 `{"api_key":"sk-..."}`；只读取非空 `api_key` 字符串。
- 新建与更新均使用原子写；临时文件与最终文件权限为 `0600`；写入后执行文件 `fsync`。
- 文件内容可被用户直接编辑；不使用加密层。

### R4.2 优先级与异常

- 非空 `MAKO_API_KEY`（trim 后）优先，存在时不读取 auth 作为运行时 key。
- 否则使用 auth 中非空 key。
- auth 文件不存在：`missing`。
- auth 不可读、JSON 非法或字段非法：`unreadable`，不是 config fatal；进入 `needs-credential`，允许用户重新保存覆盖。
- auth 中的 key 不进入 renderer 持久状态、preload、日志、事件、聊天记录、截图或 IPC 返回值。

### R4.3 engine 注入

- main 只在调用 `engine_create` / `engine_load` 的同步短路径内把解析出的 key 临时写入当前进程的 `MAKO_API_KEY`。
- 调用结束必须在 `finally` 中恢复原值；原本不存在时删除该环境变量。
- `config_json` 永不包含 key。
- worker 不接收 key；不能宣称 key 注入了 worker。

## 5. 测试连接

### R5.1 请求

- 由 main 发起，不经过 core，不创建 engine，不写文件。
- URL：`base_url` 已以 `/chat/completions` 结尾则直接使用；否则去掉末尾 `/` 后追加 `/chat/completions`。
- 请求为最小 OpenAI 兼容请求：`POST`、`Content-Type: application/json`、`Authorization: Bearer <key>`，body 至少包含 `model`、`messages:[{role:"user",content:"ping"}]`、`max_tokens:1`。
- 不携带 workspace、TaskMemo、项目代码、工具定义或历史消息。
- 超时 10 秒。

### R5.2 key 选择

依次使用：

1. 面板本次输入 key；
2. 环境变量 `MAKO_API_KEY`；
3. `auth.json`。

没有任何 key 时不发请求，返回 `missing_key`。

### R5.3 结果

- 只返回 `{ok, status, kind, message, durationMs}`。
- `status` 为 HTTP 状态码或 `null`。
- `message` 限长 512 字符并脱敏。
- 响应 body 只读取有限长度，不把 provider 原始敏感内容、请求头或完整 key返回给 renderer。
- 连接测试失败不阻止保存非敏感配置；面板提示“未通过连接测试”。
- 测试分类只看 HTTP 状态或传输结果，不根据响应文本猜原因：
  - 无 key → `missing_key`
  - 401/403 → `auth_failed`
  - 404 → `model_not_found`
  - 400/422 → `unsupported_param`
  - 429 → `rate_limited`
  - 5xx / DNS / 连接拒绝 / TLS → `endpoint_unreachable`
  - 超时 → `timeout`
  - 其他 → `internal`

## 6. core 错误展示

### R6.1 只消费结构化字段

- `Event::Error` 只按 `reason`、`retryable`、`http_status` 展示。
- `ActionResult` 的失败原因只按 `error_reason` 展示。
- 壳不得根据 `message` / `summary` 文本推断 reason，不得复制 core 的错误分类正则。

### R6.2 K5 reason

reason 枚举固定为：

```text
missing_key
auth_failed
rate_limited
endpoint_unreachable
model_not_found
unsupported_param
context_length_exceeded
cancelled
timeout
worker_missing
tool_failed
internal
```

error 卡 SHALL 显示 reason 的中文标签、原始 message（第一信息）、可选的 HTTP status。未知 reason 原样显示字符串，不猜。

### R6.3 旧 dylib 降级

当前 dylib 尚无 K5 字段时：

- 只显示 core 原始 `message`（ActionResult 显示 `summary`）；
- 显示“core 版本过旧，缺少结构化错误原因”；
- 不猜测 reason，不伪造 HTTP 状态；
- `retryable` 缺失时允许重试，只有明确 `retryable === false` 才禁用。

## 7. 重试

### R7.1 最近目标

- main 按 session id 保存最近一次**已被 core 接受**的目标：`{text, hadImages}`。
- 只有 `mako_submit` / `mako_continue_task` 成功返回 run 后才记录；提交被拒绝不覆盖。
- renderer 不保存重试事实，不向 main 传入重新构造的历史或文本。
- 最近目标不进入 config、auth、日志或聊天记录持久化。

### R7.2 分支

- `config-fatal`：重新读 config；仍失败则保持只读错误卡。
- `needs-credential` / `runtime-fatal` 且无 manager：重新解析 config/key，创建 binding/manager，再按是否有最近目标决定是否提交。
- `ready` 且 idle、`runtimeStale`：用新配置重建当前 engine，再按最近目标决定是否重放。
- 运行中或正在取消：返回 `requires-cancel`，不重复提交。
- 没有最近目标：只重建运行时，返回 `restarted`，不伪造用户消息。
- 最近目标包含图片：只重放文字，返回 `imagesDropped:true`，提示“图片需重新附加”；不得复用旧图片 token。

### R7.3 UI 契约

- 重试不得追加第二条相同用户气泡；保留原对话。
- 重建后提示“新配置已在新 engine 生效，core 不重放历史”，不得伪造成历史已恢复。
- 重试提交仍由 core 根据 `task_status` 决定 submit / continue，壳不自行拼上下文。

## 8. 安全与隐私

1. renderer/preload 不出现文件系统、C ABI、`process.env`、系统钥匙串或持久化 key 的能力。
2. renderer 只在密码输入组件的本地瞬时状态持有用户刚输入的 key；不得进入 reducer、localStorage、sessionStorage、聊天记录或 URL。
3. preload 只透传本次调用的字段，不缓存 key。
4. main 是 config、auth、env、连接测试与 FFI 的唯一 owner。
5. 日志、notice、事件、错误信息、证据与交换区不得出现真实 key；证据只允许固定 fake key。
6. 向 renderer 发送 core 错误前，main 必须剥离当前 key、`Authorization` 值与 `Bearer ...` 片段。
7. 连接测试请求不携带项目内容。
8. config、auth 路径展示只返回 main 计算出的绝对路径；Finder 打开只接受 `config | auth` 枚举。

## 9. 验收

### 9.1 单元测试

- config：缺文件默认值、占位合法、明文/其他占位/空 `api_key` 拒绝、错误不泄露值、缺 key 可正常 load。
- config 写回：只改两个字段、保留未知字段、非法输入不写、原子临时文件清理。
- credentials：`env > auth > empty`；env 存在不读/不写 auth；auth 缺失/损坏状态；保存 key 不覆盖外部环境变量。
- auth 权限：新建与更新后 `0600`；临时文件不放宽权限；写入失败不破坏旧文件。
- 保存顺序：config 失败不写 auth；auth 失败保留已写 config 并返回 `savedKey:false`。
- 测试连接：URL 拼接、最小请求、无 key 不发请求、超时、401/403、404、429、5xx、响应脱敏与 512 字符上限。
- core 错误：12 个 reason 的标签；`retryable=false` 禁用重试；缺失 K5 的旧 dylib 降级；不从 message 猜 reason。
- renderer：错误卡动作、主次按钮、面板字段、路径展示、key 状态、保存/测试反馈、config-fatal 只读、运行中重试提示。
- runtime：缺 key 不创建 engine；`runtime-fatal` 不阻止保存；保存只置 stale；运行中不重建；下一次 submit/retry 才应用。
- 重试：只使用 main 的最近目标；提交被拒不覆盖；图片只重放文字；不重复追加用户气泡。
- 架构：preload channel 清单同步；renderer/preload 无 C ABI/env/文件系统；main 仍是 key 与 FFI 的唯一 owner。

### 9.2 集成测试

- 使用真实 `libmako_core.dylib` 与本地 fake OpenAI-compatible server。
- 无 key → `needs-credential`，不创建 engine。
- 保存 config + auth 后，以 `0600` 写入并恢复正确 key；重建 engine；提交一轮得到真实文本/结果。
- 运行中保存不销毁当前 engine；回合结束后 retry/submit 才用新配置。
- 保存 config 后 auth 写失败：config 仍保留，runtime 不假装已就绪。
- K5 缺失的当前 dylib 只走降级展示；有 K5 的 fixture 走结构化展示。

### 9.3 实机证据

- `npm run evidence:onboarding` 在真实 Electron 中生成：缺 key 错误卡、配置面板、测试连接结果、重试后 core 真实一轮的截图与日志。
- 证据使用固定 fake key 与本地 fake endpoint，不冒充真实 provider。
- 最终跑绿：`npm run test:unit`、`npm run test:integration`、`npm run build`、`npm run evidence:v1`、`npm run evidence:onboarding`。
- 每个里程碑本地 commit；最终只 commit，严禁 push。

## 10. 非目标

- 不改 core、C ABI、Host Protocol、事件 schema。
- 不做 OAuth、账号体系、模型列表拉取、多供应商适配层。
- 不做系统钥匙串、加密凭证库、第二个凭证文件。
- 不做多窗口、多 engine 并行、历史回放。
- 不把测试连接做成 core 的模型探测接口。
- 不把运行中保存做成热切换。
