'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');

function read(...parts) {
  return fs.readFileSync(path.join(root, ...parts), 'utf8');
}

function readTree(dir, extensions) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...readTree(full, extensions));
    } else if (extensions.has(path.extname(entry.name))) {
      files.push(full);
    }
  }
  return files;
}

function rendererSources() {
  const dir = path.join(root, 'src', 'renderer');
  return readTree(dir, new Set(['.js', '.jsx', '.mjs']))
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n');
}

test('only the controlled model editor receives an API key; C ABI stays in main', () => {
  const panel = read('src', 'renderer', 'components', 'ModelAccessPanel.jsx');
  const rendererWithoutPanel = rendererSources().replace(panel, '');
  const sources = [
    rendererWithoutPanel,
    read('src', 'preload', 'index.js'),
  ];
  for (const source of sources) {
    assert.equal(source.includes('MAKO_API_KEY'), false);
    assert.equal(source.includes('api_key'), false);
    assert.equal(source.includes('process.env'), false);
    assert.equal(source.includes('koffi'), false);
    assert.equal(source.includes('libmako_core'), false);
  }
  assert.match(panel, /actions\.readCredential\(connection\.id\)/);
  assert.match(panel, /value=\{form\.apiKey\}/);
  assert.equal((rendererSources().match(/readCredential/g) || []).length, 2);
  assert.equal(rendererSources().includes('require('), false);
});

test('only the binding module loads koffi and the core library', () => {
  for (const file of [
    'src/session.js',
    'src/main/index.js',
    'src/config.js',
    'src/preload/index.js',
  ]) {
    const source = read(file);
    assert.equal(source.includes("require('koffi')"), false, file);
    assert.equal(source.includes('koffi.load'), false, file);
  }
  const binding = read('src', 'binding.js');
  assert.ok(binding.includes("require('koffi')"));
  assert.ok(binding.includes('koffi.load'));
});

test('the shell does not decide confirmations or build conversation history', () => {
  const session = read('src', 'session.js');
  assert.equal(session.includes('needs_confirm'), false);
  assert.equal(session.includes('messages.push'), false);
  assert.equal(session.includes('tool_calls'), false);
  assert.equal(session.includes('system_prompt'), false);
});

test('the desktop process enforces one owner per taskdir', () => {
  const main = read('src', 'main', 'index.js');
  assert.ok(main.includes('app.requestSingleInstanceLock()'));
  assert.ok(main.includes("app.on('second-instance'"));
  assert.match(main, /已有实例正在运行/);
  assert.match(main, /window\.show\(\)/);
  assert.match(main, /app\.focus\(\{ steal: true \}\)/);
  assert.match(main, /启动失败/);
  assert.match(main, /app\.exit\(1\)/);
});

test('desktop config and credentials stay inside this app userData boundary', () => {
  const pkg = JSON.parse(read('package.json'));
  const config = read('src', 'config.js');
  const credentials = read('src', 'credentials.js');
  const main = read('src', 'main', 'index.js');
  assert.equal(pkg.name, 'mako-desktop');
  assert.equal(Object.hasOwn(pkg, 'productName'), false);
  assert.equal(main.includes('app.setName'), false);
  assert.match(config, /path\.join\(userDataDir, CONFIG_FILE\)/);
  assert.match(main, /defaultConfigPath\(userDataDir\)/);
  assert.match(credentials, /path\.join\(userDataDir, STORE_FILE\)/);
  assert.equal(config.includes("path.join('.mako'"), false);
  assert.equal(credentials.includes('auth.json'), false);
  assert.equal(credentials.includes('unlinkSync'), false);
});

test('the renderer follows the electron-vite entry layout', () => {
  const pkg = JSON.parse(read('package.json'));
  const main = read('src', 'main', 'index.js');
  const config = read('electron.vite.config.mjs');

  assert.equal(pkg.main, './out/main/index.js');
  assert.ok(fs.existsSync(path.join(root, 'src', 'main', 'index.js')));
  assert.ok(fs.existsSync(path.join(root, 'src', 'preload', 'index.js')));
  assert.ok(fs.existsSync(path.join(root, 'src', 'renderer', 'index.html')));

  assert.ok(main.includes("path.join(__dirname, '../preload/index.js')"));
  assert.ok(main.includes('process.env.ELECTRON_RENDERER_URL'));
  assert.ok(main.includes("path.join(__dirname, '../renderer/index.html')"));
  assert.ok(config.includes('externalizeDepsPlugin'));
  assert.ok(config.includes('@vitejs/plugin-react'));
});

// 合约随 V1 壳能力扩展：只增 invoke 方法，推送仍只走 mako:message 一条通道（不引第二套 IPC）。
const PRELOAD_INVOKE_CHANNELS = [
  'mako:submit',
  'mako:decide',
  'mako:cancel',
  'mako:resume',
  'mako:state',
  'mako:steer',
  'mako:enqueue',
  'mako:cancel-queued',
  'mako:pick-images',
  'mako:discard-image',
  'mako:open-artifact',
  'mako:capabilities-get',
  'mako:capabilities-set',
  'mako:model-access-get',
  'mako:model-access-test',
  'mako:model-access-save',
  'mako:model-access-retry',
  'mako:model-access-reveal',
  'mako:model-connections-list',
  'mako:model-connections-read-credential',
  'mako:model-connections-save',
  'mako:model-connections-delete',
  'mako:model-connections-set-current',
  'mako:model-connections-delete-credential',
  'mako:model-connections-fetch-models',
  'mako:sessions-list',
  'mako:sessions-create',
  'mako:sessions-activate',
  'mako:sessions-approval',
  'mako:sessions-model-settings',
];

test('preload keeps the window.mako contract: invoke methods plus one push channel', () => {
  const preload = read('src', 'preload', 'index.js');
  const invoked = [...preload.matchAll(/ipcRenderer\.invoke\('([^']+)'/g)].map((match) => match[1]);
  assert.deepEqual(invoked, PRELOAD_INVOKE_CHANNELS);
  assert.equal((preload.match(/ipcRenderer\.send\(/g) || []).length, 1);
  assert.ok(preload.includes("ipcRenderer.send('mako:window-theme'"));
  assert.equal((preload.match(/ipcRenderer\.on\(/g) || []).length, 1);
  assert.ok(preload.includes("ipcRenderer.on('mako:message'"));

  const main = read('src', 'main', 'index.js');
  for (const channel of PRELOAD_INVOKE_CHANNELS) {
    assert.ok(main.includes(`'${channel}'`), `main handles ${channel}`);
  }
});

test('the session registry stores shell-owned fields only, never core state', () => {
  const registry = read('src', 'session-registry.js');
  for (const forbidden of ['taskStatus', 'pollEvent', 'export(', 'events', 'transcript', 'messages']) {
    assert.equal(registry.includes(forbidden), false, forbidden);
  }
});

test('markdown keeps sanitization and user messages stay plain text', () => {
  const markdown = read('src', 'renderer', 'components', 'MarkdownBody.jsx');
  const schema = read('src', 'renderer', 'lib', 'sanitize-schema.mjs');
  const events = read('src', 'renderer', 'components', 'EventItem.jsx');
  const allRenderer = rendererSources();

  assert.match(markdown, /from 'react-markdown'/);
  assert.match(markdown, /from 'remark-gfm'/);
  assert.match(markdown, /from 'rehype-highlight'/);
  assert.match(markdown, /from 'rehype-sanitize'/);
  assert.match(markdown, /rehypePlugins=\{\[rehypeHighlight, \[rehypeSanitize, markdownSanitizeSchema\]\]\}/);
  assert.equal(allRenderer.includes('dangerouslySetInnerHTML'), false);
  assert.equal(allRenderer.includes('rehype-raw'), false);

  assert.match(schema, /defaultSchema/);
  assert.match(schema, /'img'/);
  assert.match(schema, /'input'/);
  assert.match(schema, /href: \['http', 'https', 'mailto'\]/);

  const userBranch = events.match(/if \(item\.kind === 'user'\) \{([\s\S]*?)\n  \}/)[1];
  assert.match(userBranch, /<div className="event-body">\{item\.text\}<\/div>/);
  assert.equal(userBranch.includes('MarkdownBody'), false);
});

test('the model access panel reloads the saved key and clears it on close', () => {
  const panel = read('src', 'renderer', 'components', 'ModelAccessPanel.jsx');
  for (const forbidden of [
    'localStorage',
    'sessionStorage',
    'indexedDB',
    'navigator.clipboard',
    'URLSearchParams',
  ]) {
    assert.equal(panel.includes(forbidden), false, forbidden);
  }
  assert.match(panel, /type=\{showKey \? 'text' : 'password'\}/);
  assert.match(panel, /autoComplete="off"/);
  assert.match(panel, /apiKey: ''/);
  assert.match(panel, /actions\.readCredential\(connection\.id\)/);
  assert.match(panel, /setForm\(EMPTY_FORM\)/);
  assert.match(panel, /setShowKey\(false\)/);
  assert.match(panel, /aria-pressed=\{showKey\}/);
  assert.match(panel, /form\.apiKey\.trim\(\)/);
  assert.match(panel, /if \(!result\.ok\)/);
  assert.match(panel, /result\.message \|\| '连接或 API Key 保存失败'/);
  assert.match(panel, /当前实际使用环境变量 MAKO_API_KEY/);
  assert.equal(panel.includes('api_key'), false);
  assert.equal(panel.includes('process.env'), false);
});

test('the model editor explains its API-root contract and previews the actual endpoints', () => {
  const panel = read('src', 'renderer', 'components', 'ModelAccessPanel.jsx');
  assert.match(panel, /API 基础地址（Base URL）/);
  assert.match(panel, /https:\/\/api\.example\.com\/v1/);
  assert.match(panel, /未包含版本路径时自动补 \/v1/);
  assert.match(panel, /chatCompletionsUrl\(form\.baseUrl\)/);
  assert.match(panel, /modelsUrl\(form\.baseUrl\)/);
  assert.match(panel, /聊天请求/);
  assert.match(panel, /模型列表/);
  assert.match(panel, /<span>网关凭据<\/span>/);
  assert.match(panel, /复用“\{owner\.name\}”的网关凭据/);
  assert.match(panel, /source === 'secure-store'/);
});

test('destructive model-connection actions share a cancel-first confirmation', () => {
  const panel = read('src', 'renderer', 'components', 'ModelAccessPanel.jsx');
  const confirm = read('src', 'renderer', 'components', 'DestructiveConfirmDialog.jsx');

  assert.match(panel, /onClick=\{requestCredentialDeletion\}/);
  assert.match(panel, /onClick=\{requestConnectionDeletion\}/);
  assert.match(panel, /title: `删除 \$\{affected\.length\} 个 profile 共用的已保存凭证？`/);
  assert.match(panel, /title: `删除模型 profile“\$\{selected\.name\}”？`/);
  assert.match(panel, /共享的网关凭据会保留/);
  assert.equal((panel.match(/actions\.deleteCredential/g) || []).length, 1);
  assert.equal((panel.match(/actions\.remove/g) || []).length, 1);

  assert.match(confirm, /role="alertdialog"/);
  assert.match(confirm, /aria-modal="true"/);
  assert.match(confirm, /cancelRef\.current\?\.focus\(\)/);
  assert.match(confirm, /event\.key !== 'Escape'/);
  assert.match(confirm, /event\.target === event\.currentTarget/);
  assert.match(confirm, /ref=\{cancelRef\}/);
});

test('light and dark surfaces use neutral semantic tokens and preserve selectable content', () => {
  const styles = read('src', 'renderer', 'styles.css');
  const main = read('src', 'main', 'index.js');

  assert.match(styles, /--bg: #181c1e;/);
  assert.match(styles, /--sidebar-bg: #22282b;/);
  assert.match(styles, /--panel-strong: #2b3236;/);
  assert.match(styles, /--bg: #f6f6f7;/);
  assert.match(styles, /--sidebar-bg: #ffffff;/);
  assert.match(styles, /--panel-strong: #f1f3f4;/);
  assert.match(styles, /--brand: #6c8cff;/);
  assert.match(styles, /--button-bg: #6c8cff;/);
  assert.match(styles, /--button-fill: linear-gradient\(90deg, #6c8cff 0%, #b18cff 100%\);/);
  assert.match(styles, /--button-foreground: #141827;/);
  assert.match(styles, /--accent: #4e57bd;/);
  assert.match(styles, /--accent-soft: #eff0ff;/);
  assert.match(styles, /--focus-ring: var\(--accent\);/);
  for (const candidate of ['#6c8cff', '#b18cff', '#fb7185', '#81d8d0', '#f28b61', '#f4a078', '#e5be3a', '#7a3b42', '#4a9db0', '#3366ee', '#087e8b', '#16784b', '#c44458']) {
    assert.ok(styles.includes(candidate), candidate);
  }
  for (const rejected of ['#f7f4ee', '#eeeae2', '#fffefb', '#1d2322', '#232a28']) {
    assert.equal(styles.includes(rejected), false, rejected);
  }
  assert.match(main, /dark: '#22282b'/);
  assert.match(main, /light: '#ffffff'/);
  assert.match(styles, /body \{[\s\S]*?user-select: none;/);
  assert.match(styles, /input,[\s\S]*?\.event-body,[\s\S]*?user-select: text;/);
  assert.match(styles, /\.model-path-row code,[\s\S]*?\.error-detail,[\s\S]*?\.diagnostic-banner details/);
});

test('settings expose real appearance and persistent accent choices without fake language controls', () => {
  const sidebar = read('src', 'renderer', 'components', 'Sidebar.jsx');
  const theme = read('src', 'renderer', 'hooks', 'useTheme.js');

  for (const label of ['跟随系统', '浅色', '深色']) {
    assert.ok(sidebar.includes(label), label);
  }
  for (const label of ['蓝紫激光渐变 · 默认', '蓝紫红激光渐变', '柔紫', '蒂芙尼蓝', '亮暖橙', '透亮杏橙', '琥珀黄', '赤霞珠红', '冰川蓝 · V1', '清蓝', '湖青', '松绿', '莓红']) {
    assert.ok(theme.includes(label), label);
  }
  assert.match(sidebar, /aria-pressed=\{themePreference === option\.value\}/);
  assert.match(sidebar, /aria-pressed=\{accentPreference === option\.value\}/);
  assert.equal(sidebar.includes('语言'), false);
  assert.match(theme, /const LEGACY_ACCENT_STORAGE_KEY = 'mako\.accent'/);
  assert.match(theme, /light: 'mako\.accent\.light'/);
  assert.match(theme, /dark: 'mako\.accent\.dark'/);
  assert.match(theme, /rose: 'coral'/);
  assert.match(theme, /warm: 'coral'/);
  assert.match(theme, /document\.documentElement\.dataset\.accent = accent/);
  assert.match(theme, /window\.localStorage\.setItem\(ACCENT_STORAGE_KEYS\[storageMode\], value\)/);
});

test('the composer selects configured model profiles and only shows declared reasoning', () => {
  const composer = read('src', 'renderer', 'components', 'Composer.jsx');
  assert.match(composer, /className="composer-model-select"/);
  assert.match(composer, /<optgroup label=\{group\.label\}/);
  assert.match(composer, /connection\.name\} · \{connection\.model/);
  assert.match(composer, /reasoningSupported \? \(/);
  assert.match(composer, /reasoningReset: resetsReasoning/);
  assert.match(composer, /selectedConnection\?\.imageInput === true/);
  assert.equal(composer.includes('composer-model-input'), false);
  assert.equal(composer.includes('credentialRef'), false);
});

test('assistant artifacts stay link-based without remote media or a 3D renderer', () => {
  const item = read('src', 'renderer', 'components', 'EventItem.jsx');
  const cards = read('src', 'renderer', 'components', 'ArtifactCards.jsx');
  const links = read('src', 'renderer', 'lib', 'artifact-links.mjs');
  assert.match(item, /<ArtifactCards text=\{item\.text\}/);
  assert.match(cards, /远程图像链接；未在应用内下载/);
  assert.match(cards, /外部模型文件；未在应用内伪装预览/);
  assert.match(links, /MODEL_EXTENSIONS/);
  assert.equal(cards.includes('<img'), false);
  assert.equal(cards.includes('model-viewer'), false);
  assert.equal(cards.includes('three'), false);
});

test('startup failures stay inside the shared chat column and keep errors structured', () => {
  const app = read('src', 'renderer', 'App.jsx');
  const styles = read('src', 'renderer', 'styles.css');
  const events = read('src', 'renderer', 'components', 'EventItem.jsx');

  assert.equal(app.includes('fatal-panel'), false);
  assert.equal(styles.includes('.fatal-panel'), false);
  assert.ok(app.includes('<StartupIssue'));
  assert.ok(app.includes('<Conversation'));
  assert.match(app, /runtimeState === 'ready'/);

  assert.match(events, /errorReasonLabel/);
  assert.match(events, /errorActionLayout/);
  assert.match(events, /hasStructuredError/);
  assert.match(events, /core 版本过旧，缺少结构化错误原因/);
  assert.equal(events.includes('message.includes'), false);
  assert.equal(events.includes('summary.includes'), false);
});

test('dev and production CSP stay separated', () => {
  const config = read('electron.vite.config.mjs');
  const dev = config.match(/const DEV_CSP = \[([\s\S]*?)\]\.join/)[1];
  const prod = config.match(/const PROD_CSP = \[([\s\S]*?)\]\.join/)[1];
  const html = read('src', 'renderer', 'index.html');

  assert.match(dev, /unsafe-inline/);
  assert.equal(prod.includes('unsafe-inline'), false);
  assert.equal(prod.includes('unsafe-eval'), false);
  assert.match(prod, /script-src 'self'/);
  assert.match(prod, /style-src 'self'/);
  assert.match(config, /context\.server \? DEV_CSP : PROD_CSP/);
  assert.match(html, /<!-- CSP -->/);
  assert.equal(html.includes('unsafe-inline'), false);
});

test('the custom title bar uses the official hidden-title-bar approach', () => {
  const main = read('src', 'main', 'index.js');
  const styles = read('src', 'renderer', 'styles.css');
  const pkg = JSON.parse(read('package.json'));

  assert.match(main, /titleBarStyle: 'hiddenInset'/);
  assert.match(main, /trafficLightPosition: \{ x: 16, y: 16 \}/);
  assert.match(styles, /\.titlebar[\s\S]*?-webkit-app-region: drag/);
  assert.match(styles, /\.titlebar[\s\S]*?-webkit-app-region: no-drag/);
  assert.match(styles, /\.titlebar[\s\S]*?padding: 0 16px 0 82px/);
  assert.match(styles, /\.titlebar[\s\S]*?background: var\(--sidebar-bg\)/);
  assert.equal(Boolean(pkg.dependencies['custom-electron-titlebar']), false);
  assert.equal(Boolean(pkg.devDependencies['custom-electron-titlebar']), false);
});
