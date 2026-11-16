# mako-desktop V1 · 壳能力接面（core v8 全能力）— Requirements

> 上位依据：`xt-line/docs/工程准则.md`；`mako-kit/docs/arch/review原则.md`（第二条壳零业务逻辑、第十四条配置统一、第十五条应用层不读内核、第十六条依赖由架构代办）；`mako-core/include/mako_core.h`（v8，唯一对接面）。
> 前置：MVP（`docs/spec/mvp/`）已交付——20 个符号全绑定，submit → action_request → need_confirm → approve → action_result → text_delta → text → done 实机闭环通过。
> 本期一句话：**binding 不缺，缺产品面**——把 v8 已有能力做成用户能用的界面，壳仍零业务逻辑。

## 0. 已对齐的裁决（2026-11-02，用户确认）

| # | 问题 | 裁决 |
|---|---|---|
| A1 | 历史查看 | `mako_load`/`mako_resume` 不重放事件；壳解析 TaskMemo 或自存转录都违反第十五条。**本期不做历史回放**，记为 core 需求 K1 |
| A2 | 审批“记住选择” | 审批策略只在 core（头文件“Approval policy remains entirely inside core”）。**不做按工具记住**；改为会话级 `approval_mode` 切换，由 core 执行。按工具记住记为 core 需求 K3 |
| A3 | Skills/MCP 开关存储 | 写在本应用 `app.getPath('userData')/mako.config.json` 的条目上（`enabled: false`），壳传给 core 前过滤并剥除该字段；其它宿主配置不参与 |
| A4 | 打包 | 本期只做 dylib / worker 的运行时定位与启动自检；打包工具（electron-builder）按第十六条由架构安装后再出包 |

## 1. 能力归属总表

| 能力 | binding 已具备，只差 UI | 需改 binding | 需 core 支持（只记录，不改 core） |
|---|---|---|---|
| 会话新建/切换/恢复、状态呈现 | `engineCreate`/`engineDestroy`/`taskStatus`/`resume` | 无 | K1 事件回放（历史查看） |
| 图片输入 | `submitInput`/`continueTaskInput` | **修 `encodeImages` 字段顺序**（MVP 只发空帧未暴露：`data_len` 误写在 mime 之前，非空 mime 时 core 报 `truncated image frame`） | 无 |
| steer 三种去向、队列、next_run | `steer`/`enqueue`/`cancelQueued`/`queueSnapshot`/`nextRun`/`STEER_INJECTED` | 无 | K2 steer 注入后无对应事件（壳只能凭返回值标记） |
| 审批 | `decide` + `need_confirm` 事件 | 无 | K3 按工具记住决定；K4 `need_confirm` 不带风险/影响说明 |
| 工具结果卡片 | `action_result` 事件 | 无 | K5 错误无结构化 reason（worker 缺失只能靠启动自检提示） |
| Skills/MCP 管理 | engine config 的 `mcp_servers`/`skill_dir` | 无 | K6 无“已装配能力”运行时查询 api |
| 运行时定位 | `createBinding({ libraryPath })` 已接受显式路径 | 无（默认路径函数保留作开发兜底） | K7 无 `mako_abi_version()`（dogfood N8） |

结论：binding 只有一处缺陷修复（`encodeImages` 帧字段顺序，按头文件 `kind | mime_len | mime | data_len | data`），接口不变；其余工作在 main / preload / renderer / config。

## 2. 功能需求

### R1 会话：新建、切换、恢复、状态
- R1.1 侧栏列出会话（名称、创建时间）；当前会话高亮并显示 core 状态（`mako_task_status` 七值的中文标签）。
- R1.2 “新建会话”：创建独立 taskdir，成为当前会话。
- R1.3 切换会话：仅在当前会话无活动回合时允许（单 engine/run 纪律）；切换 = 销毁当前 engine → 为目标 taskdir 新建 engine。切换后对话区清空，并显示“该会话历史暂不可显示（core 尚未提供回放）”。
- R1.4 恢复：目标会话状态为 RUNNING 时显示“恢复”，调用 `mako_resume`（既有 MVP 行为，延伸到每个会话）。
- R1.5 非当前会话只显示名称，不显示状态（避免为读状态同时开多个 engine，也不自存状态副本）。
- R1.6 兼容：MVP 时期的 taskdir（配置项 `taskdir` 或 `userData/task`）作为“默认会话”出现在列表中，不迁移、不改动。
- 验收：新建两个会话各发一轮，切换回第一个后 `task_status` 为 DONE 且可继续一轮（集成测试）；活动回合中切换被拒绝并提示；会话列表重启后保留。

### R2 图片输入
- R2.1 输入框附件按钮打开系统选图框（png/jpg/jpeg/gif/webp，可多选）；所选图片在输入框上方显示缩略图，可单张移除。
- R2.2 发送时随消息提交：首轮用 `mako_submit_input`，后续用 `mako_continue_task_input`；无图片时保持现有文本入口。
- R2.3 用户消息气泡中显示随附缩略图。
- R2.4 配置 `image_support` 为 false 时附件按钮禁用，提示需在 `mako.config.json` 开启 `image_support`（且模型需支持图片）。
- R2.5 安全：main 只接受由本进程选图框返回过的路径；renderer 传入的其它路径一律拒绝（core 对宿主图片路径不做 read_paths 检查，头文件明确“host is responsible”）。
- R2.6 数量/大小上限由 core 判定；被拒绝时显示 core 的 `mako_last_error` 原文，壳不复制上限规则。
- 验收：集成测试中带 1 张图提交，fake 模型收到的请求包含图片内容块；伪造未选过的路径提交被 main 拒绝；`image_support=false` 时按钮禁用（renderer 状态测试）。

### R3 打断与队列
- R3.1 回合运行中输入框保持可用，提供两个动作：“插入当前回合”（`mako_steer`）与“排队”（`mako_enqueue`）；停止按钮独立存在。
- R3.2 steer 三种去向在 UI 上区分：
  - 已注入（返回 `STEER_INJECTED`）：用户气泡标注“已插入当前回合”；
  - 降级入队（返回队列 id）：提示“回合已结束，已转入队列 #id”，该条出现在队列面板；
  - 拒绝（调用返回错误）：提示“未能插入：<last_error 原文>”，输入内容回填输入框。
- R3.3 队列面板显示 `mako_queue_snapshot`（core 唯一真相）的条目，head 在前；每条可“取消”（`mako_cancel_queued`），返回未移除时提示“已开始执行或不存在”。
- R3.4 一个 run 到达终态后，壳调用 `mako_next_run`；拿到 run 即继续驱动（用户气泡显示该队列条目的 goal，标注“来自队列”），直到 `POLL_EMPTY`。
- R3.5 空闲时“排队”：按头文件语义 core 会立即排空为后续 run，壳同样经 `mako_next_run` 取得并驱动。
- R3.6 队列在内存中、重启即失（头文件语义）；面板标注“重启后清空”。
- 验收：集成测试——运行中 steer 返回 `STEER_INJECTED` 且该文本进入下一次模型请求；运行中排队两条，取消一条，另一条在当前 run 结束后自动执行并 done；终态后 steer 返回队列 id。

### R4 审批
- R4.1 确认卡显示：工具名、参数（格式化 JSON，长参数可折叠）、call_id、当前会话审批模式。
- R4.2 批准/拒绝经 `mako_decide`；决定后按钮锁定并显示“已批准/已拒绝”。
- R4.3 会话级审批模式切换：只读 / 按需确认 / 完全访问（`approval_mode` = read-only / on-request / full-access）。空闲时切换立即重建 engine 生效；运行中切换在本回合结束后生效，并提示。选择“完全访问”需二次确认。
- R4.4 不做“记住选择”（A2）；不做壳侧风险说明（K4）。
- 验收：集成测试——full-access 下写文件工具不出现 `need_confirm` 直接执行；on-request 下出现确认卡；模式随会话保存，重启后保持。

### R5 工具执行结果
- R5.1 `action_result` 按 `is_error` 渲染成功卡/失败卡；卡头显示同 `call_id` 的工具名。
- R5.2 启动自检：main 解析 worker 路径（见 R7）并检查存在；不存在时顶部常驻警告“未找到 mako-worker：需要沙箱执行的工具会失败”，附尝试过的路径与修复方法（设置 `MAKO_WORKER_PATH` 或重新构建 core）。实测：`read_file` 不经 worker，缺 worker 时仍成功；`write_file` 返回 `is_error`。
- R5.3 警告存在时，失败卡追加一行“可能原因：未找到 mako-worker（见顶部提示）”。壳**不解析** summary 文案判断原因。
- 验收：renderer 状态测试——成功/失败卡样式与工具名关联；worker 缺失诊断 + 失败结果时出现提示行；集成测试——worker 路径不存在时自检产出 `worker-missing` 诊断。

### R6 Skills / MCP 管理
- R6.1 设置面板“能力”页列出共享配置中的 `mcp_servers`（name、command、args、env 变量**名**、effect）与 `skill_dir`（路径、目录是否存在）。env 只显示变量名，不显示值。
- R6.2 每项有开关；切换写回本应用 `app.getPath('userData')/mako.config.json`（只改该条目的 `enabled` / 顶层 `skill_enabled`，其余字段原样保留）。
- R6.3 传给 core 前：过滤 `enabled === false` 的 MCP 条目并剥除 `enabled` 字段（core 的 `CabiMcpServer` 为 `deny_unknown_fields`）；`skill_enabled === false` 时不传 `skill_dir`。
- R6.4 生效时机：空闲时立即重建当前会话 engine；运行中在本回合结束后生效，面板显示“待生效”。
- R6.5 显示的是“配置了什么”，不是“core 实际装配成功了什么”（K6）；面板明确标注。
- 验收：config 单测——过滤/剥除/写回保留未知字段；集成测试——含 `enabled:false` 条目的配置能成功创建 engine（未剥除时 core 会拒绝）。

### R7 运行时定位（打包前置）
- R7.1 dylib 解析顺序：`MAKO_CORE_LIB` → 打包资源目录 `process.resourcesPath/mako/` → 开发路径（`../mako-core/target/release/`）。
- R7.2 worker 解析顺序：`MAKO_WORKER_PATH` → 打包资源目录 → 开发路径；解析结果显式写入 engine config 的 `worker_path`。
- R7.3 解析失败（dylib 不存在）时进入 fatal，并列出全部尝试路径。
- R7.4 打包配置（electron-builder 的 extraResources 指向 `resources/mako/`）待依赖安装后实施（A4）。
- 验收：runtime-paths 单测覆盖三种来源的优先级与“全部缺失”；实机启动日志打印解析结果。

## 3. 非目标
- 历史回放、按工具记住审批、风险说明、已装配能力查询、ABI 版本校验（均为 core 需求，见 §4）。
- 多窗口、多 engine 并行。
- 修改 mako-core、替换 koffi、引入第二套 IPC、发明新协议格式。
- 出安装包（A4）。

## 4. 记给 core 的需求（不改 core，交总架构转引擎 owner）
| # | 需求 | 现状影响 |
|---|---|---|
| K1 | 事件回放 api（已完成 journal → 事件流），供壳显示历史 | 切换会话后无法显示旧对话 |
| K2 | steer 注入成功后发出对应事件（如 `user_input`），带 run_id/seq | 壳只能凭返回值标注，无法确认注入落在哪一步 |
| K3 | 按工具/按规则记住审批决定（策略在 core） | 只能整体切换 approval_mode |
| K4 | `need_confirm` 带风险等级/影响说明（effect、涉及路径） | 确认卡只能展示原始参数 |
| K5 | `error` / `action_result` 带结构化 reason（cancelled / worker_missing / timeout …） | 失败原因只能靠启动自检间接提示 |
| K6 | 已装配能力查询（工具、MCP、skill 的实际加载结果） | 管理面只能显示配置 |
| K7 | `mako_abi_version()`（dogfood N8） | dylib 与头文件错配只能靠符号探测 |
| K8 | run 终态后自动起的后续 run 与 `POLL_CLOSED` 之间有时间窗：此刻 `mako_next_run` 可能仍为 `POLL_EMPTY`（实测：终态后队列快照已少一项、status=RUNNING，稍后才取得 run）。建议文档化，或在 CLOSED 之前就让 `next_run` 可取 | 壳需在“快照非空或 RUNNING”时有限等待重取（`Session.awaitNextRun`，上限 2s），否则后续 run 无人 poll |

## 5. 总验收
1. `npm run test:unit`、`npm run test:integration` 全绿（集成测试用真实 dylib + worker + fake model）。
2. `npm run build` 通过。
3. `npm run evidence` 在真实 Electron 中走通：新建会话 → 带图提交 → 运行中 steer → 排队并取消一条 → 审批 → 结果卡 → done，日志落交换区。
4. 每个里程碑本地 commit，提交信息附验收命令；交换区交付报告含命令与真实输出。
