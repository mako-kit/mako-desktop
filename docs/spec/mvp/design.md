# mako-desktop MVP — 设计（design）

> 对应 requirements。读薄，只给骨架。
> 一句话：**Electron 三层——主进程持 C ABI 句柄 + 跑 poll 循环（句柄线程亲和都在主进程），渲染进程只画 UI，IPC 把两头接起来。所有"怎么推进"问 core，壳只搬运与显示。**

## 0. 落点裁决（先钉死，避免返工）

- **C ABI 句柄全部活在 Electron 主进程（Node 侧），绝不进渲染进程。** 理由：C 头要求句柄线程亲和 + core 不回调、壳主动 poll——这套必须在一个稳定的 OS 线程上跑，主进程的 Node 事件循环是它，渲染进程跨 IPC 拿不到也不该拿裸指针。
- **渲染进程零 C ABI、零业务**：只收主进程推来的"已渲染好的事件对象"、把用户输入/确认/取消用 IPC 发回主进程。
- **FFI 库**：koffi（现代、维护活跃、支持结构体/指针/out 参数），实现自选，属实现细节。

```
Electron
  main (Node)                         ← 唯一碰 C ABI 的地方
    binding.js    封装 mako_* （koffi）  ← 需求 0
    session.js    poll 循环 + 入口分发 + 生命周期纪律（需求1/4/5）
    ipc.js        main↔renderer 的消息通道
  renderer                            ← 零 C ABI、零业务
    ui            输入框 / 对话流 / 确认按钮 / 取消按钮（需求2/3）
```

## 1. 绑定层 binding.js（需求 0）

把 `mako_core.h` 的函数用 koffi 声明。长度前缀的出参统一一个辅助：
```js
// 两步取法：先查长度，再按长度分配重取。poll / export / last_error 共用。
function callWithOutBuf(fn, ...args) {
  const outLen = [0];
  let code = fn(...args, null, 0, outLen);          // 查长度
  if (code === BUFFER_TOO_SMALL) {
    const buf = Buffer.alloc(outLen[0]);
    code = fn(...args, buf, buf.length, outLen);    // 实取
    return { code, bytes: buf.subarray(0, outLen[0]) };
  }
  return { code, bytes: Buffer.alloc(0) };
}
```
- 入参 goal/call_id/config/envelope：`Buffer.from(str,'utf8')` + 长度。
- 绑定层只搬运，不懂事件语义（需求 0.4）。
- 句柄作为 opaque pointer 保存在主进程模块作用域，不序列化、不过 IPC。

## 2. 会话循环 session.js（需求 1/4/5）

```js
// 一轮 = 选入口 → poll 到终态 → 回到可输入。全在主进程单线程。
async function runTurn(engine, text) {
  const status = binding.taskStatus(engine);
  let run;
  if (status === IDLE)                 run = binding.submit(engine, text);
  else if (isTerminal(status))         run = binding.continueTask(engine, text);
  else /* RUNNING */ { ipc.notify('use-resume'); return; }   // 不自己发新 goal
  await drive(engine, run);
}

// poll 循环：core 不回调，主动拉。取消 = 发信号后继续 drain 到终态。
async function drive(engine, run) {
  let sawTerminal = false;
  for (;;) {
    const ev = binding.pollEvent(run);               // OK / EMPTY / CLOSED
    if (ev.code === POLL_OK) {
      const e = JSON.parse(ev.bytes);                // EventEnvelope
      if (e.event.type === 'done' || e.event.type === 'error') sawTerminal = true;
      ipc.send('event', e);                          // 推给渲染进程显示
    } else if (ev.code === POLL_EMPTY) {
      await sleep(POLL_INTERVAL);                     // 让出事件循环，别忙等
    } else if (ev.code === POLL_CLOSED) {
      if (!sawTerminal) await recoverPoisoned(engine, run);  // 需求5
      break;
    }
  }
  binding.runDestroy(run);
}

function cancel(run) { binding.cancel(run); }         // 只发信号；drive 继续 drain（需求4.2）
```

**生命周期纪律（壳的活，不下放 core）**：
- 取消：`mako_cancel` 发信号，`drive` 不 break、继续 poll 到 `error "run cancelled"` + CLOSED 才回可输入态（需求 4.2）。
- poll 节奏：`POLL_EMPTY` 时 `await sleep` 让出 Node 事件循环，避免忙等占满主进程。
- 句柄全程不出主进程、不跨线程（线程亲和契约）。
- **FFI 同步调用的前提（已核 core）**：`submit/continue/resume/decide/cancel/export` 在 core 侧是 `rt.block_on(瞬时 async)`——启动后台 run task 后立即返回，不阻塞等推进。`poll_event` 是非阻塞 `try_recv`。因此这些 FFI 同步调用对主进程事件循环是"瞬时占用"，安全。run 的实际推进由 core 后台 worker 线程跑、壳 poll 拉事件，**不靠 FFI 调用阻塞等待**。壳不得新增任何"同步阻塞等终态"的 FFI 调用。

## 3. poisoned 恢复 recoverPoisoned（需求 5）
```js
// 未见终态就 CLOSED → engine 废了。按 C 头契约重建 + resume。
async function recoverPoisoned(engine, run) {
  binding.runDestroy(run);
  binding.engineDestroy(engine);
  const fresh = binding.engineCreate(configJson);     // 同 taskdir
  if (binding.taskStatus(fresh) === RUNNING) {
    const r = binding.resume(fresh);
    await drive(fresh, r);                             // 续上未完成那轮
  }
  // 用 fresh 替换当前 engine 引用（session 持有）
}
```
注意销毁序：先 run 后 engine（C 头约束）。

## 4. 渲染进程（需求 2/3）—— 零业务

- 收主进程 IPC 的 `event` 消息，按 `event.type` 追加到对话流 DOM：text / action_request / action_result(标 error) / need_confirm(显示批准拒绝) / done / error。
- 用户输入 → IPC `submit(text)`；确认 → IPC `decide(call_id, approve|reject)`；取消 → IPC `cancel`。
- 渲染进程**不 JSON.parse 决定状态、不拼历史、不判确认**——它只把结构化事件画出来、把用户动作发回去。状态由主进程问 `mako_task_status` 得出。

## 5. 配置与安全（需求 1.1 / 硬约束）
- config JSON 在主进程组装（taskdir 默认应用数据目录下、workspace、model 等）；**api_key 主进程从 `process.env.MAKO_API_KEY` 取、直接进 C ABI env 读取路径，绝不进 config JSON、不过 IPC、不进渲染进程**。
- 启动缺 key → 主界面前显示明确错误。

## 6. 判准自查（每段过"换 mobile 要不要重写"）
- binding.js / poll 循环 / IPC / DOM 渲染：纯搬运与显示，mobile 换原生 UI 重写 → 留壳。✅
- 入口分发：读 `mako_task_status` 选 submit/continue/resume，判定在 core，壳只转发。✅
- 取消 drain 到终态才回可输入：壳的生命周期纪律，mobile 也得守 → 属壳。✅
- poisoned 恢复：按 C 头契约的固定动作序，非业务判断 → 属壳。✅

## 7. 不做
图片输入入口、MCP/Skills、多窗口/多会话、主题/插件、UI 自动化测试框架。
