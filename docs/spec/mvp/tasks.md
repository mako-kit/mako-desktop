# mako-desktop × mako-core v8 — 任务（tasks）

> 对应 `requirements.md` / `design.md`。状态：**待总架构审核，放行前不执行。**
> 前置：v8 `mako_core.h`、已构建 dylib、现有 koffi/React 栈；不新增依赖。

## 0. 审核与隔离

- [ ] 0.1 总架构审核 requirements/design/tasks，明确放行。
- [ ] 0.2 裁决 D1：移除 safeStorage/密钥持久化，或拆独立 spec。
- [ ] 0.3 在 D1 裁决前，保留现有未提交改动原状；不 add、不 commit、不覆盖。
- [ ] 0.4 确认 dylib 路径与 v8 头文件一致；记录版本/哈希。
- [ ] 0.5 确认运行环境是否提供 `MAKO_API_KEY`；只记录是否提供，不记录值。

## 1. 绑定完整性

- [ ] 1.1 `binding.js` 声明全部 20 个 `mako_*` 函数，补齐现有 13 个之外的：
  `submit_input`、`continue_task_input`、`steer`、`enqueue`、
  `cancel_queued`、`queue_snapshot`、`next_run`。
- [ ] 1.2 导出全部枚举与常量：error/poll/status/decision、
  `MAKO_STEER_INJECTED`、`MAKO_EXPORT_ALL`。
- [ ] 1.3 所有字符串用 UTF-8 `Buffer.byteLength` 计算长度。
- [ ] 1.4 实现统一两步缓冲；区分 `POLL_BUFFER_TOO_SMALL` 与
  `MAKO_ERR_BUFFER_TOO_SMALL`。
- [ ] 1.5 实现 `next_run` 的 `POLL_OK/EMPTY` 语义，不按 `MAKO_OK` 判断。
- [ ] 1.6 实现 v8 图片帧编码器；空帧 `count=0`。
- [ ] 1.7 错误翻译统一走同线程 `last_error`，脱敏 key/config。
- [ ] 1.8 测试：20 符号、字节长度、缓冲区、next_run、空图片帧、错误翻译。
- _覆盖：R0_

## 2. 配置与密钥收口

- [ ] 2.1 非敏感配置字段限定为 `base_url`、`model`、`taskdir`、`workspace`。
- [ ] 2.2 API key 只读 `process.env.MAKO_API_KEY`；不写入 config JSON、
  safeStorage、renderer/preload、日志或测试快照。
- [ ] 2.3 若 D1 裁决移除持久化：删除 `credential-store.js`、配置页密钥输入、
  `storedApiKey` 兜底、env 回写及相关测试；保留非敏感配置页。
- [ ] 2.4 缺少 key 时进入明确错误态，不回显用户输入过的 key。
- [ ] 2.5 测试：config 不含 api_key；preload/renderer 无 key 通道；日志脱敏。
- _覆盖：R6、D1_

## 3. session 生命周期

- [ ] 3.1 启动：`engine_create`；失败显示诊断；成功后读取 `task_status`。
- [ ] 3.2 入口分发：IDLE → submit；终态 → continue_task；RUNNING → 不新提交。
- [ ] 3.3 poll 驱动：OK 转发事件；EMPTY 异步让出；CLOSED 清理 run 并结束本轮。
- [ ] 3.4 `done`/`error` 后回到可输入态，保留 engine 以支持多轮。
- [ ] 3.5 取消：`cancel` 发信号后继续 drain 到终态 + CLOSED；完成前禁止下一轮。
- [ ] 3.6 poisoned：未见终态 CLOSED → run_destroy → engine_destroy →
  同 taskdir engine_create → status RUNNING → resume。
- [ ] 3.7 自动恢复上限；二次异常进入 fatal，不无限重建。
- [ ] 3.8 单活动 run/单 engine；销毁序和句柄失效保护。
- [ ] 3.9 测试：三态入口、poll、取消、恢复、销毁序、单活动 run。
- _覆盖：R1、R4_

## 4. renderer 事件模型

- [ ] 4.1 reducer 支持 `text_delta`：累积当前 run 的临时流式文本。
- [ ] 4.2 reducer 支持 `stream_reset`：清空临时预览。
- [ ] 4.3 `text` 落正式助手消息；`done.answer` 与最近 `text` 去重。
- [ ] 4.4 `action_request` + 同 `call_id` 的 `need_confirm` 合并为一张确认卡。
- [ ] 4.5 确认卡批准/拒绝 → IPC → `mako_decide`；等待期间可取消。
- [ ] 4.6 `action_result` 显示摘要与错误标记；error/done 终态不丢历史。
- [ ] 4.7 取消态由本地 cancelRequested 标记，不解析 core 错误字符串。
- [ ] 4.8 保持 markdown sanitize 链；用户消息纯文本；CSP 不放宽。
- [ ] 4.9 测试：delta/reset、去重、确认合并、取消/错误态、markdown 安全。
- _覆盖：R2、R3_

## 5. TaskMemo 与 v8 入口

- [ ] 5.1 `export` 两步缓冲 + `MAKO_EXPORT_ALL`。
- [ ] 5.2 `load` 到空 target taskdir，返回 engine；只查 `task_status`，不假设事件重放。
- [ ] 5.3 `submit_input` / `continue_task_input` 空帧接入。
- [ ] 5.4 测试：export → load 往返；空帧可提交；load 不产生伪造历史。
- _覆盖：R0、R5_

## 6. 集成验收

- [ ] 6.1 本地 fake OpenAI-compatible server 支持普通 JSON 与 SSE 流。
- [ ] 6.2 真实 dylib：创建 engine，`task_status == IDLE`。
- [ ] 6.3 两轮文本：第一轮 submit，第二轮 continue_task，验证上下文。
- [ ] 6.4 工具审批：action_request + need_confirm → approve → action_result → done。
- [ ] 6.5 拒绝路径：reject → 工具不执行 → 产生合理终态/错误。
- [ ] 6.6 取消：drain 到 error + CLOSED，再开下一轮。
- [ ] 6.7 export/load，空图片帧。
- [ ] 6.8 `npm run test:unit`、`npm run test:integration` 全绿。
- [ ] 6.9 `npm run build` 通过。
- _覆盖：R1–R5、R7_

## 7. 实机 dogfood

- [ ] 7.1 真实 Electron + 真实 dylib 启动；保留启动日志。
- [ ] 7.2 fake server 确定性闭环截图：提交 → text_delta → 最终 text → 工具请求 →
  审批卡 → 批准 → action_result → done。
- [ ] 7.3 拒绝路径截图。
- [ ] 7.4 取消路径截图/日志。
- [ ] 7.5 若 `MAKO_API_KEY` 可用：真实 OpenAI 兼容 endpoint 手动跑一轮，
  单独记录证据并脱敏。
- [ ] 7.6 检查 UI：无重复确认卡、无文本闪回、输入框不被 loading 撑高、
  取消后不卡死、错误可读。
- [ ] 7.7 安全扫描：key 不在 repo、日志、截图、交换区、renderer state。
- _覆盖：R1–R7_

## 8. dogfood 反馈与收口

- [ ] 8.1 按 design §10 表整理 C ABI 实战问题；补上实测新增项。
- [ ] 8.2 标注阻塞/非阻塞、壳侧缓解、建议 owner；不自行改 core。
- [ ] 8.3 按工程准则第十三条自 review loop：结构、边界、测试、安全、
  错误路径、证据完整性。
- [ ] 8.4 确认 D1 处置已完成，未把未批准改动混入提交。
- [ ] 8.5 本地 commit 固化；**严禁 push**。

## 9. 完成定义

满足以下全部条件才算完成：

1. v8 20 个 ABI 函数全部绑定并测试；
2. 真实 dylib + 真实 Electron 的最小闭环可复现；
3. 流式文本、动作、审批、拒绝、取消、恢复均有证据；
4. `test:unit`、`test:integration`、`build` 全绿；
5. 无 key 泄漏，D1 已裁决；
6. dogfood 问题清单已交总架构；
7. 本地 commit 完成，未 push。
