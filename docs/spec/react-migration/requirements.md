# mako-desktop 前端迁移到 React — 需求 + 设计（薄 spec）

> 架构决策：desktop 前端从原生 HTML/JS 迁到 **Electron + Vite + React**。
> 背景：原生 JS 是 MVP 图快的默认（未在 spec 规定、code 自决）。往后多 agent / 聊天群 / 会话列表等复杂动态 UI，原生手搓 DOM 不可维护。趁 UI 还小一次迁干净。
> 上位依据：`../../../../docs/arch/review原则.md`（§二壳零业务逻辑、§十五应用层只经 api）。

## 技术栈（架构定，已装依赖 + 已清理）

- **Electron + electron-vite + React 19**（桌面应用标准组合，不 hack）。
- **构建用 `electron-vite`**（electron-vite.org，Electron+Vite 开箱集成工具）——主进程/preload/renderer 三端配置开箱即用，**不手搓 dev/prod 加载分支**（比裸配 vite 更标准、更省）。配 `@vitejs/plugin-react` 做 React。
- markdown 渲染用 React 生态链：`react-markdown` + `remark-gfm`（表格/GFM）+ `rehype-highlight`（代码高亮）+ `rehype-sanitize`（安全消毒）。
- **依赖已由架构装好 + 清理干净**（code 装不了，架构代做）：
  - 运行时：koffi / react / react-dom / react-markdown / remark-gfm / rehype-highlight / rehype-sanitize。
  - 构建：electron / electron-vite / vite / @vitejs/plugin-react。
  - **已清**：原生 markdown-it / dompurify / highlight.js 已卸载；code 临时 vendor 的 `src/renderer/vendor/`（purify/markdown-it UMD）已删。React 版一律用上面的 react-markdown 链，不再用原生三库或 vendor。

## 迁移边界（关键：只换渲染层）

**主进程 + IPC 契约完全不动，只把 `src/renderer/` 从原生 JS 重写成 React。**

- **不动**：`main.js`（除下方 Vite 加载那一处）、`session.js`、`binding.js`、`config.js`、`preload.js`。C ABI 对接、poll 主链、生命周期、句柄管理全在主进程，与前端框架无关。
- **IPC 契约不变**：React 侧仍只通过 `window.mako`（preload 暴露的 7 个方法：`submit/decide/cancel/resume/getState/setWindowTheme/onMessage`）与主进程通信。preload 不改。**这是 React 与壳之间的唯一接口面，壳零业务逻辑不变。**
- **重写**：`src/renderer/`（index.html / app.js / styles.css）→ React 组件 + Vite 工程。

## electron-vite 集成（用它的标准结构，少手搓）

- 按 **electron-vite 的约定结构**组织：主进程 / preload / renderer 三端由 electron-vite 统一构建，dev/prod 加载由它处理，**不手写 loadURL/loadFile 的 dev/prod 分支**（这是用 electron-vite 替代裸 vite 的主因）。
- 现有 `main.js` / `preload.js` 逻辑**不动**（C ABI、IPC、boot、句柄全保留），只按 electron-vite 的入口约定接入（入口路径/配置，electron-vite 文档为准）。若 electron-vite 要求主进程/preload 放特定位置，做**移动 + 入口适配**，但**内部逻辑一行不改**。
- `package.json` scripts：按 electron-vite 配 `dev`（HMR 开发）、`build`、`start`（跑构建产物）。
- renderer 从 `src/renderer/`（原生 index.html+app.js+styles.css）重写为 React 工程（electron-vite 的 renderer 目录约定）。

## 要保留的现有行为（迁移不丢功能）

React 版必须等价覆盖现有 renderer 已做的一切：
- 事件流渲染（text / action_request / need_confirm / action_result / done / error）、动作+确认合并卡片、助手侧左对齐、用户右助手左气泡。
- loading（对话流底部临时助手消息）、取消/恢复/fatal 态。
- 设置面板（齿轮在侧栏底、主题 auto/light/dark、localStorage 持久化）。
- 左侧窄侧边栏（logo 顶、设置底、中间三段可增长容器预留多 agent）。
- 顶部自定义 title bar（**按 Electron 官方 Custom Title Bar 做法**：`titleBarStyle:'hidden'` 保留红绿灯 + CSS 自定义顶栏，`-webkit-app-region: drag` 做拖拽区）。顶栏背景 = `--sidebar-bg`（左侧栏那段）/ `--bg`（主区段），DOM 实色铺满覆盖窗口最顶、不透明不露桌面。**不引 custom-electron-titlebar 等库**（那是解 Windows 菜单栏的，macOS 简单场景官方 hidden+CSS 足够）。这一下把之前"顶部透出桌面"的问题按官方标准做对。
- 统一内容列（对话流 + 输入框共用 chat-column、左右对称、`.workspace` 居中排除侧边栏）。
- 无边框 + 悬浮视觉语言、CSS 变量主题。
- **markdown 渲染**（本来要做的，直接用 react-markdown 链做进去）：表格/代码块高亮/行内代码/列表/标题/加粗/链接/引用；用户消息纯文本。

## 安全硬约束（架构卡点）

- 模型输出不可信：react-markdown 必须配 **`rehype-sanitize`** 消毒；**不开 `dangerouslySetInnerHTML` 注入未消毒内容**。
- 遵守 CSP：Vite 产物 + highlight 样式走本地，不放宽 CSP 的 `unsafe-inline`（dev 模式 Vite 的 HMR 可能需要宽松 CSP，仅限 dev、prod 收紧——实现时注意 dev/prod CSP 分离，别把 dev 的宽松带进 prod）。
- 链接不自动开外部、不执行脚本；裸 HTML 不直通。

## 验收

- `npm run dev` 起得来，窗口显示 React renderer，能连真实端点 chat（等价现有功能）。
- `npm run build` 出静态产物，`start` 跑产物能用。
- 现有 23 单测里**与 renderer 无关的（binding/config/session/architecture）仍通过**；renderer 相关测试按 React 重写或等价覆盖。
- C ABI / 主进程 / IPC 契约零回归（主进程代码除 main.js 加载行外未改）。
- markdown 渲染正确且安全（表格/代码块显示、XSS 消毒生效）。
- dark/light 两套实机验（延续现有主题）。

## 不做
- 不动 core / 主进程业务逻辑 / C ABI。
- 不引 Redux 等重状态库（React 内置 state/context 够用；多 agent 真需要时再议）。
- 不做多 agent / 会话列表功能（只保留侧边栏预留容器）。

## 实现建议（自决）
- 组件拆分、CSS 方案（CSS Modules / 原 styles.css 迁入均可）、状态管理（用 React state/context）由 code 自决。
- `window.mako.onMessage` 在 React 里用一个顶层 effect 订阅，事件进 React state 驱动渲染。
