# mako-desktop MVP — 任务（tasks）

> 对应 requirements / design。按依赖顺序。每条标注覆盖需求。
> 前置：core v3 C ABI 已验收（dylib + `mako_core.h`）。
> 验证门槛：绑定层单测 + 对真实 dylib 冒烟绿；壳零业务逻辑经 review 门禁。

- [ ] 1. 工程骨架
  - [ ] 1.1 `electron` 应用脚手架：main / renderer / preload（contextIsolation 开，渲染进程不碰 node）
  - [ ] 1.2 依赖：electron、koffi（或等价 FFI）；指向 `../mako-core/target/release/libmako_core.{dylib,so,dll}`
  - [ ] 1.3 构建/运行脚本（手动跑，不进自动 UI 测试）
  - _需求：0_

- [ ] 2. 绑定层 binding.js（唯一碰 C ABI 处）
  - [ ] 2.1 koffi 声明全部 `mako_*` + 错误码/状态码/poll 码常量（对齐 `mako_core.h`）
  - [ ] 2.2 长度前缀出参辅助 `callWithOutBuf`（poll/export/last_error 共用：先查长度再按长度取）
  - [ ] 2.3 入参 Buffer.from(utf8)+len；句柄 opaque pointer 保存在主进程、不序列化/不过 IPC
  - [ ] 2.4 守契约：句柄线程亲和（全在主进程）、taskdir 单 engine、销毁序 run→engine
  - [ ] 2.5 绑定层不解析事件语义、不自建会话状态
  - _需求：0_

- [ ] 3. 会话层 session.js（poll 驱动 + 入口分发）
  - [ ] 3.1 `engineCreate`（config 主进程组装；api_key 只走 env、不进 config/IPC）；缺 key 明确报错
  - [ ] 3.2 `runTurn`：读 `mako_task_status` 选 submit（IDLE）/ continue_task（终态）/ 提示 resume（RUNNING）
  - [ ] 3.3 `drive`：poll 循环，OK 推事件给渲染 / EMPTY await sleep 让出 / CLOSED 结束本轮
  - [ ] 3.4 一轮终态后回到可输入态，不退应用
  - _需求：1_

- [ ] 4. 确认与取消
  - [ ] 4.1 `need_confirm` 事件 → 渲染显示 → 用户批准/拒绝 → `mako_decide(APPROVE/REJECT)`
  - [ ] 4.2 `mako_cancel` 只发信号；drive 继续 drain 到 `error "run cancelled"` + CLOSED 才回可输入态
  - [ ] 4.3 取消 drain 完成后可立即下一轮；确认等待期也能取消
  - [ ] 4.4 不自判确认（用 core 的 need_confirm 事件）
  - _需求：3、4_

- [ ] 5. poisoned 恢复
  - [ ] 5.1 poll 未见终态即 CLOSED → 判 poisoned
  - [ ] 5.2 恢复序：run_destroy → engine_destroy → 同 taskdir engine_create → status==RUNNING → resume
  - [ ] 5.3 不对 poisoned engine 重试 submit/continue
  - _需求：5_

- [ ] 6. 渲染进程 UI（零业务）
  - [ ] 6.1 对话流：按 event.type 渲染 text/action_request/action_result(标error)/need_confirm/done/error，保序
  - [ ] 6.2 输入框 → IPC submit；确认按钮 → IPC decide；取消按钮 → IPC cancel
  - [ ] 6.3 渲染进程不 parse 定状态、不拼历史、不判确认
  - _需求：2、3_

- [ ] 7. 验收（轻）
  - [ ] 7.1 绑定冒烟：加载真实 dylib，engine_create + task_status 返回 IDLE
  - [ ] 7.2 两轮对话共享上下文（status 分发 + 事件渲染，经 core continue_task）
  - [ ] 7.3 确认 批准/拒绝 两路
  - [ ] 7.4 取消后 drain 到 error "run cancelled" + CLOSED，再可下一轮
  - [ ] 7.5 poisoned 恢复：后台异常 → 未见终态 CLOSED → 重建 engine + resume 成功
  - [ ] 7.6 安全：api_key 不出现在前端/渲染进程/日志
  - [ ] 7.7 壳零业务逻辑：扫描确认无会话状态自建/无事件推断状态/无确认自判
  - _需求：全部_

## 实现顺序
- 1 → 2 建起绑定层（先对真实 dylib 冒烟通，证明 C ABI 调得动）。
- 3 → 4 → 5 主进程会话层（poll 主链 + 确认取消 + 恢复）。
- 6 渲染 UI。
- 7 验收。

## 可独立验收的完整能力（版本粒度自证）
交付一个新能力维度：**mako 第一个桌面应用，经 C ABI 跑通持续多轮对话 + 工具 + 确认 + 取消 + poisoned 恢复，壳零业务逻辑**。追平 CLI 能力面，换成 GUI + C ABI。

## 边界 / 不做
图片输入入口、MCP/Skills、多窗口/多会话、主题/插件、UI 自动化测试框架。句柄不出主进程、不跨线程。
