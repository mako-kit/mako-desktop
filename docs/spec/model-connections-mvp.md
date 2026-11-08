# mako-desktop 多模型连接与 Composer 切换 MVP

> 状态：待总架构审核，未开始实现。本文是单文件实施规格；只约束 `mako-desktop`，不修改 `mako-core`。实现必须以届时正式发布的 `mako_core.h` 为准，不在 desktop 预声明未落地的 ABI。

## 1. 结论与范围

本轮把现有单套 `base_url + model + auth.json` 升级为多套命名连接，并在 Composer 提供紧凑的模型与推理强度选择。全局“当前连接”只决定新会话默认值；每个会话保存自己的解析快照，恢复时不得因全局设置或连接后来被编辑而静默漂移。

首版必须形成以下闭环：

1. 设置菜单始终有“模型连接”入口，应用正常运行时也可进入；
2. 用户可创建、编辑、删除、设为当前多套连接，key 永不回显；
3. 用户主动点击后，main 只用 `GET {normalized_base_url}/models` 获取模型列表，列表可选、手输始终可用；
4. Composer 可选择当前会话的连接/模型与 `自动 / 低 / 中 / 高`，但活动回合中不热切换；
5. 会话保存并展示实际使用的连接、模型、推理强度快照；
6. 连接或模型变化需要重建 engine 时，先让活动回合和既有队列结束或由用户停止，绝不销毁仍在使用的 engine。

本 spec 不新增 npm 依赖，不发送真实付费请求，不新增聊天记录系统，不修改 core，也不把尚未存在的 reasoning 能力包装成已支持。

## 2. 当前事实与复用边界

现有实现继续复用：

- `config.js` 对 URL/model 的校验、未知字段保留和 JSON 原子写；
- `credentials.js` 的 `0600` auth 文件、环境变量优先、key 不回显和原子写；
- Electron main 独占文件、网络、凭证和 C ABI，preload 只暴露窄 IPC，renderer 不接触文件系统或 engine 句柄；
- `SessionManager` 的单活动 Session、busy 时禁止切换、idle 后安全重建和 host tools 重注册；
- 现有错误卡、notice、SessionPanel、Composer、设置弹层及 light/dark 视觉语言。

必须明确替换或扩展的现状：

- `mako.config.json` 目前只有一套全局 `base_url/model`；
- `auth.json` 目前只有一个 `{api_key}`；
- `RuntimeController.engineCreate()` 目前解析一份全局凭证，并通过进程环境变量短暂注入；
- engine 在 `create/load` 时固定 `base_url/model`，没有逐回合模型字段；
- core 没有 `reasoning_effort` 请求字段或能力协商；
- 现有“测试连接”会 POST `chat/completions`，不得被模型列表刷新复用；
- `sessions.json` 没有连接、模型或推理强度快照，core 也不提供历史对话回放。

## 3. 数据模型与迁移

### 3.1 非敏感连接元数据

连接继续存放在 `~/.mako/mako.config.json`。新字段如下；示例值只表达形状，不冻结具体 ID 生成实现：

```json
{
  "model_connections_version": 1,
  "model_connections": [
    {
      "id": "8d13a3d8-1bb8-49fa-b7f9-e2f5d27266c8",
      "name": "OpenAI",
      "base_url": "https://api.openai.com/v1",
      "model": "gpt-example",
      "credential_ref": "connection:8d13a3d8-1bb8-49fa-b7f9-e2f5d27266c8"
    }
  ],
  "current_model_connection_id": "8d13a3d8-1bb8-49fa-b7f9-e2f5d27266c8"
}
```

规则：

- `id` 是稳定、不透明的 UUID；名称不是主键，重命名不改变 ID 或 credential reference；
- `name` trim 后非空，首版按 Unicode case-fold 后唯一，避免菜单中出现不可区分的同名项；
- `base_url` 必须是 `http` 或 `https`，拒绝 userinfo、query、fragment，保留用户给出的 path，只移除末尾 `/`；本地 OpenAI-compatible 服务仍可使用 `http`；
- `model` trim 后非空；从列表选择和手工输入最终都写同一个字符串字段；
- `credential_ref` 只允许 desktop 生成的 `connection:<id>`，不得接受 renderer 任意指定，也不得包含 secret；
- 至少保留一条连接；删除当前连接前必须先把另一条设为当前；
- 一次读-改-写只修改上述字段，保留 config 的所有未知字段和既有能力配置；
- 一旦 `model_connections_version` 存在，named connections 是 desktop 的唯一模型配置事实源，旧 `base_url/model` 仅保留以便人工回退，不再双写或参与解析。

“当前连接”是**新会话默认值**，不是全局热切换开关。设置中的“设为当前”不得改变、重建或迁移任何已有会话。

### 3.2 会话快照

`sessions.json` 版本升级，每条 session 增加 desktop 自己拥有的 `modelSnapshot`：

```json
{
  "connectionId": "8d13a3d8-1bb8-49fa-b7f9-e2f5d27266c8",
  "connectionName": "OpenAI",
  "baseUrl": "https://api.openai.com/v1",
  "model": "gpt-example",
  "credentialRef": "connection:8d13a3d8-1bb8-49fa-b7f9-e2f5d27266c8",
  "requestedReasoningEffort": "auto",
  "effectiveReasoningEffort": "auto",
  "reasoningStatus": "omitted"
}
```

快照同时保存关联 ID 和解析值，目的不同：ID 用于找到凭证和判断连接是否仍存在；`connectionName/baseUrl/model` 用于恢复原选择、检测连接后来被编辑，并防止静默漂移。`credentialRef` 不是 key，可以持久化；key 本身绝不进入 session registry。

`reasoningStatus` 只允许：

- `omitted`：`auto`，请求没有显式 reasoning 字段；
- `applied`：core/provider 确认按所选强度发送；
- `downgraded`：请求值与实际值不同，UI 必须同时显示二者和原因。

当前 23-symbol core 只能产生 `requested=auto, effective=auto, status=omitted`。在正式 reasoning 接口落地前，不得把 `低/中/高` 写成 `applied`。

每次 core 接受新 run 时，renderer 时间线条目绑定一份不可变的当次有效快照；后来切换只影响后续新消息。session registry 持久化当前会话下一次恢复要使用的最后有效快照。由于当前 core 不回放旧对话，本 MVP 不另造一份 transcript；进程重启后只承诺在会话标题/SessionPanel/Composer 显示持久化快照，不伪造已消失的旧消息。待 core 提供稳定 run ID 与历史回放后，再补跨重启的逐回合快照映射。

### 3.3 兼容迁移

首次读取没有 `model_connections_version` 的旧 config 时：

1. 用旧版当时实际解析出的 `base_url/model` 创建一条名为“默认连接”的稳定 legacy connection；
2. 写入 `model_connections_version/model_connections/current_model_connection_id`，保留旧字段和所有未知字段；
3. 已有 session 若没有 `modelSnapshot`，在打开 engine 前一次性复制该默认连接快照并写回；
4. 任何校验或写入失败都保留原文件，进入可恢复错误，不用部分迁移数据启动 engine。

旧 auth 形状 `{ "api_key": "..." }` 在迁移期只解析为 legacy connection 的凭证。auth 可独立、惰性升级，因此即使两个文件之间发生崩溃，下次启动仍能识别旧 key；不得要求 config/auth 两文件具备不存在的跨文件原子性。

旧 `MAKO_BASE_URL` / `MAKO_MODEL` 若参与了旧版实际解析，只用于生成这一次迁移快照。named connections 启用后不再暗中覆盖 UI 中的连接字段；若进程仍存在这两个变量，设置页显示“named connections 已忽略 legacy 模型环境变量”。这样不会出现 UI 显示 A、engine 实际使用 env B。

## 4. 凭证模型与环境变量

### 4.1 auth 文件

`~/.mako/auth.json` 升级为按 credential reference 索引：

```json
{
  "version": 2,
  "credentials": {
    "connection:8d13a3d8-1bb8-49fa-b7f9-e2f5d27266c8": {
      "api_key": "secret-value"
    }
  }
}
```

auth 文件仍为明文、`0600`、原子写和用户可编辑；config/session/日志/事件/工具结果/Debug 输出不得包含 key。删除连接只有在无 session 引用时才允许，并同时删除对应 credential entry；写入失败时不得假装连接已完整删除。

config 与 auth 不是一个可原子提交的文件，跨文件操作沿用明确的部分成功语义：保存连接时先原子写非敏感 config，再原子替换 credential；前者失败时不碰 auth，后者失败时保留旧 credential（新连接则保持 missing）并返回“连接已保存、凭证未更新”。删除时先移除 config 引用，再清理 auth；清理失败的 orphan credential 因 ID 永不复用而不可达，返回“连接已删除、凭证待清理”，并在用户下次打开面板时继续提示/重试，不能报告完整成功。

key 的 UI/IPC 输出只有以下状态，不返回 secret 或可复原掩码：

- `missing`：没有可用 key；
- `configured`：该 credential reference 已保存 key；
- `env-override`：实际使用全局 `MAKO_API_KEY`；
- `unreadable`：auth 无法读取或格式非法。

已有 key 永不回填到输入框。用户只能留空保持、输入新值替换，或明确点击“删除已保存凭证”；关闭面板、保存成功或请求结束后立即清空 renderer 的临时 key state。任何返回值只说明 `saved/replaced/deleted/skipped`，不能包含 key。

### 4.2 环境变量优先级

首版保留现有全局 `MAKO_API_KEY` 语义，且只保留这一种 secret env override：

```text
非空 MAKO_API_KEY > 该连接 credential_ref 对应的 auth key > missing
```

环境变量存在时，所有连接行、编辑表单和 Composer 状态都显示“实际使用 MAKO_API_KEY；已保存凭证当前不生效”。替换输入与凭证删除按钮禁用，避免用户误以为刚保存的 key 已被使用；base URL、模型和名称仍可编辑。模型列表请求与 engine 创建都必须使用同一个解析结果和同一个 `credentialSource` 标签。

不引入按连接动态拼接的环境变量名，不允许 config 存 env 名称，更不能扫描或返回环境内容。未来若需要 per-connection env reference，必须另行审核迁移与 UI 语义。

## 5. IPC 与 owner

main 是唯一连接、凭证、网络、session snapshot 和 engine 生命周期 owner。preload 仅转发结构化参数；renderer 只能保存表单草稿。所有 payload 都要在 main 再校验，错误经既有 redaction/truncation 后返回。

首版 IPC 命名与职责：

| Channel | 输入 | 安全输出/行为 |
| --- | --- | --- |
| `mako:model-connections-list` | 无 | 连接元数据、current ID、credential status、env override 状态；无 key |
| `mako:model-connections-save` | `id? / name / baseUrl / model / replacementKey?` | 创建或更新；key 只作为本次 IPC 输入，不回传 |
| `mako:model-connections-delete` | `id` | 拒绝 current、最后一条或仍被 session 引用的连接 |
| `mako:model-connections-set-current` | `id` | 只改变新会话默认值，不触碰已有 session/engine |
| `mako:model-connections-delete-credential` | `id` | 删除保存值；env override 存在时禁用 |
| `mako:model-connections-fetch-models` | `id? / baseUrl / replacementKey?` | 只返回安全模型 ID、warning、status、fetchedAt |
| `mako:sessions-model-settings` | `sessionId / connectionId / model / reasoningEffort` | 只在可安全重建时应用，返回实际有效快照 |

`save` 支持未保存的新连接表单；`fetch-models` 因而也必须支持 draft `baseUrl + replacementKey`。凭证选择顺序为：本次表单输入 key（仅当没有 env override）→ 已保存的该连接 key；新连接没有输入 key时返回 `missing_key`，不借用别的连接凭证。

main 向 renderer 发布的 session view 增加 `modelSnapshot`，run 被接受时再发 `model-snapshot` 消息供当前时间线绑定。不得把 key、Authorization header、原始响应 body、完整 provider 错误或 auth 文件内容放进任何消息。

旧 `mako:model-access-*` 在迁移期可作为兼容入口适配默认连接，但新 UI 不以它们为事实源。旧 `mako:model-access-test` 的 `chat/completions` POST 不得由新面板、保存、启动或模型列表刷新调用；首版新面板不提供付费“测试连接”。

## 6. 主动获取模型列表

### 6.1 触发与请求

模型列表只在用户点击“刷新模型列表”后请求。打开设置、聚焦下拉、启动应用、切换 session、保存连接或发送消息都不得自动访问公网。

请求固定为：

```http
GET {normalized_base_url}/models
Accept: application/json
Authorization: Bearer <resolved key>
```

- `normalized_base_url` 使用第 3.1 节规则；用户输入的是 API root，desktop 只追加字面量 `/models`；
- 不探测 `/v1/models`、供应商私有路径或其它候选路径，不根据域名猜 provider；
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
- 编辑表单：名称、base URL、模型 combobox、replacement key；
- “刷新模型列表”按钮及 `fetchedAt/warning/error`；
- 环境变量 override 的醒目但非危险提示；
- 保存/取消；已有 key 只显示“已配置”，不显示前后缀。

模型控件是可输入 combobox：成功列表用于选择，用户随时可以输入任意非空 model。空列表、请求失败或 provider 不支持时不降级为不可编辑 select。

### 7.2 Composer 紧凑切换

Composer 工具栏在附件按钮旁显示两个紧凑控件：

1. `连接名 / model`；打开后选择连接及其已保存 model，也允许针对当前 session 手输 model；
2. `自动 / 低 / 中 / 高` 推理强度。

折叠态显示**当前会话实际有效值**，不是全局 current。若 requested 与 effective 不同，折叠态显示例如“高 → 自动”，并提供降级原因。完整 base URL 与 credential source 放在 popover 详情，不挤入主工具栏。

控件在以下状态禁用并给出原因：

- `running/cancelling/recovering/needs-resume/starting`；
- 当前 turnPromise 正在 drain 既有 queue；
- 正在重建 engine；
- config/session snapshot 无法安全读取。

因此活动回合的 steer 与已排队输入始终使用起跑时 engine 的快照；不会在队列中途换模型。用户必须等整个活动回合与现有队列结束，或先停止并完成 drain，再切换。idle 时选择新值，desktop 完成第 8 节的重建后才更新折叠态；下一条新消息使用新快照，旧消息不变。

### 7.3 reasoning 的诚实降级

当前 core 下只有“自动”可用，`低/中/高` 显示但禁用，提示“当前 core 尚未提供推理强度接口”。选择器存在不等于能力已落地。

正式接口落地后：

- `auto` 映射为“不发送显式 reasoning 字段”；
- `low/medium/high` 只有在 core 确认实际发出后才能记为 `applied`；
- core 在发送前报告不支持时，desktop 降为 `auto`、在发送前明确提示，并记录 `requested != effective`；
- provider 在请求后以结构化 unsupported 结果拒绝时，不从错误文本猜测，也不自动重放；UI 提供“降为自动并重试”，用户确认后才产生新 run；
- 任何 fallback 都必须可见并写入实际快照，不能仍显示用户原选项或伪装成功。

## 8. session 与 engine 生命周期

### 8.1 新建、切换与恢复

- 新建 session 从 `current_model_connection_id` 复制完整快照；之后全局 current 的变化与它无关；
- 激活旧 session 只使用该 session 的 `modelSnapshot` 创建/恢复 engine；不得回退到全局 current；
- 连接后来被编辑时，旧 session 继续用自己的 base URL/model/name 快照，并显示“来源连接已变更”；用户可显式选择“更新为连接最新值”；
- 删除仍被任何 session 引用的连接直接拒绝，并列出引用数量；首版不做级联迁移；
- 连接或凭证缺失、auth 不可读时进入可恢复错误，打开对应连接设置；不得借用别的连接 key；
- `needs-resume` 代表 core 仍有未完成回合，必须先恢复并结束/停止，不能通过换模型绕过。

### 8.2 安全重建事务

模型/连接变化不需要 core 的逐回合热切换；desktop 在 idle 边界重建 engine。顺序固定为：

```text
确认无 active run / turnPromise / queue drain / needs-resume
  -> 校验目标连接和 model
  -> 解析该 credentialRef 的实际 key/source
  -> 暂存候选 snapshot（尚不覆盖 session registry）
  -> 安全关闭旧 engine
  -> 用候选 baseUrl/model/key 创建 engine
  -> 注册当次 host tools
  -> 读取 task status，确认新 engine 可用
  -> 原子写入 session snapshot
  -> 发布实际 snapshot，允许下一条 submit
```

任一步失败都不得发布候选值为已生效。若旧 engine 已关闭，desktop 用旧 snapshot 尝试恢复；恢复也失败才进入 `runtime-fatal`，同时保留旧持久化 snapshot 供下次启动修复。不得为了应用选择而取消用户正在运行的回合。

所有 engine 创建路径都必须使用同一连接感知入口：首次 boot、新建/切换 session、设置重建、poisoned 恢复，以及未来 product load。任何路径漏掉 credential reference、model snapshot 或 host tools 注册都算阻断级缺陷。

### 8.3 实际值展示

SessionPanel 每行显示 `connectionName · model`，当前会话再显示 reasoning；Composer 显示同一份有效快照。run 接受后，时间线在该轮首项使用弱标签显示三项实际值。base URL 默认只在详情中显示，避免噪声，但连接被编辑、删除或恢复失败时必须显示 snapshot URL 供诊断。

## 9. desktop 可先完成与 core 阻塞

### 9.1 不改 core 即可设计/实现的部分

- config/auth/session schema、兼容迁移、CRUD 与环境变量状态；
- 常驻设置入口、连接编辑器、可输入模型 combobox；
- 用户触发的安全 `GET /models` 与内存缓存；
- Composer 控件、busy/needs-resume 禁用、session snapshot 展示；
- 全局 current 只影响新 session、连接引用保护和显式“更新 session”；
- base URL/model 的 idle 重建机制原型、fake binding/fake provider 测试；同一 taskdir 的正式发布语义仍受 9.2 节第 4 项约束。

这些部分虽可由 desktop 完成，本任务仍只写 spec；必须等总架构 review 后一起实施，避免凭证 ABI 与 reasoning 方案返工。

### 9.2 必须等待 core/总架构的接口

1. **显式凭证 create/load ABI。** 当前正式 ABI 仍是 23 symbols，key 由 `RuntimeController.engineCreate()` 通过进程环境临时注入；这不是多连接长期契约。已知协调方向是未来追加 `mako_engine_create_with_api_key` / `mako_load_with_api_key` 成为 25 symbols，但正式头文件落地前，本 spec 不声明签名、参数顺序、内存所有权或兼容探测方式。key-aware create 与 load 必须共同落地，不能只修 create。
2. **product load 工作流。** binding 虽暴露 `mako_load`，当前产品 SessionManager 没有 load 恢复路径。架构需确认 session snapshot 如何和 load envelope 配对，以及所有恢复路径如何显式传入对应连接 key。
3. **reasoning 请求契约。** core 需要定义受支持的通用枚举、作用域（engine/turn）、`auto` 的省略语义、能力/unsupported 的结构化返回，以及恢复/continue 时的行为。desktop 不自行塞未知 config 字段，也不按 provider 私有参数猜测。
4. **同一 taskdir 换模型语义。** 架构需确认 terminal 后用同一 taskdir 和新 model 重建是否完整保留 core 任务状态，以及 submit/continue/load 的正确入口。确认前不得声称“逐回合模型切换已由 core 支持”。
5. **实际值可观测性。** core 至少要让 desktop 确认 reasoning 是 applied、omitted 还是 structured unsupported；否则 desktop 只能显示请求偏好，不能满足“实际使用”口径。

完整功能的放行条件是上述接口有正式头文件/事件契约和兼容策略。desktop 可以在旧 23-symbol core 下迁移数据并使用 `auto`，但不得启用非自动 reasoning，也不得把现有环境注入扩写成未经审核的永久多凭证 ABI。

## 10. 最小验证与验收

实现后至少覆盖：

- 配置迁移：旧 config/auth/session、未知字段保留、分步崩溃可恢复、失败不覆盖原文件；
- 连接 CRUD：稳定 ID、同名拒绝、current/last/referenced 删除保护、编辑不改变旧 session snapshot；
- 凭证：按 ref 隔离、替换/删除、`0600`、env override 全 UI 可见、所有 IPC/日志/错误不含 key；
- 模型列表：只由按钮触发、正确 `/models` URL/Bearer/GET/no body、无自动公网请求、重定向拒绝、10 秒超时、1 MiB 上限；
- 模型解析：官方 list、兼容的缺省 `object`、空列表、重复 ID、坏 JSON/shape、401/403、404/405/501、429、5xx、TLS/超时；
- Composer：新 session 继承 current，旧 session 不漂移，busy/queue/needs-resume 禁用，下一条消息前完成重建；
- 生命周期：所有 create/recover/load 路径使用正确 snapshot/key 并重注册 host tools，失败不发布候选快照；
- reasoning：旧 core 只有 auto；unsupported 降级有明确提示，requested/effective 均记录；
- 展示：设置、SessionPanel、Composer 和当前回合标签读取同一份有效 snapshot。

网络测试只使用本地 fake OpenAI-compatible server 和 fake key；不得访问真实 provider、调用 `chat/completions` 或产生费用。未来实施的最低回归命令为 `npm run test:unit`、`npm run test:integration`、`npm run build`，并执行 `git diff --check`。本期不以截图、录屏或 evidence 脚本验收。

## 11. 明确不做

- 不修改 `mako-core`，不预声明 25-symbol ABI，不硬编码未审核 reasoning 参数；
- 不自动探测公网模型、不猜供应商、不调用生成接口验证连接；
- 不引入系统钥匙串、第三方 secret store、OAuth、组织/项目选择器或 provider 专用 UI；
- 不按域名维护模型能力表，不把 `/models` 列表当能力证明；
- 不在活动回合、steer 或 queue 中途热切换 engine；
- 不级联删除连接/会话，不静默把旧 session 改成全局 current；
- 不新增聊天 transcript 或伪造 core 历史回放；
- 不做多 agent、远程执行、语音、移动端或打包发布。

总架构审核通过后，按本文作为一个 desktop 事务实现；审核前只保留本 spec，不提交实现代码。
