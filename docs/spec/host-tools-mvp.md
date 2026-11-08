# mako-desktop 宿主工具 MVP

> 状态：已审核放行，实施中。Review 结论：按 pure-core 边界消费当前 23-symbol `register/poll/complete` ABI，系统约束全部由 desktop host-tools 执行；正式 25-symbol 显式凭证头文件落地前不预声明新 ABI。本文是首版主流程的单文件规格；实现时以 `mako-core/include/mako_core.h` 与 `mako-core/docs/spec/host-tools/README.md` 的已落地 ABI 为准，不修改 `mako-core`。

## 1. 核心与边界

本次核心只有一件事：在现有 Electron main/Koffi 会话循环中接入 `mako-tools`，让模型通过 desktop 宿主真实读写工作区、受限访问网络和执行命令。`mako-core` 仍负责 agent 循环、审批、TaskMemo 和事件；desktop 只注册能力、执行获准的调用并回传结构化结果。

直接复用，不重复开发：

- 现有模型配置、密钥保存/脱敏、连接测试和结构化错误卡；
- 本地会话、单 engine/单活动 run、多轮、文字/图片输入、steer/队列；
- `action_request` / `need_confirm` / `action_result` 卡片和 `approval_mode`；
- 取消后继续 drain、异常 CLOSED 后重建 engine 并 resume；
- Electron main 是唯一 C ABI owner，preload/React renderer 不接触句柄、文件系统、进程或密钥。

本次不做语音、远程 PC、多 agent、打包上架；不迁移 Qt，不增加 sidecar，不把遗留 TypeScript mako 当引擎，不增加第二套审批或对话状态机。既有 MCP/Skills 配置不删除，但不进入本 MVP 的 core 配置；首版所有外部能力只走 desktop 内的 `mako-tools`。

## 2. 接缝与生命周期

### 2.1 绑定与 engine 创建

`binding.js` 从旧 20 符号增加到已冻结的 23 符号，并保持现有 UTF-8、两步缓冲和同步 `mako_last_error` 纪律：

```text
registerHostTools(engine, manifestJson)
pollHostTool(engine) -> { code, bytes }
completeHostTool(engine, requestId, resultJson)
```

所有 engine 创建路径统一经过一个“创建并注册”入口，包括首次启动、切换/新建会话、配置重建、poisoned 恢复和 load 后继续。顺序固定为：

```text
engine_create
  -> register_host_tools（一次、整份清单）
  -> task_status
  -> submit / continue / resume
```

注册失败即销毁新 engine，不能留下没有工具的半可用会话；第一次 submit/continue/resume 后不热更新清单。以下示例表示五项能力均启用；实际 `allowed_tools` 必须与当次真实注册清单完全一致，不能保留未注册名称：

```json
{
  "builtin_tools": false,
  "allowed_tools": [
    "mako__files__list",
    "mako__files__read_text",
    "mako__files__write_text",
    "mako__network__fetch",
    "mako__process__exec"
  ]
}
```

`approval_mode` 继续取现有会话设置，但注册 exec 时会按第 3 节收紧。`workspace_root`、路径/网络/进程策略、`host_sandbox`、`escape_hatch_tools`、`mcp_servers`、`skill_dir` 和 worker 都不进入纯 core 配置；core 内置 read/write/http/shell 因 `builtin_tools=false` 不可见。

### 2.2 同线程双轮询

`Session` 只保留一个调度循环。每个 tick 在创建 engine 的 Electron main OS 线程上公平执行：

1. 最多拉取 32 条 `mako_poll_event(run)`，事件照旧发给 renderer；
2. 最多拉取 32 条 `mako_poll_host_tool(engine)`，只把成功交付的 `type=call` 交给 `mako-tools`；
3. 回收已完成的异步执行，把结果 marshal 回同一线程后调用 `mako_complete_host_tool`；
4. 两边均为空且没有待提交结果时才等待现有 poll interval。

不得从 libuv worker、child process 回调或 renderer 调 C ABI；这些回调只把完成项放入 main 线程队列。`action_request` 只是观察事件，绝不能触发执行。事件与工具两边都设每 tick 上限，避免大量输出饿死另一边。

### 2.3 complete、取消与竞态

- `request_id` 是一次执行的唯一键。desktop 维护 `pending` map，调用只启动一次，结果只提交一次。
- 正常成功/失败都用 core 规定的 result envelope；执行异常映射为 `invalid_arguments / conflict / permission_denied / cancelled / timeout / unavailable / failed`，不把堆栈、环境或密钥交给模型。
- 收到 `type=cancel` 后先从 `pending` 移除，再通过 `AbortController`/子进程终止信号停止工作；不得再 complete。文件写入只允许原子 rename 前检查取消，已经提交的副作用不承诺回滚。
- `deadline_ms` 是 core 的最终期限。宿主用它中止仍在运行的工作；若本地工具先超时，可提前 complete 一个 `ok:false/code=timeout`。
- cancel/timeout 后到达的成功结果直接丢弃；若竞态下 `completeHostTool` 返回 `MAKO_ERR_STATE_MISUSE`，按晚到结果处理，不重试、不恢复旧 run。无效 result JSON 留在 pending 的 ABI 语义不用于重跑工具；desktop 必须先本地校验 envelope，序列化缺陷视为宿主 bug。
- 停止/退出仍是 `cancel run -> 同时 drain event/host cancel -> terminal 或 CLOSED -> run_destroy -> engine_destroy`。有活动宿主调用时不能提前销毁 engine。
- poisoned 恢复创建新 engine 后必须重新注册同一清单，再调用 resume。MVP 不承诺进程崩溃跨重启 exactly-once；见待裁决 D3。

complete 的唯一输出形状为：

```json
{"ok":true,"content":{},"summary":"human-readable summary","metadata":{}}
```

或：

```json
{"ok":false,"error":{"code":"failed","message":"safe message","retryable":false,"details":{}}}
```

## 3. 权限模型

core 把宿主工具参数视为不透明 JSON，因此 workspace、URL 和命令细则必须由 `mako-tools` 自己执行；core 的清单 `effect` 与现有审批模式负责“能否投递”。

| 工具 | effect | read-only | on-request | full-access（未注册 exec） |
| --- | --- | --- | --- | --- |
| files list/read | `read_only` | 自动执行 | 自动执行 | 自动执行 |
| files write、network fetch | `side_effect` | 拒绝 | 按 core 既有审批语义询问 | 自动执行 |
| process exec | `side_effect` | 拒绝 | 每次询问 | 不适用；见下文收紧规则 |

纯 core 当前没有 per-tool approval 字段。只要注册 `mako__process__exec`，desktop 就把送给 core 的 `full-access` 收紧为 `on-request`，因此该 engine 的写入、网络和执行都按需确认；UI 同时显示用户选择和真实有效策略。确认仍只发生在 core，desktop 收到 `type=call` 后不叠加第二套审批。用户拒绝前不会收到 `type=call`。命令确认卡必须显示精确的 program、args、cwd、timeout，不接受“允许所有后续命令”。不在 macOS/Windows/Linux 条件编译里复制权限规则；平台差异只留在 Node 的路径/进程实现和可用程序探测中。

### 3.1 workspace 限界

- 工具只接受以 `/` 分隔的 workspace 相对路径，`.` 表示 workspace 根；拒绝绝对路径、空路径、NUL、反斜杠和任何 `..` 段。
- 每次操作都在实际 IO 前解析并校验 canonical parent/target；符号链接、junction 或大小写归一化后逃出 workspace 一律拒绝。不得访问 taskdir、配置、auth、`.ssh`、`.aws` 等凭据路径。
- list/read/write 只操作普通目录或普通文件；不跟随最终符号链接。read 单次最多 256 KiB；list 最多 500 项；write 内容最多 1 MiB并用同目录临时文件 + 原子 rename。
- `write_text.expected_sha256` 防止覆盖并发修改：新文件必须传 `null`，已有文件必须传最近一次 read 返回的 SHA-256；不匹配返回 `conflict`，不部分落盘。
- exec 的 cwd 必须落在 workspace，但 cwd 不是 OS 沙箱。MVP 不声称任意子进程被硬限制在 workspace；其安全边界是无 shell、程序 allowlist、无环境注入以及每次明确确认。

### 3.2 网络限界

- 只支持 `GET`，只接受 `https://`、显式主机、默认 443 端口；拒绝 userinfo、fragment、非 HTTPS、自定义端口和 IP literal。
- desktop 配置给出精确 origin allowlist；请求主机必须命中，默认空列表时不注册 fetch 工具。禁止 wildcard、运行时由模型扩权和任意 Authorization/Cookie/header 注入。
- DNS 每次解析；所有地址都必须是公网地址。拒绝 loopback、私网、link-local、multicast、unspecified 和保留地址，防止 DNS rebinding/SSRF。
- 最多 3 次 redirect，且每一跳重新做完整 URL、origin 和 DNS 校验；响应最多 1 MiB，只返回文本或 JSON，超限/二进制/压缩炸弹失败关闭。

## 4. 首版真实工具清单

清单固定 `schema_version=1`、`provider=mako-tools`。以下是模型可见的完整 input schema；所有 schema 都拒绝额外字段。

### 4.1 `mako__files__list`（read_only，10s）

```json
{
  "type": "object",
  "properties": {
    "path": { "type": "string", "minLength": 1, "description": "Workspace-relative directory using / separators." }
  },
  "required": ["path"],
  "additionalProperties": false
}
```

成功 content：`{"entries":[{"path":"src","type":"directory","size":0}]}`；只列直接子项，按 path 排序，不递归。

### 4.2 `mako__files__read_text`（read_only，10s）

```json
{
  "type": "object",
  "properties": {
    "path": { "type": "string", "minLength": 1, "description": "Workspace-relative UTF-8 text file." },
    "start_line": { "type": "integer", "minimum": 1, "default": 1 },
    "max_lines": { "type": "integer", "minimum": 1, "maximum": 2000, "default": 400 }
  },
  "required": ["path"],
  "additionalProperties": false
}
```

成功 content：`{"text":"...","start_line":1,"end_line":120,"truncated":false,"sha256":"<64 hex>"}`。`sha256` 始终覆盖整文件，即使本次只返回部分行；非 UTF-8 或超出单次字节上限返回失败，不猜编码。

### 4.3 `mako__files__write_text`（side_effect，10s）

```json
{
  "type": "object",
  "properties": {
    "path": { "type": "string", "minLength": 1, "description": "Workspace-relative UTF-8 text file." },
    "content": { "type": "string", "maxLength": 1048576 },
    "expected_sha256": {
      "oneOf": [
        { "type": "string", "pattern": "^[0-9a-f]{64}$" },
        { "type": "null" }
      ],
      "description": "Current file hash, or null only when creating a new file."
    }
  },
  "required": ["path", "content", "expected_sha256"],
  "additionalProperties": false
}
```

成功 content：`{"path":"src/a.js","bytes":123,"sha256":"<64 hex>","created":false}`。不创建父目录，不提供 delete/move/批量写，避免首版扩张。

### 4.4 `mako__network__fetch`（side_effect，30s）

```json
{
  "type": "object",
  "properties": {
    "url": { "type": "string", "format": "uri", "minLength": 1 }
  },
  "required": ["url"],
  "additionalProperties": false
}
```

成功 content：`{"url":"<final url>","status":200,"content_type":"application/json","body":"...","truncated":false}`。非 2xx 仍返回结构化 HTTP 状态，但 `ok:false/code=failed`；不自动把错误页当成功资料。

### 4.5 `mako__process__exec`（side_effect，125s）

```json
{
  "type": "object",
  "properties": {
    "program": { "type": "string", "pattern": "^[A-Za-z0-9._+-]+$", "minLength": 1, "maxLength": 64 },
    "args": {
      "type": "array",
      "maxItems": 64,
      "items": { "type": "string", "maxLength": 4096 }
    },
    "cwd": { "type": "string", "minLength": 1, "description": "Workspace-relative directory using / separators." },
    "timeout_ms": { "type": "integer", "minimum": 100, "maximum": 120000, "default": 30000 }
  },
  "required": ["program", "args", "cwd", "timeout_ms"],
  "additionalProperties": false
}
```

desktop 用 `spawn(program, args, {shell:false, cwd})`，只继承最小非敏感环境，不接收 stdin、不接受模型提供 env。`program` 必须命中宿主配置的 basename allowlist，且解析出的 executable 是普通文件。成功 content：`{"exit_code":0,"signal":null,"stdout":"...","stderr":"...","truncated":false,"duration_ms":120}`；stdout/stderr 合计上限 1 MiB，超限终止并失败。

## 5. 首版主流程

1. 用户沿用现有面板配置 base URL、model 和 key；连接测试仍不携带工作区内容。
2. 用户创建/切换本地会话；desktop 创建 engine，设置 `builtin_tools=false` 并注册当次真实可用的 `mako-tools` 清单。
3. 用户发送文字或已有图片附件；首轮 submit，后续 continue；历史、流式文本和多轮仍由 core 管理。
4. 模型提出工具调用；core 先按 effect/approval mode 发已有确认卡，获准后 desktop 才收到 call。
5. `mako-tools` 在上述边界内真实执行；desktop complete；core 产出已有结果卡并把结构化结果送回下一轮模型。
6. 用户可停止/取消；desktop 同时 drain event 与 host cancel，晚到结果不复活 run。正常终态后可继续多轮。
7. 应用异常 CLOSED 或重启发现 unfinished journal 时，新 engine 先重注册清单再 resume；恢复后的事件继续进入同一对话 UI。

## 6. 视觉与交互约束

Mako 与 Maker 同属品牌家族，只共享中性表面、真实状态、弱边界、适度圆角和克制动效；不复制 Maker 的三栏 CAD/CAM 工作台、设备流程或 Qt 技术栈，也不回到旧 Electron 的高饱和青色风格。Mako 固定使用现有 Electron + React + Koffi FFI，产品性格是安静、可信，界面始终服务于对话与执行。

### 6.1 视觉语义

light/dark 共用同一组语义 token，不机械反色：

| token | Light | Dark | 用途 |
| --- | --- | --- | --- |
| `background` | `#F7F4EE` | `#1D2322` | 应用底色 |
| `surface` | `#FFFEFB` | `#28302E` | 输入、用户消息和工具卡弱表面 |
| `text-primary` | `#273531` | `#F3F1EA` | 正文与关键标签 |
| `accent` | `#24786E` | `#75CBB8` | Mako 主操作、焦点与进行中 |
| `external-effect` | `#C6502E` | `#FF986F` | 写入、网络、执行等外部副作用 |
| `danger` | 独立危险红 | 独立危险红 | 停止、失败及不可逆风险 |

- 珊瑚色不表示普通选中或成功，危险红也不得复用珊瑚色；颜色之外必须同时提供短标签、图标形状或文字状态。
- 正文对比度至少 4.5:1，必要交互边界、焦点和状态图形至少 3:1；禁用态仍须可读。
- 字体使用许可明确、可跨端分发的 `Source Sans 3 + Source Han Sans SC`，代码和参数使用 `Source Code Pro`，均走 OFL 许可资源；不得把 Avenir Next 当作统一可分发字体。
- 常规反馈控制在 120-180ms，展开/面板切换控制在 180-240ms；不以动画掩盖等待、取消或失败，并完整支持 `prefers-reduced-motion`。

### 6.2 对话与工具时间线

- 复用现有 `Conversation`、`EventItem`、`Composer`、`ModelAccessPanel` 和错误卡结构，只补充语义 token、工具卡字段和状态，不做全量 UI 重写。
- 助手正文保持无气泡，依靠排版和留白形成阅读节奏；用户输入使用弱 `surface` 气泡。工具调用按发生顺序进入同一时间线，不增加永久右栏。
- 工具卡默认显示：工具名、`读取 / 写入 / 网络 / 执行` 类型、目标、真实状态和结果摘要；参数、stdout/stderr 与完整结构化结果按需展开，默认不倾倒大段 JSON。
- 确认卡必须用明确短标签显示决策对象：exec 展示 `program / args / cwd / timeout`，文件工具展示 workspace 相对目标与读写类型，网络工具展示精确 origin。批准、拒绝、停止等关键动作保留文字，不使用纯图标。
- `action_request` 只能显示“请求/等待确认”，host call 交付后才显示“执行中”，收到真实 result/cancel/terminal 后才显示完成、已取消或失败；不得预写成功或虚构进度。

### 6.3 运行与停止反馈

- Composer 的发送按钮在回合运行时原位切换为带“停止”短标签的危险态按钮，避免布局跳动；点击后进入“停止中”，继续展示 core/host 的真实 drain 状态，不能立即伪装回 idle。
- 外部副作用卡使用珊瑚语义提示风险，停止和失败使用危险红；读取与正常完成保持中性或 Mako 青绿，不用满卡高饱和底色制造噪声。
- 模型配置、凭证状态、连接错误和重试继续复用现有面板与结构化错误卡，不为 host tools 新建第二套设置或错误中心。
- 本期验收不截图、不录屏；最终配色密度、圆角、动效手感及确认/停止交互由用户在真实 Electron 应用中验收。

## 7. 最小验证与验收

文档放行后实现作为一个事务完成，不拆 requirements/design/tasks 三件套。最小检查为：

- 单元：23 符号声明；host poll 两步缓冲不丢消息；create 后注册顺序；所有重建/resume 路径不漏注册；`builtin_tools=false`、精确 `allowed_tools` 与 exec 启用时的有效审批收紧。
- 单元：五个 schema/参数校验；路径穿越、绝对路径、symlink 逃逸、凭据目录、hash 冲突；URL scheme/origin/DNS/redirect/大小；exec allowlist、shell=false、cwd、env、输出/超时。
- 单元：同一调度 tick 公平拉 event/host；call 只执行一次；complete 成功/失败；cancel-before-dispatch、cancel-in-flight、timeout、late/duplicate result、无效 envelope。
- 集成：真实当前 dylib + 本地 fake OpenAI server + 临时 workspace；完成“读 -> 写 -> 结果 -> 下一轮模型”、GET 本地 fake（测试专用 origin/IP 注入）、无害 child process、取消和 resume。断言 `action_request` 不触发执行，拒绝时 host poll 为空。
- 回归：现有文字/图片、多轮、审批卡、结果卡、队列、模型配置和结构化错误测试；`npm run test:unit`、`npm run test:integration`、`npm run build`。
- 验收只看命令输出、状态/事件和 Git 记录；不截图、不录屏、不调用真实付费模型。测试固定 fake key，日志/结果不得含 key、环境变量值或工作区外内容。

通过标准：配置模型 -> 本地会话 -> 文字/图片 -> 多轮 -> 至少一次真实文件、网络、执行工具 -> 结构化结果 -> 停止/取消 -> 恢复全链闭环；core 内置工具未暴露，没有 sidecar、Qt、遗留引擎或平台权限分支。

## 8. 待裁决（含推荐默认值）

- **D1 网络默认范围**：推荐 `allowed_origins=[]`，未配置时不注册 fetch；由用户在配置文件显式加入精确 HTTPS origin。若希望开箱联网，可改为任意公网 HTTPS，但 SSRF 外的内容外传面会明显扩大。
- **D2 exec 默认 allowlist**：推荐首版仅 `git`、`rg` 和项目已实际使用的构建命令 basename，按配置显式增加；只要注册 `mako__process__exec`，desktop 就把有效审批模式收紧为 `on-request`，确保命令逐次确认。待 core 提供正式 per-tool policy 后才评估缩小收紧范围，不自行扩 ABI。
- **D3 崩溃恢复语义**：推荐 MVP 明确为 at-least-once，不增加持久化执行账本；read/fetch 可重放，write 依 `expected_sha256` 防重复，exec 在 resume 后必须再次确认。只有出现不可幂等设备/付费动作时，才升级为持久化幂等账本。

若接受以上推荐值，当前无其它架构阻塞点。
