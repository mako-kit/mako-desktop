# mako-desktop 多模型连接与 Composer 切换 MVP

> 状态：架构审核通过，实施中。本文是单文件实施规格；只约束 `mako-desktop`，不修改 `mako-core`。C ABI 以 `mako-core` 提交 `845ba76` 的 27-function `include/mako_core.h` 为准。

## 1. 结论与范围

本轮把现有单套 `base_url + model + auth.json` 升级为一个 OpenAI-compatible 网关下的多个模型 profile 和安全凭证引用，并在 Composer 提供紧凑的模型与推理强度选择。全局“当前 profile”只决定新聊天会话默认值；每个会话保存自己的解析快照，恢复时不得因全局设置或 profile 后来被编辑而静默漂移。

首版必须形成以下闭环：

1. 设置菜单始终有“模型连接”入口，应用正常运行时也可进入；
2. 用户可创建、编辑、删除模型 profile，并让同一网关的 profile 显式共享一份 key；key 只在受控连接编辑器内按引用解密回填，普通状态与会话数据永不携带；
3. 用户主动点击后，main 只用 `GET {resolved_gateway_base}/models` 获取模型列表，列表可选、手输始终可用，失败不阻止手工配置或聊天；
4. Composer 可选择当前会话的聊天 profile；只有 profile 明确声明支持时才显示 `自动 / 低 / 中 / 高`，活动回合中不热切换；图像和 3D profile 在宿主产物链接入前只显示“待接入”；
5. 会话保存并展示实际使用的连接、模型、推理强度快照；
6. 连接变化需要重建 engine 时，先让活动回合和既有队列结束或由用户停止；模型/推理变化只作用于下一条新消息，绝不修改正在运行的 run。

本 spec 不新增 npm 依赖，凭证只使用 Electron 内建 `safeStorage` 或宿主环境变量，不发送真实付费请求，不新增聊天记录系统，不修改 core，也不把尚未提交的 per-run 能力包装成已支持。

## 2. 当前事实与复用边界

现有实现继续复用：

- `config.js` 对 URL/model 的校验、未知字段保留和 JSON 原子写；
- `credentials.js` 的环境变量优先、受控编辑回填和统一脱敏边界；现有明文 auth 文件方案必须替换，不能复用为新存储；
- Electron main 独占文件、网络、凭证和 C ABI，preload 只暴露窄 IPC，renderer 不接触文件系统或 engine 句柄；
- `SessionManager` 的单活动 Session、busy 时禁止切换、idle 后安全重建和 host tools 重注册；
- 现有错误卡、notice、SessionPanel、Composer、设置弹层及 light/dark 视觉语言。

必须明确替换或扩展的现状：

- `mako.config.json` 目前只有一套全局 `base_url/model`；
- `auth.json` 目前只有一个 `{api_key}`；
- `RuntimeController.engineCreate()` 仍通过临时修改进程环境注入全局凭证；多连接实现禁止沿用该路径；
- 已提交的 27-function C ABI 提供显式 key create/load 与带 options 的 submit/continue；key/base URL 按 engine 隔离，model/reasoning 按新 run 冻结；
- 现有“测试连接”会 POST `chat/completions`，不得被模型列表刷新复用；
- `sessions.json` 没有连接、模型或推理强度快照，core 也不提供历史对话回放。

## 3. 数据模型与迁移

### 3.1 非敏感网关与模型 profile 元数据

连接存放在本宿主的 `app.getPath('userData')/mako.config.json`。当前应用身份保持 `mako-desktop`，因此 macOS 默认绝对路径为 `/Users/<user>/Library/Application Support/mako-desktop/mako.config.json`。Mako Desktop 不读写共享 `~/.mako/mako.config.json`，也绝不读写 Maker 的 `/Users/<user>/Library/Preferences/Cavo/Cavo Studio/mako.config.json`。新字段如下；示例值只表达形状，不冻结具体 ID 生成实现：

```json
{
  "model_connections_version": 1,
  "model_connections": [
    {
      "id": "8d13a3d8-1bb8-49fa-b7f9-e2f5d27266c8",
      "name": "OpenAI",
      "base_url": "https://api.openai.com/v1",
      "model": "gpt-example",
      "credential_ref": "connection:8d13a3d8-1bb8-49fa-b7f9-e2f5d27266c8",
      "kind": "chat",
      "image_input": false,
      "tool_support": true,
      "reasoning_effort_support": "unknown"
    }
  ],
  "current_model_connection_id": "8d13a3d8-1bb8-49fa-b7f9-e2f5d27266c8"
}
```

规则：

- `id` 是稳定、不透明的 UUID；名称不是主键，重命名不改变 ID 或 credential reference；
- `name` trim 后非空，首版按 Unicode case-fold 后唯一，避免菜单中出现不可区分的同名项；
- `base_url` 必须是 `http` 或 `https`，拒绝 userinfo、query、fragment，保留用户给出的 path，只移除末尾 `/`；本地 OpenAI-compatible 服务仍可使用 `http`；
- 网关根地址或自定义前缀未以 `/v1` 结尾时补一个 `/v1`，已有 `/v1` 不重复；例如 bare host、`/openai`、`/openai/v1` 分别解析为 `/v1`、`/openai/v1`、`/openai/v1`；不探测路由，也不移除 `/openai` 等自定义前缀；
- 若输入已以 `/chat/completions` 结尾，则视为完整生成 endpoint 并保持精确地址；模型目录使用其同级 `/models`。其它 gateway base 的聊天与目录地址分别追加 `/chat/completions` 和 `/models`；
- `model` trim 后非空；从列表选择和手工输入最终都写同一个字符串字段；
- 每项是一个模型 profile，`kind` 只允许 `chat/image/3d`；`image_input` 与 `tool_support` 是 profile 明确声明的能力，分别独立于文生图和 3D 生成，不能从 model ID 或 `/models` 返回值猜测；旧配置缺字段时只迁移为 `kind=chat`，不凭品牌补能力；
- 同一 OpenAI 兼容网关的多个 profile 可以显式共享 `credential_ref`。引用只允许指向同一配置中已存在的 `connection:<id>`，且共享项的规范化 `base_url` 必须相同；跨 endpoint 复用直接拒绝；
- `credential_ref` 必须直接指向拥有自己凭据的 profile，不允许引用链；删除普通共享 profile 不删除仍被其它 profile 引用的密文；凭据 owner 仍被引用时不得删除或改成复用其它 owner，owner 修改 Base URL 时同一引用下的 profile 一起更新，避免悬空引用与 key 外发；
- 至少保留一条连接；删除当前连接前必须先把另一条设为当前；
- 一次读-改-写只修改上述字段，保留 config 的所有未知字段和既有能力配置；
- 一旦 `model_connections_version` 存在，named connections 是 desktop 的唯一模型配置事实源，旧 `base_url/model` 仅保留以便人工回退，不再双写或参与解析。

“当前连接”是**新聊天会话默认值**，不是全局热切换开关，只允许 `kind=chat`。设置中的“设为当前”不得改变、重建或迁移任何已有会话。

### 3.2 会话快照

`sessions.json` 版本升级，每条 session 增加 desktop 自己拥有的 `modelSnapshot`：

```json
{
  "connectionId": "8d13a3d8-1bb8-49fa-b7f9-e2f5d27266c8",
  "connectionName": "OpenAI",
  "baseUrl": "https://api.openai.com/v1",
  "model": "gpt-example",
  "credentialRef": "connection:8d13a3d8-1bb8-49fa-b7f9-e2f5d27266c8",
  "kind": "chat",
  "imageInput": false,
  "toolSupport": true,
  "requestedReasoningEffort": "auto",
  "effectiveReasoningEffort": "auto",
  "reasoningStatus": "omitted"
}
```

快照同时保存关联 ID 和解析值，目的不同：ID 用于找到凭证和判断连接是否仍存在；`connectionName/baseUrl/model` 用于恢复原选择、检测连接后来被编辑，并防止静默漂移。`credentialRef` 不是 key，可以持久化；key 本身绝不进入 session registry。

用户在 Composer 选定但尚未被新 run 接受的 model/reasoning 另存为非敏感 `pendingModelSettings`；它不能覆盖 `modelSnapshot` 或被显示为实际值。新 run 被 core 接受并返回正式有效值后，才清除 pending 并原子更新 snapshot。应用重启可恢复 pending 选择，但仍须在发送前重新校验能力。

`reasoningStatus` 只允许：

- `omitted`：`auto`，请求没有显式 reasoning 字段；
- `applied`：core/provider 确认按所选强度发送；
- `downgraded`：请求值与实际值不同，UI 必须同时显示二者和原因。

正式 options JSON 只允许 `model` 与 `reasoning_effort`。`auto` 省略 provider reasoning 字段；`low/medium/high` 只有连接的 `reasoning_effort_support=supported` 才可提交，否则 core 在写 journal 前失败。

每次 core 接受新 run 时，renderer 时间线条目绑定一份不可变的当次有效快照；后来切换只影响后续新消息。session registry 持久化当前会话下一次恢复要使用的最后有效快照。由于当前 core 不回放旧对话，本 MVP 不另造一份 transcript；进程重启后只承诺在会话标题/SessionPanel/Composer 显示持久化快照，不伪造已消失的旧消息。待 core 提供稳定 run ID 与历史回放后，再补跨重启的逐回合快照映射。

### 3.3 宿主隔离与兼容边界

配置路径只由本应用的 `userData` 决定。显式注入 `configPath` 的测试/开发入口继续只读取该精确路径，不构成产品回退链。共享 `~/.mako/mako.config.json` 无法证明属于本应用，因此即使本应用私有配置缺失，也不得读取、复制、覆盖或删除它；Maker 或其它宿主的配置同理。本轮不自动迁移这些文件，原件保持不变。

本应用私有配置已经存在且含明确 `model_connections/current_model_connection_id`，或旧格式私有文件显式写有非空 `base_url` 时，该 endpoint 视为用户已确认；旧格式继续沿用稳定 `legacy-default` 兼容契约。新文件始终优先且不被其它路径覆盖。私有配置缺失、地址完全由内建默认值推导时，可在设置中显示占位 profile，但它的凭证绑定视为未确认：不得把 `credentials.enc.json` 中历史 `connection:legacy-default` 密文自动发送到推导出的默认 endpoint，模型目录刷新也不得回退该密文。只有用户在本应用设置中显式保存 endpoint 后，才允许该明确 endpoint 使用对应私有密文；本次输入 key 与明确的 `MAKO_API_KEY` 环境来源不受此历史密文保护影响。

共享 `~/.mako/auth.json` 同样不具备本应用归属证明。Desktop 不读取、不迁移、不删除该文件，也不把它作为凭证状态来源。现有本应用 `app.getPath('userData')/credentials.enc.json`、`sessions.json` 和会话目录保持原路径、格式和保护方式；不改应用身份，以免丢失既有凭证或会话。

## 4. 凭证模型与环境变量

### 4.1 Electron 安全凭证存储

凭证 owner 是 Electron main 内的单一 `CredentialStore`。不引入 `keytar` 或其它 npm 依赖；使用当前 Electron 37 已提供的 `safeStorage`，由 macOS Keychain、Windows DPAPI 或 Linux Secret Service/KWallet 支撑加密密钥。连接 config 只存不可逆 `credential_ref`，密文存放在 `app.getPath('userData')/credentials.enc.json`：

```json
{
  "version": 1,
  "credentials": {
    "connection:8d13a3d8-1bb8-49fa-b7f9-e2f5d27266c8": {
      "scheme": "electron-safe-storage-v1",
      "ciphertext": "base64-of-safeStorage-buffer"
    }
  }
}
```

该文件只含 safeStorage 密文，仍用 `0600` 和原子写作为纵深保护；它不是用户可编辑的明文 auth 文件。key 不得进入 config、session、TaskMemo、export、事件、日志、工具结果、诊断、Debug 输出或 shell history。

安全后端判定必须在 Electron `app.ready` 后完成：

- 所有平台都要求 `safeStorage.isEncryptionAvailable() === true`；
- Linux 还要求 `getSelectedStorageBackend()` 为 `gnome_libsecret/kwallet/kwallet5/kwallet6`；`basic_text` 与 `unknown` 一律视为不可用；
- 永不调用 `safeStorage.setUsePlainTextEncryption(true)`，也不接受 `--password-store=basic` 产生的 `basic_text` 作为安全存储；
- 加密、解密、密文解析或原子写任一步失败都 fail closed，不回退明文文件、不回退别的连接、不静默降级。

安全存储不可用时，连接元数据仍可编辑，但“保存/替换 key”禁用，credential status 为 `secure-store-unavailable`；runtime 只允许非空 `MAKO_API_KEY` 临时来源。UI 必须显示实际后端不可用，而不是把连接标为已配置。

### 4.2 key 生命周期与状态

已有 key 只通过专用读取 IPC 回填到当前连接编辑表单，默认以密码黑点显示，用户可用眼睛按钮切换明文；关闭面板或切换连接立即清空上一连接的 renderer 局部值。该值不得进入连接列表、普通状态 DTO、session、事件、日志或错误。JavaScript 字符串无法保证物理清零，因此实现必须避免额外复制、序列化、日志和长生命周期缓存，不能宣称已零化内存。

UI/IPC 只返回以下状态：

- `missing`：没有可用 key；
- `configured`：该 credential reference 有可解密的 safeStorage 密文；
- `env-override`：实际使用全局 `MAKO_API_KEY`；
- `secure-store-unavailable`：OS 安全后端不可用，只能使用环境变量；
- `unreadable`：密文文件、密文或解密过程无效。

config 与密文 store 不是一个可原子提交的文件，跨文件操作使用明确的部分成功语义：保存连接时先原子写非敏感 config，再加密、解密校验并原子替换 ciphertext；前者失败时不碰 store，后者失败时保留旧 ciphertext（新连接则保持 missing），返回 `ok=false / configSaved=true / savedKey=false` 和“连接配置已保存，但 API Key 未保存”，不能报告完整成功。删除时先移除 config 引用，再清理 ciphertext；清理失败的 orphan ciphertext 因 ID 永不复用而不可达，返回“连接已删除、密文待清理”，不能报告完整成功。

### 4.3 环境变量与内存传递

首版保留全局 `MAKO_API_KEY`，优先级固定为：

```text
非空 MAKO_API_KEY > 该 connection credential_ref 的 safeStorage key > missing
```

环境变量存在时，所有连接行、编辑表单和 Composer 状态都显示“实际使用 MAKO_API_KEY；安全存储中的凭证当前不生效”。连接编辑器仍允许查看、保存或删除该连接自己的 safeStorage 值，但保存结果必须明确提示当前 engine 仍使用环境变量。模型列表请求与 engine 创建使用同一个解析结果和同一个 `credentialSource` 标签。

desktop 只读取环境变量值到宿主内存，然后直接传给显式 per-engine C ABI；禁止临时设置、覆盖或恢复 `process.env.MAKO_API_KEY`，禁止让不同 engine 通过共享进程环境取 key。所有 create/load/recover 路径都遵守这一点。

不引入按连接动态拼接的环境变量名，不允许 config 存 env 名称，更不能扫描或返回环境内容。未来若需要 per-connection env reference，必须另行审核迁移与 UI 语义。

## 5. IPC 与 owner

main 是唯一连接、凭证、网络、session snapshot 和 engine 生命周期 owner。preload 仅转发结构化参数；renderer 只能保存表单草稿。所有 payload 都要在 main 再校验，错误经既有 redaction/truncation 后返回。

首版 IPC 命名与职责：

| Channel | 输入 | 安全输出/行为 |
| --- | --- | --- |
| `mako:model-connections-list` | 无 | 连接元数据、current ID、credential/backend status、env override 状态；无 key |
| `mako:model-connections-read-credential` | `id` | 仅供已打开的受控连接编辑器读取该连接 safeStorage 值；不返回环境变量值 |
| `mako:model-connections-save` | `id? / name / baseUrl / model / credentialRef? / kind / capabilities / apiKey?` | 创建或更新 profile；只有新建 chat profile 成为新会话默认，响应不回传 key |
| `mako:model-connections-delete` | `id` | 拒绝 current、最后一条或仍被 session 引用的连接 |
| `mako:model-connections-set-current` | `id` | 只改变新会话默认值，不触碰已有 session/engine |
| `mako:model-connections-delete-credential` | `id` | 删除该连接的 safeStorage 值；不改变环境变量 |
| `mako:model-connections-fetch-models` | `id? / baseUrl / credentialRef? / apiKey?` | 只返回安全模型 ID、warning、status、fetchedAt |
| `mako:sessions-model-settings` | `sessionId / connectionId / model / reasoningEffort` | connection 变更按安全重建应用；model/reasoning 只在正式 per-run 接口可用后作用于下一条消息 |

`save` 支持未保存的新 profile 表单；`fetch-models` 因而也必须支持 draft `baseUrl + credentialRef + apiKey`。无环境变量覆盖时，凭证选择顺序为：本次表单输入 key → 显式 `credentialRef` 的 safeStorage key；只有用户明确选择同一网关的共享引用时才可复用，不做隐式借用。main 必须确认 `credentialRef` 的已保存 Base URL 与请求地址一致，才可解析 safeStorage 或环境变量凭据；编辑到尚未保存的新地址时只允许当前表单显式 key，防止 renderer 把已保存凭据转发到其它 origin。环境变量覆盖时，已保存 endpoint 的 `/models` 与 engine 使用环境变量并明确展示实际来源。secure store 不可用时 key 输入整体禁用，已保存 endpoint 的 `/models` 只允许环境变量来源。

应用因缺少凭据停在 `needs-credential` 时，连接与 key 成功保存并读回后由 main 立即完成正常 runtime 初始化，不要求用户再点一次重试；初始化失败必须区分“凭据已保存”和后续 runtime 错误。已有 runtime 的活动连接替换 key 时只标记待安全重建，不在运行中的回合或队列中途热切换。

main 向 renderer 发布的 session view 增加 `modelSnapshot`，run 被接受时再发 `model-snapshot` 消息供当前时间线绑定。不得把 key、Authorization header、原始响应 body、完整 provider 错误、解密值或密文内容放进任何消息。

旧 `mako:model-access-*` 在迁移期可作为兼容入口适配默认连接，但不得继续读取/写入明文 auth，也不再向 UI 暴露 auth 文件路径；新 UI 不以它们为事实源。旧 `mako:model-access-test` 的 `chat/completions` POST 不得由新面板、保存、启动或模型列表刷新调用；首版新面板不提供付费“测试连接”。

## 6. 主动获取模型列表

### 6.1 触发与请求

模型列表只在用户点击“刷新模型列表”后请求。打开设置、聚焦下拉、启动应用、切换 session、保存连接或发送消息都不得自动访问公网。

请求固定为：

```http
GET {derived_models_url}
Accept: application/json
Authorization: Bearer <resolved key>
```

- `derived_models_url` 使用第 3.1 节规则：gateway base 先按需补一个 `/v1` 再追加 `/models`；完整 Chat Completions 地址则改用同级 `/models`；
- 只请求这一个解析结果，不探测其它候选路径，不根据域名猜 provider；
- 无 body，不调用 `chat/completions`、`responses` 或任何生成接口，不将其称为付费连接测试；
- 默认超时 10 秒，响应体上限 1 MiB，超限立即中止；
- 重定向按错误返回，不携带 Bearer 跟随到新 origin；用户应把 base URL 改为最终 API root；
- 请求只发生在 Electron main，key、header 和原始 body 不进入 renderer 或日志。

OpenAI 官方 `List models` 契约为 `GET /models`，Bearer 认证，响应主体包含 `object: "list"` 与 `data[].id`。参考：[OpenAI API - List models](https://developers.openai.com/api/reference/resources/models/methods/list)。兼容服务可能省略 `object`，因此首版要求 `data` 是数组；`object` 存在时必须等于 `list`。

成功解析时：

- 只接受 trim 后非空的字符串 `data[].id`，忽略其它字段；
- 按服务端首次出现的顺序保留，重复 ID 去重并返回 warning，不让整个请求失败；
- `data` 为空返回成功的空列表和“服务未返回模型，请手动输入”提示；
- 结果只缓存在本次 renderer 生命周期的对应表单中，记录 `fetchedAt`；base URL、credential source 或 replacement key 变化立即使缓存失效；首版不持久化模型目录。

`GET /models` 成功只证明该 key/project 上下文返回了目录，不证明模型支持 Mako 所需的生成、工具、图片或 reasoning 能力，也不证明随后生成一定成功。UI 必须保留手工输入，且不得把列表外模型判为非法。

### 6.2 失败分类与 UI

返回统一 `{ok, kind, status, models, warnings, message, fetchedAt}`，message 限长并脱敏：

| 条件 | `kind` | UI |
| --- | --- | --- |
| 无 key | `missing_key` | 提示输入/保存 key，不发请求 |
| 401/403 | `auth_failed` | 提示实际 credential source，允许替换 key |
| 404/405/501 | `models_unsupported` | 明确服务可能不支持 `/models`，保留手输 |
| 429 | `rate_limited` | 可由用户再次点击重试，不自动轮询 |
| 超时/Abort | `timeout` | 显示 10 秒超时，可手动重试 |
| DNS/TLS/连接失败/5xx | `endpoint_unreachable` | 显示安全摘要，可手动重试 |
| 非 JSON、坏 shape、超限 | `invalid_response` | 不展示原始 body，保留手输 |

任何失败都不清空用户已经手输的 model，也不阻止保存连接。

## 7. 设置与 Composer 交互

### 7.1 常驻设置入口

现有 Sidebar 设置菜单增加常驻“模型连接”，与审批模式和能力设置同级。它在 `ready/needs-credential/runtime-fatal/config-fatal` 都可见；config fatal 时只读并保留 Finder 定位能力。

连接面板包含：

- 左侧/上方连接列表：名称、当前标记、base host、model、凭证状态；
- 创建、编辑、删除、设为当前；
- 编辑表单：profile 名称、base URL、模型 combobox、类型、明确能力、共享凭据来源、API Key 密码/明文切换；
- base URL 字段说明当前仅支持 OpenAI 兼容 Chat Completions，并按当前草稿实时展示聊天与模型列表的实际请求地址；
- “刷新模型列表”按钮及 `fetchedAt/warning/error`；
- safeStorage 后端状态及环境变量 override 的醒目但非危险提示；
- 保存/取消；已有 key 在当前受控编辑表单内回填，默认显示为密码黑点。

模型控件是可输入 combobox：成功列表用于选择，用户随时可以输入任意非空 model。空列表、请求失败或 provider 不支持时不降级为不可编辑 select。

### 7.2 Composer 紧凑切换

Composer 工具栏在附件按钮旁显示一个 profile 控件，并按能力条件显示 reasoning 控件：

1. 模型 profile select；按 `对话 / 图像生成 / 3D 生成` 分组并显示 profile 名与原始 model ID。当前阶段只有 `chat` 可作为聊天 run options；图像/3D profile 保留并诚实标为待宿主产物链接入，不能塞进 Chat Completions 假执行；
2. 仅当所选 chat profile 明确声明支持时显示 `自动 / 低 / 中 / 高` 推理强度；图片附件同时要求宿主 `image_support` 已开启且 profile 明确声明 `image_input=true`。

折叠态显示**当前会话实际有效值**，不是全局 current。若 requested 与 effective 不同，折叠态显示例如“高 → 自动”，并提供降级原因。完整 base URL 与 credential source 放在 popover 详情，不挤入主工具栏。

控件在以下状态禁用并给出原因：

- `running/cancelling/recovering/needs-resume/starting`；
- 当前 turnPromise 正在 drain 既有 queue；
- 正在重建 engine 或应用下一回合设置；
- config/session snapshot 无法安全读取。

因此活动回合的 steer 与已排队输入始终使用起跑时快照；不会在队列中途换连接、模型或 reasoning。用户必须等整个活动回合与现有队列结束，或先停止并完成 drain，再切换。idle 时选择不同连接先按第 8 节安全重建；只改 model/reasoning 则显示“待用于下一条消息”，折叠态仍保留实际值。下一条新 run 被 core 接受后才更新实际快照，旧消息不变。

### 7.3 reasoning 的诚实降级

reasoning 控件只在当前 `chat` profile 明确声明 `reasoning_effort_support=supported` 时出现；否则不展示也不发送该参数。切换到不支持的 profile 时必须可见说明 reasoning 将被省略，不能静默 fallback。desktop 不从品牌、model ID 或 `/models` 猜测 provider 能力。

正式接口语义：

- `auto` 映射为“不发送显式 reasoning 字段”；
- `low/medium/high` 只有在 core 确认实际发出后才能记为 `applied`；
- core 在发送前报告不支持时，desktop 降为 `auto`、在发送前明确提示，并记录 `requested != effective`；
- provider 在请求后以结构化 unsupported 结果拒绝时，不从错误文本猜测，也不自动重放；UI 提供“降为自动并重试”，用户确认后才产生新 run；
- 任何 fallback 都必须可见并写入实际快照，不能仍显示用户原选项或伪装成功。

### 7.4 结果链接与产物卡

同一 Chat Completions 网关可以返回普通字符串，或由标准 `text` / `image_url` part 组成的 assistant `content` 数组。core 将这两种已支持形状规范化到既有文本事件：文本保持原样，远程 `image_url.url` 变成 Markdown 图像链接；URL 只接受不含 userinfo 的 `http(s)`。未知 part（例如 `audio`）、字段缺失或其它顶层 shape 必须返回包含精确 part index/type 的 protocol error，不能丢弃未知产物后仍报告成功。

Desktop 从最终 assistant 文本中识别两类可验证链接并显示结果卡：Markdown 图像链接或已知图像文件扩展名；已知 3D 文件扩展名（如 `glb/gltf/obj/fbx/stl/ply/usdz/3mf`）。普通链接仍按安全 Markdown 展示；不能仅凭域名、品牌或路径文案猜测产物类型。结果卡只显示实际 URL、host、文件名和格式，不下载远程图片，不内嵌 3D renderer，也不发明 provider job ID、状态或轮询字段。

图片输入会计入 core 的上下文预算。Desktop 允许共享配置显式提供 core 已定义的 `context_profile` 与按模型 ID 索引的 `model_context_profiles`，严格校验四个字段后原样传入；没有显式配置时继续使用 core 的保守 compatibility profile。Desktop 不从模型名、网关品牌或 `/models` 响应猜测上下文窗口。

## 8. session 与 engine 生命周期

### 8.1 新建、切换与恢复

- 新建 session 从 `current_model_connection_id` 复制完整快照；之后全局 current 的变化与它无关；
- 激活旧 session 只使用该 session 的 `modelSnapshot` 创建/恢复 engine；不得回退到全局 current；
- 连接后来被编辑时，旧 session 继续用自己的 base URL/model/name 快照，并显示“来源连接已变更”；用户可显式选择“更新为连接最新值”；
- 删除仍被任何 session 引用的连接直接拒绝，并列出引用数量；首版不做级联迁移；
- 连接或凭证缺失、secure store 不可用/不可读时进入可恢复错误，打开对应连接设置；不得读取旧明文 auth 或借用别的连接 key；
- `needs-resume` 代表 core 仍有未完成回合，必须先恢复并结束/停止，不能通过换模型绕过。

### 8.2 正式显式凭证 ABI

`mako-core` 提交 `845ba76` 的正式 C ABI 共 27 个函数。desktop binding 必须按已提交头文件声明并使用：

- `mako_engine_create_with_api_key(config_json, config_len, api_key, api_key_len, out_engine)`；
- `mako_load_with_api_key(config_json, config_len, envelope_json, envelope_len, api_key, api_key_len, out_engine)`。
- `mako_submit_input_with_options(engine, goal, images, options_json, out_run)`；
- `mako_continue_task_input_with_options(engine, goal, images, options_json, out_run)`。

头文件契约是：key 必须为非空 UTF-8；输入 bytes 只在调用期间借用，成功后复制到该 engine；显式入口不读、不写、也不回退进程环境；key 不进入 config、prompt、event、tool、TaskMemo export、日志或诊断。`mcp_servers[].env` 使用显式入口时必须为空；若现有 config 含该字段，desktop 返回明确配置错误，不得改用 legacy 环境变量入口绕过。

所有 engine 路径统一直接消费这两个接口：首次 boot、新建/切换 session、连接重建、poisoned recover、未来 product load。纯 create/recover 使用 `create_with_api_key`，导入 envelope 使用 `load_with_api_key`；旧 `mako_engine_create/mako_load` 只保留兼容测试，不进入多连接产品路径。`RuntimeController.engineCreate()` 的临时 `process.env` 注入必须删除，不能成为 fallback。

### 8.3 连接重建与下一回合设置

切换 connection/base URL/credential 需要在 idle 边界重建 engine；同一 endpoint/credential 内的 model/reasoning 直接通过 per-run options 附着到下一条新消息，不通过重建模拟。连接重建顺序固定为：

```text
确认无 active run / turnPromise / queue drain / needs-resume
  -> 校验目标连接和 model
  -> 解析该 credentialRef 的实际 key/source
  -> 暂存候选 snapshot（尚不覆盖 session registry）
  -> 安全关闭旧 engine
  -> 用候选 baseUrl/model/key 调用 mako_engine_create_with_api_key
  -> 注册当次 host tools
  -> 读取 task status，确认新 engine 可用
  -> 原子写入 session snapshot
  -> 发布实际 snapshot，允许下一条 submit
```

任一步失败都不得发布候选值为已生效。若旧 engine 已关闭，desktop 用旧 snapshot 尝试恢复；恢复也失败才进入 `runtime-fatal`，同时保留旧持久化 snapshot 供下次启动修复。不得为了应用选择而取消用户正在运行的回合。

下一条消息提交前，desktop 从 `pendingModelSettings` 构造只含 `model/reasoning_effort` 的 options；调用返回 run 即冻结并更新 session snapshot。`resume` 没有 options 参数，必须使用 TaskMemo 已持久化的未完成 run options；UI/session snapshot 只负责显示与 endpoint/credential 复原，绝不覆盖 resume 值。

### 8.4 实际值展示

SessionPanel 每行显示 `connectionName · model`，当前会话再显示 reasoning；Composer 显示同一份有效快照。run 接受后，时间线在该轮首项使用弱标签显示三项实际值。base URL 默认只在详情中显示，避免噪声，但连接被编辑、删除或恢复失败时必须显示 snapshot URL 供诊断。

## 9. desktop 可先完成与 core 阻塞

### 9.1 不改 core 即可设计/实现的部分

- config/secure credential/session schema、遗留明文迁移、CRUD 与环境变量状态；
- 常驻设置入口、profile 编辑器、共享网关凭据选择、可输入模型 combobox；
- 用户触发的安全 `GET /models` 与内存缓存；
- Composer 控件、busy/needs-resume 禁用、session snapshot 展示；
- 全局 current 只影响新 session、连接引用保护和显式“更新 session”；
- 27-function binding、显式 key 的 create/load/recover、per-run options、connection idle 重建和 fake binding/fake provider 测试。

上述接口均已正式提交，本轮直接实施，不再等待其它平台规格。

### 9.2 已知非阻塞接缝

- `load_with_api_key` 已正式存在，但当前产品没有 TaskMemo import UI；本轮保证 binding 与未来 load 路径可用，不额外扩产品入口。
- core 的 wait/wakeup ABI 已另行推进；本轮保留现有固定间隔 poll，不发明 desktop 私有 ABI，也不因此阻塞模型连接。

## 10. 最小验证与验收

实现后至少覆盖：

- 配置迁移：旧 config/auth/session、遗留明文只迁移到 safeStorage 密文、未知字段保留、分步崩溃 fail closed；
- profile CRUD：稳定 ID、同名拒绝、current/last/referenced 删除保护、共享凭据 owner 保护、编辑不改变旧 session snapshot；
- 凭证：按 ref 隔离、替换/删除、密文文件 `0600`、macOS/Windows/Linux 安全后端、Linux `basic_text/unknown` 拒绝、安全后端不可用时 env-only、所有 IPC/日志/错误不含 key；
- C ABI：27 functions 精确声明；所有 create/load/recover 只走显式 key 入口；submit/continue 使用 options 入口；无 `process.env` 临时修改或 legacy fallback；
- 模型列表：只由按钮触发、正确 `/models` URL/Bearer/GET/no body、无自动公网请求、重定向拒绝、10 秒超时、1 MiB 上限；
- 模型解析：官方 list、兼容的缺省 `object`、空列表、重复 ID、坏 JSON/shape、401/403、404/405/501、429、5xx、TLS/超时；
- Composer：新 session 继承 current chat profile，旧 session 不漂移，busy/queue/needs-resume 禁用；非 chat profile 不进入聊天 run；connection 先安全重建，model/reasoning 只作用于下一条消息；
- 生命周期：所有 create/recover/load 路径使用正确 snapshot/key 并重注册 host tools，失败不发布候选快照；显式入口下 `mcp_servers[].env` 非空必须报错；
- reasoning：`auto` 省略 provider 字段；非自动只在 support=supported 时提交；unsupported 在 journal 前失败且不伪装生效；
- 展示：设置、SessionPanel、Composer 和当前回合标签读取同一份有效 snapshot。

网络测试只使用本地 fake OpenAI-compatible server 和 fake key；可以用本地 `/v1/chat/completions` 验证真实 core 路径，但不得访问真实 provider 或产生费用。未来实施的最低回归命令为 `npm run test:unit`、`npm run test:integration`、`npm run build`，并执行 `git diff --check`。本期不以截图、录屏或 evidence 脚本验收。

## 11. 明确不做

- 不修改 `mako-core`；只消费 `845ba76` 已提交的 27-function ABI；
- 不自动探测公网模型、不猜供应商、不调用生成接口验证连接；
- 不引入 `keytar`、第三方 secret store、新 npm 依赖、OAuth、组织/项目选择器或 provider 专用 UI；系统安全能力只经 Electron 内建 `safeStorage` 使用；
- 不按域名维护模型能力表，不把 `/models` 列表当能力证明；
- 不新增 Meshy/Tripo/Qwen/OpenAI/DeepSeek 原生 adapter，不猜异步 job/poll schema；图像与 3D 只展示网关实际返回的可验证链接；
- 不下载远程产物、不把链接伪装成已加载预览、不引入 3D renderer 依赖；
- 不在活动回合、steer 或 queue 中途热切换 engine；
- 不级联删除连接/会话，不静默把旧 session 改成全局 current；
- 不新增聊天 transcript 或伪造 core 历史回放；
- 不做多 agent、远程执行、语音、移动端或打包发布。

总架构审核通过后，按本文作为一个 desktop 事务实现；审核前只保留本 spec，不提交实现代码。
