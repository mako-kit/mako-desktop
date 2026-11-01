# mako-desktop × mako-core v8 — 任务（tasks）

> 对应 `requirements.md` / `design.md`。状态：**已实现并通过本轮验收（2026-11-01）。**
> 勾选表示已在工作区落地并有对应测试/证据；未勾选项均注明原因，不把计划写成结果。

## 0. 审核与隔离

- [x] 0.1 总架构审核 requirements/design/tasks，明确放行。
- [x] 0.2 裁决 D1：采用 env-only，移除 safeStorage/密钥持久化。
- [x] 0.3 未把 credential-store、`api_key` 配置或密钥文件混入实现/提交。
- [x] 0.4 dylib 与 v8 头文件一致；20 个导出符号。
  `libmako_core.dylib` SHA-256 `9f93495730416a9eb23accc177042dd54a3310405d1b5c4fcbc3f41175fb3952`。
- [x] 0.5 当前环境未提供真实 `MAKO_API_KEY`；实机证据固定使用 fake key + 本地 fake endpoint。

## 1. 绑定完整性

- [x] 1.1 `binding.js` 声明全部 20 个 `mako_*` 函数。
- [x] 1.2 导出全部枚举与常量：error/poll/status/decision、
  `MAKO_STEER_INJECTED`、`MAKO_EXPORT_ALL`。
- [x] 1.3 所有字符串用 UTF-8 `Buffer.byteLength` 计算长度。
- [x] 1.4 实现统一两步缓冲；区分 `POLL_BUFFER_TOO_SMALL` 与
  `MAKO_ERR_BUFFER_TOO_SMALL`。
- [x] 1.5 实现 `next_run` 的 `POLL_OK/EMPTY` 语义，不按 `MAKO_OK` 判断。
- [x] 1.6 实现 v8 图片帧编码器；空帧 `count=0`。
- [x] 1.7 错误翻译统一走同线程 `last_error`，不记录 key/config。
- [x] 1.8 测试：20 符号、字节长度、缓冲区、next_run、空图片帧、错误翻译。
- _覆盖：R0_

## 2. 配置与密钥收口

- [x] 2.1 非敏感配置字段限定为 `base_url`、`model`、`taskdir`、`workspace`。
- [x] 2.2 API key 只读 `process.env.MAKO_API_KEY`；不写 config JSON、
  safeStorage、renderer/preload、日志或测试快照。
- [x] 2.3 删除 `credential-store.js`、配置页密钥输入、`storedApiKey` 兜底、
  env 回写及相关路径。
- [x] 2.4 缺少 key 时进入明确错误态，不回显用户输入过的 key。
- [x] 2.5 测试：config 禁止 `api_key`；preload/renderer 无 key 通道。
- _覆盖：R6、D1_

## 3. session 生命周期

- [x] 3.1 启动：`engine_create`；失败显示诊断；成功后读取 `task_status`。
- [x] 3.2 入口分发：IDLE → submit；终态 → continue_task；RUNNING → 不新提交。
- [x] 3.3 poll 驱动：OK 转发事件；EMPTY 异步让出；CLOSED 清理 run 并结束本轮。
- [x] 3.4 `done`/`error` 后回到可输入态，保留 engine 以支持多轮。
- [x] 3.5 取消：`cancel` 发信号后继续 drain 到终态 + CLOSED；完成前禁止下一轮。
- [x] 3.6 poisoned：未见终态 CLOSED → run_destroy → engine_destroy →
  同 taskdir engine_create → status RUNNING → resume。
- [x] 3.7 自动恢复上限一次；恢复后的 run 再异常进入 fatal，不无限重建。
- [x] 3.8 单活动 run/单 engine；销毁序、句柄失效保护、退出前 shutdown 清理。
- [x] 3.9 测试：三态入口、poll、取消、恢复、销毁序、单活动 run、退出清理。
- _覆盖：R1、R4_

## 4. renderer 事件模型

- [x] 4.1 reducer 支持 `text_delta`：累积当前 run 的临时流式文本。
- [x] 4.2 reducer 支持 `stream_reset`：清空临时预览。
- [x] 4.3 `text` 落正式助手消息；`done.answer` 与最近 `text` 去重。
- [x] 4.4 `action_request` + 同 `call_id` 的 `need_confirm` 合并为一张确认卡。
- [x] 4.5 确认卡批准/拒绝 → IPC → `mako_decide`；等待期间可取消。
- [x] 4.6 `action_result` 显示摘要与错误标记；error/done 终态不丢历史。
- [ ] 4.7 取消态由本地 `cancelRequested` 标记。
  未采纳：实现直接显示 core 的 `run cancelled`，生命周期只认 `error` + `POLL_CLOSED`，
  不维护本地取消标记，也不解析错误字符串决定生命周期。
- [x] 4.8 保持 markdown sanitize 链；用户消息纯文本；CSP 不放宽。
- [x] 4.9 测试：delta/reset、去重、确认合并、取消/错误态、markdown 安全。
- _覆盖：R2、R3_

## 5. TaskMemo 与 v8 入口

- [x] 5.1 `export` 两步缓冲 + `MAKO_EXPORT_ALL`。
- [x] 5.2 `load` 到空 target taskdir，返回 engine；只查 `task_status`，不假设事件重放。
- [ ] 5.3 `submit_input` / `continue_task_input` 空帧接入。
  已绑定两者并实测 `submit_input` 空帧；`continue_task_input` 仅完成绑定，未单独实调。
- [x] 5.4 测试：export → load 往返；load 不产生伪造历史。
- _覆盖：R0、R5_

## 6. 集成验收

- [x] 6.1 本地 fake OpenAI-compatible server 支持普通 JSON 与 SSE 流。
- [x] 6.2 真实 dylib：创建 engine，`task_status == IDLE`。
- [x] 6.3 两轮文本：第一轮 submit，第二轮 continue_task，验证上下文。
- [x] 6.4 工具审批：action_request + need_confirm → approve → action_result → done。
- [x] 6.5 拒绝路径：reject → 工具不执行 → 产生合理终态/错误。
- [x] 6.6 取消：drain 到 error + CLOSED，再开下一轮。
- [x] 6.7 export/load，空图片帧（`submit_input`）。
- [x] 6.8 `npm run test:unit` 46/46、`npm run test:integration` 4/4 全绿。
- [x] 6.9 `npm run build` 通过。
- _覆盖：R1–R5、R7_

## 7. 实机 dogfood

- [x] 7.1 真实 Electron 37.10.3 + 真实 dylib 启动；保留启动日志。
- [x] 7.2 fake server 确定性闭环截图：提交 → text_delta → 最终 text → 工具请求 →
  审批卡 → 批准 → action_result → done。
- [ ] 7.3 拒绝路径截图。
  真实 dylib 集成测试已覆盖 reject（工具不执行、summary=`user rejected`），无 Electron 截图。
- [ ] 7.4 取消路径截图/日志。
  真实 dylib 集成测试已覆盖 cancel drain 与下一轮，无 Electron 截图。
- [ ] 7.5 若 `MAKO_API_KEY` 可用：真实 OpenAI 兼容 endpoint 手动跑一轮。
  当前环境未提供真实 key；本轮只有 fake endpoint 证据，未验证真实 provider。
- [x] 7.6 检查 UI：无重复确认卡、无文本闪回、输入框不被 loading 撑高、
  取消后不卡死、错误可读。
- [x] 7.7 安全扫描：key 不在 repo、日志、截图、交换区、renderer state。
- _覆盖：R1–R7_

## 8. dogfood 反馈与收口

- [x] 8.1 按 design §10 表整理 C ABI 实战问题；补上实测新增项。
- [x] 8.2 标注阻塞/非阻塞、壳侧缓解、建议 owner；未自行改 core。
- [x] 8.3 按工程准则第十三条自 review loop：结构、边界、测试、安全、
  错误路径、证据完整性。
- [x] 8.4 D1 已按 env-only 收口，未把未批准改动混入提交。
- [x] 8.5 本地 commit 固化；**严禁 push**。

## 9. 完成定义

1. v8 20 个 ABI 函数全部绑定并测试；
2. 真实 dylib + 真实 Electron 的最小闭环可复现；
3. 流式文本、动作、审批有 Electron 实机证据；拒绝、取消、恢复有真实 dylib 集成测试；
4. `test:unit`、`test:integration`、`build` 全绿；
5. 无 key 泄漏，D1 已按 env-only 落地；
6. dogfood 问题清单已交总架构；
7. 本地 commit 完成，未 push。
