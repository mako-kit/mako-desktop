'use strict';

const {
  describeModelAccess,
  saveModelAccess,
  testModelAccess: runModelConnectionTest,
} = require('./model-access');
const { setCapabilityEnabled } = require('./capabilities');
const { redact, truncate } = require('./redaction');

const RUNTIME_STATES = Object.freeze({
  READY: 'ready',
  NEEDS_CREDENTIAL: 'needs-credential',
  RUNTIME_FATAL: 'runtime-fatal',
  CONFIG_FATAL: 'config-fatal',
});

const RUNTIME_FAILURE_REASONS = new Set([
  'missing_key',
  'auth_failed',
  'rate_limited',
  'endpoint_unreachable',
  'model_not_found',
  'unsupported_param',
  'context_length_exceeded',
  'timeout',
  'worker_missing',
  'internal',
]);

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

// core 当前从调用进程读取 MAKO_API_KEY。只在同步 engine_create 窗口内注入，并保证恢复原值。
function withApiKeyEnv(apiKey, createEngine, env = process.env) {
  if (typeof apiKey !== 'string' || apiKey.trim() === '') {
    throw new Error('缺少模型凭证，无法创建 engine');
  }
  const previousExists = hasOwn(env, 'MAKO_API_KEY');
  const previous = env.MAKO_API_KEY;
  try {
    env.MAKO_API_KEY = apiKey;
    return createEngine();
  } finally {
    if (previousExists) {
      env.MAKO_API_KEY = previous;
    } else {
      delete env.MAKO_API_KEY;
    }
  }
}

function cleanMessage(value, secrets = []) {
  return truncate(redact(value, secrets), 512);
}

function redactValue(value, secrets, seen = new WeakSet()) {
  if (typeof value === 'string') {
    return redact(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, secrets, seen));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return value;
  }
  seen.add(value);
  const output = {};
  for (const [key, item] of Object.entries(value)) {
    output[key] = redactValue(item, secrets, seen);
  }
  return output;
}

class RuntimeController {
  constructor({
    userDataDir,
    configPath,
    credentials,
    loadConfig,
    createBinding,
    SessionManager,
    SessionRegistry,
    resolveCoreLibrary,
    resolveWorker,
    workerDiagnostic,
    emit = () => {},
    runtimeSearch = () => ({ resourcesPath: null }),
  }) {
    if (!userDataDir) {
      throw new Error('RuntimeController requires userDataDir');
    }
    for (const [name, value] of Object.entries({
      configPath,
      credentials,
      loadConfig,
      createBinding,
      SessionManager,
      SessionRegistry,
      resolveCoreLibrary,
      resolveWorker,
      workerDiagnostic,
    })) {
      if (!value) {
        throw new Error(`RuntimeController requires ${name}`);
      }
    }

    this.userDataDir = userDataDir;
    this.configPath = configPath;
    this.credentials = credentials;
    this.loadConfig = loadConfig;
    this.createBinding = createBinding;
    this.SessionManager = SessionManager;
    this.SessionRegistry = SessionRegistry;
    this.resolveCoreLibrary = resolveCoreLibrary;
    this.resolveWorker = resolveWorker;
    this.workerDiagnostic = workerDiagnostic;
    this.emit = emit;
    this.runtimeSearch = runtimeSearch;

    this.runtimeState = null;
    this.runtimeStale = false;
    this.startupIssue = null;
    this.loadedConfig = null;
    this.configError = '';
    this.manager = null;
    this.binding = null;
    this.workerPath = null;
    this.recentGoals = new Map();
    this.diagnostics = [];
    this.pendingAccept = null;
  }

  boot() {
    try {
      this.loadedConfig = this.loadConfig({
        userDataDir: this.userDataDir,
        configPath: this.configPath,
      });
      this.configError = '';
    } catch (err) {
      this.loadedConfig = null;
      this.configError = err.message;
      this.runtimeState = RUNTIME_STATES.CONFIG_FATAL;
      this.runtimeStale = false;
      this.startupIssue = {
        kind: RUNTIME_STATES.CONFIG_FATAL,
        message: this.safe(`配置无法读取：${err.message}`),
      };
      this.publishState();
      return this.state();
    }

    const credential = this.credentials.resolve();
    if (!credential.key) {
      this.runtimeState = RUNTIME_STATES.NEEDS_CREDENTIAL;
      this.runtimeStale = false;
      this.startupIssue = {
        kind: RUNTIME_STATES.NEEDS_CREDENTIAL,
        message:
          credential.source === 'unreadable'
            ? '授权文件无法读取，请重新保存模型凭证'
            : '未找到可用的模型凭证，请配置模型接入',
      };
      this.publishState();
      return this.state();
    }

    try {
      this.createRuntime();
      this.runtimeState = RUNTIME_STATES.READY;
      this.runtimeStale = false;
      this.startupIssue = null;
    } catch (err) {
      this.discardManager();
      this.setRuntimeFatal('runtime-fatal', `运行时启动失败：${err.message}`);
      return this.state();
    }
    this.publishState();
    this.publishSessions();
    return this.state();
  }

  createRuntime() {
    const library = this.resolveCoreLibrary(this.runtimeSearch());
    if (!library.path) {
      throw new Error(`找不到 libmako_core；已尝试：${library.tried.join('、')}`);
    }
    const worker = this.resolveWorker(this.runtimeSearch());
    const diagnostic = this.workerDiagnostic(worker);
    this.diagnostics = diagnostic ? [diagnostic] : [];
    this.workerPath = worker.path;
    this.binding = this.createBinding({ libraryPath: library.path });

    const registry = new this.SessionRegistry({
      userDataDir: this.userDataDir,
      defaultTaskdir: this.loadedConfig.config.taskdir,
    });
    const manager = new this.SessionManager({
      binding: this.binding,
      loaded: this.loadedConfig,
      registry,
      workerPath: worker.path,
      post: (message) => this.publish(message),
      engineCreate: (configJson) => this.engineCreate(configJson),
      onRunAccepted: (info) => this.acceptRun(info),
    });
    this.manager = manager;
    manager.boot();
    for (const item of this.diagnostics) {
      this.publish({ type: 'diagnostic', ...item });
    }
    return manager;
  }

  engineCreate(configJson) {
    if (!this.binding) {
      throw new Error('运行时尚未创建');
    }
    const credential = this.credentials.resolve();
    if (!credential.key) {
      throw new Error('未找到可用的模型凭证');
    }
    return withApiKeyEnv(credential.key, () => this.binding.engineCreate(configJson));
  }

  acceptRun({ sessionId, text, hadImages }) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      return;
    }
    this.recentGoals.set(sessionId, {
      text: typeof text === 'string' ? text : '',
      hadImages: Boolean(hadImages),
    });
    if (this.pendingAccept && this.pendingAccept.sessionId === sessionId) {
      const pending = this.pendingAccept;
      this.pendingAccept = null;
      pending.resolve({ sessionId, text, hadImages: Boolean(hadImages) });
    }
  }

  state() {
    const phase = this.manager?.session
      ? this.manager.session.snapshot().phase
      : this.runtimeState === RUNTIME_STATES.READY
        ? 'idle'
        : 'fatal';
    return {
      phase,
      runtimeState: this.runtimeState,
      runtimeStale: this.runtimeStale,
      startupIssue: this.startupIssue ? { ...this.startupIssue } : null,
    };
  }

  stateFields() {
    return {
      runtimeState: this.runtimeState,
      runtimeStale: this.runtimeStale,
      startupIssue: this.startupIssue ? { ...this.startupIssue } : null,
    };
  }

  publishState(extra = {}) {
    this.publish({ type: 'state', ...this.state(), ...extra });
  }

  publishSessions() {
    if (this.manager) {
      this.manager.publishSessions();
    }
  }

  replay() {
    this.publishState();
    this.publishSessions();
    for (const diagnostic of this.diagnostics) {
      this.publish({ type: 'diagnostic', ...diagnostic });
    }
  }

  secrets() {
    try {
      const key = this.credentials.resolve().key;
      return key ? [key] : [];
    } catch (_err) {
      return [];
    }
  }

  safe(value) {
    return cleanMessage(value, this.secrets());
  }

  publish(message) {
    if (!message || typeof message !== 'object') {
      return;
    }
    let next = redactValue(message, this.secrets());
    if (next.type === 'notice') {
      next = { ...next, message: this.safe(next.message) };
    } else if (next.type === 'state') {
      if (next.phase === 'fatal' && this.runtimeState === RUNTIME_STATES.READY) {
        this.runtimeState = RUNTIME_STATES.RUNTIME_FATAL;
        this.startupIssue = {
          kind: RUNTIME_STATES.RUNTIME_FATAL,
          message: '运行时已停止，请重试',
        };
      }
      next = { ...next, ...this.stateFields() };
    } else if (next.type === 'event') {
      const event = next.envelope?.event;
      if (event?.type === 'error') {
        event.message = this.safe(event.message);
        if (
          this.runtimeState === RUNTIME_STATES.READY &&
          RUNTIME_FAILURE_REASONS.has(event.reason)
        ) {
          this.emit(next);
          this.setRuntimeFatal(event.reason, event.message || '模型调用失败', {
            retryable: event.retryable,
            httpStatus: event.http_status,
          });
          return;
        }
      } else if (event?.type === 'action_result' && event.is_error) {
        event.summary = this.safe(event.summary);
      }
    }
    this.emit(next);
  }

  notice(message) {
    this.publish({ type: 'notice', message });
  }

  setRuntimeFatal(kind, message, details = {}) {
    this.runtimeState = RUNTIME_STATES.RUNTIME_FATAL;
    this.startupIssue = {
      kind: typeof kind === 'string' && kind ? kind : RUNTIME_STATES.RUNTIME_FATAL,
      message: this.safe(message || '运行时不可用'),
    };
    if (hasOwn(details, 'retryable') && details.retryable !== undefined) {
      this.startupIssue.retryable = details.retryable !== false;
    }
    if (
      hasOwn(details, 'httpStatus') &&
      details.httpStatus !== undefined &&
      details.httpStatus !== null
    ) {
      this.startupIssue.httpStatus = details.httpStatus;
    }
    this.publishState();
  }

  discardManager() {
    if (!this.manager) {
      return;
    }
    try {
      this.manager.closeSession();
    } catch (_err) {}
    this.manager = null;
  }

  getManager() {
    return this.manager;
  }

  getLoadedConfig() {
    return this.loadedConfig;
  }

  getDiagnostics() {
    return this.diagnostics.slice();
  }

  busy() {
    return Boolean(this.manager && this.manager.busy());
  }

  ensureRuntimeForSubmit() {
    if (this.runtimeState === RUNTIME_STATES.CONFIG_FATAL) {
      return {
        ok: false,
        action: 'config-fatal',
        message: this.startupIssue?.message || '配置文件无法读取',
      };
    }
    if (this.manager && this.runtimeState === RUNTIME_STATES.RUNTIME_FATAL) {
      return {
        ok: false,
        action: 'runtime-fatal',
        message: this.startupIssue?.message || '运行时不可用',
      };
    }

    if (this.runtimeStale && !this.busy()) {
      const applied = this.applyReconfigure();
      if (!applied.ok) {
        return applied;
      }
    }

    if (!this.manager) {
      const credential = this.credentials.resolve();
      if (!credential.key) {
        this.runtimeState = RUNTIME_STATES.NEEDS_CREDENTIAL;
        this.startupIssue = {
          kind: RUNTIME_STATES.NEEDS_CREDENTIAL,
          message:
            credential.source === 'unreadable'
              ? '授权文件无法读取，请重新保存模型凭证'
              : '未找到可用的模型凭证，请配置模型接入',
        };
        this.publishState();
        return {
          ok: false,
          action: RUNTIME_STATES.NEEDS_CREDENTIAL,
          message: this.startupIssue.message,
        };
      }
      try {
        this.createRuntime();
        this.runtimeState = RUNTIME_STATES.READY;
        this.runtimeStale = false;
        this.startupIssue = null;
        this.publishState();
        this.publishSessions();
      } catch (err) {
        this.discardManager();
        this.setRuntimeFatal(RUNTIME_STATES.RUNTIME_FATAL, `运行时启动失败：${err.message}`);
        return {
          ok: false,
          action: RUNTIME_STATES.RUNTIME_FATAL,
          message: this.startupIssue.message,
        };
      }
    }
    return { ok: true, action: 'ready' };
  }

  applyReconfigure() {
    if (!this.manager) {
      return { ok: false, action: RUNTIME_STATES.RUNTIME_FATAL, message: '引擎不可用' };
    }
    if (this.busy()) {
      return {
        ok: false,
        action: 'requires-cancel',
        message: '当前回合仍在进行，请先停止后再重试',
      };
    }
    this.manager.updateLoaded(this.loadedConfig);
    const applied = this.manager.applyReconfigure();
    if (!applied || applied.ok === false) {
      this.setRuntimeFatal(
        RUNTIME_STATES.RUNTIME_FATAL,
        applied?.message || '应用新配置失败',
      );
      return {
        ok: false,
        action: RUNTIME_STATES.RUNTIME_FATAL,
        message: this.startupIssue.message,
      };
    }
    this.runtimeState = RUNTIME_STATES.READY;
    this.runtimeStale = false;
    this.startupIssue = null;
    this.publishState();
    return { ok: true, action: 'restarted' };
  }

  getModelAccess() {
    return describeModelAccess({
      loaded: this.loadedConfig,
      configPath: this.loadedConfig?.configPath || this.configPath,
      authPath: this.credentials.authPath,
      credentials: this.credentials,
      configError: this.configError,
    });
  }

  testModelAccess(payload = {}) {
    if (!this.loadedConfig) {
      return {
        ok: false,
        status: null,
        kind: 'internal',
        message: '配置文件不可读，请先修复后再测试',
        durationMs: 0,
      };
    }
    return runModelConnectionTest({
      credentials: this.credentials,
      baseUrl: payload.baseUrl,
      model: payload.model,
      key: payload.key,
    });
  }

  saveModelAccess(payload = {}) {
    if (!this.loadedConfig) {
      return {
        ok: false,
        savedKey: false,
        skippedEnv: false,
        applied: false,
        message: '配置文件不可读，请先修复后再保存',
      };
    }
    const result = saveModelAccess({
      loaded: this.loadedConfig,
      configPath: this.loadedConfig.configPath || this.configPath,
      baseUrl: payload.baseUrl,
      model: payload.model,
      key: payload.key,
      credentials: this.credentials,
      reload: () =>
        this.loadConfig({
          userDataDir: this.userDataDir,
          configPath: this.configPath,
        }),
    });
    if (result.ok && result.config) {
      this.loadedConfig = {
        config: result.config,
        configPath: result.configPath || this.loadedConfig.configPath || this.configPath,
      };
      this.runtimeStale = true;
      if (
        !this.manager &&
        (this.runtimeState === RUNTIME_STATES.NEEDS_CREDENTIAL ||
          this.runtimeState === RUNTIME_STATES.RUNTIME_FATAL)
      ) {
        const credential = this.credentials.resolve();
        if (credential.key) {
          this.startupIssue = {
            kind: this.runtimeState,
            message: '配置已保存，请重试以启动模型运行时',
          };
        }
      }
      this.publishState();
    }
    return result;
  }

  revealTarget(target) {
    if (target === 'config') {
      return this.loadedConfig?.configPath || this.configPath;
    }
    if (target === 'auth') {
      return this.credentials.authPath;
    }
    return null;
  }

  retryModelAccess() {
    if (this.runtimeState === RUNTIME_STATES.CONFIG_FATAL || !this.loadedConfig) {
      try {
        this.loadedConfig = this.loadConfig({
          userDataDir: this.userDataDir,
          configPath: this.configPath,
        });
        this.configError = '';
      } catch (err) {
        this.loadedConfig = null;
        this.configError = err.message;
        this.runtimeState = RUNTIME_STATES.CONFIG_FATAL;
        this.startupIssue = {
          kind: RUNTIME_STATES.CONFIG_FATAL,
          message: this.safe(`配置无法读取：${err.message}`),
        };
        this.publishState();
        return {
          ok: false,
          action: RUNTIME_STATES.CONFIG_FATAL,
          message: this.startupIssue.message,
        };
      }
    }

    if (this.busy()) {
      return {
        ok: false,
        action: 'requires-cancel',
        message: '当前回合仍在进行，请先停止后再重试',
      };
    }

    const credential = this.credentials.resolve();
    if (!credential.key) {
      this.runtimeState = RUNTIME_STATES.NEEDS_CREDENTIAL;
      this.startupIssue = {
        kind: RUNTIME_STATES.NEEDS_CREDENTIAL,
        message:
          credential.source === 'unreadable'
            ? '授权文件无法读取，请重新保存模型凭证'
            : '未找到可用的模型凭证，请配置模型接入',
      };
      this.publishState();
      return {
        ok: false,
        action: RUNTIME_STATES.NEEDS_CREDENTIAL,
        message: this.startupIssue.message,
      };
    }

    if (!this.manager) {
      try {
        this.createRuntime();
        this.runtimeState = RUNTIME_STATES.READY;
        this.runtimeStale = false;
        this.startupIssue = null;
        this.publishState();
        this.publishSessions();
      } catch (err) {
        this.discardManager();
        this.setRuntimeFatal(RUNTIME_STATES.RUNTIME_FATAL, `运行时启动失败：${err.message}`);
        return {
          ok: false,
          action: RUNTIME_STATES.RUNTIME_FATAL,
          message: this.startupIssue.message,
        };
      }
    } else if (this.runtimeStale || this.runtimeState !== RUNTIME_STATES.READY) {
      const applied = this.applyReconfigure();
      if (!applied.ok) {
        return applied;
      }
    } else {
      this.runtimeState = RUNTIME_STATES.READY;
      this.startupIssue = null;
      this.publishState();
    }

    const activeId = this.manager?.list()?.activeId || null;
    const recent = activeId ? this.recentGoals.get(activeId) : null;
    if (!recent || !recent.text) {
      return {
        ok: true,
        action: 'restarted',
        message: '运行时已重建；core 不重放历史',
      };
    }

    const session = this.manager.current();
    return this.submitRecentGoal(session, activeId, recent);
  }

  async submitRecentGoal(session, sessionId, recent) {
    let settleOutcome;
    let settled = false;
    const outcomePromise = new Promise((resolve) => {
      settleOutcome = (outcome) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(outcome);
      };
    });
    this.pendingAccept = {
      sessionId,
      resolve: (info) => settleOutcome({ accepted: true, info }),
    };

    const turn = Promise.resolve().then(() => session.startTurn(recent.text, []));
    turn.then(
      () => settleOutcome({ accepted: false }),
      (error) => settleOutcome({ accepted: false, error }),
    );
    let outcome;
    try {
      outcome = await outcomePromise;
    } finally {
      if (this.pendingAccept?.sessionId === sessionId) {
        this.pendingAccept = null;
      }
      turn.catch(() => {});
    }

    if (!outcome.accepted) {
      const detail = outcome.error?.message ? `：${outcome.error.message}` : '';
      return {
        ok: false,
        action: 'rejected',
        message: `core 未接受最近目标${detail}`,
      };
    }
    return {
      ok: true,
      action: 'submitted',
      ...(recent.hadImages ? { imagesDropped: true } : {}),
      message: recent.hadImages
        ? '已重放文字目标；图片需重新附加'
        : '已重放最近目标',
    };
  }

  setCapabilityEnabled(target, enabled) {
    if (!this.loadedConfig || this.runtimeState === RUNTIME_STATES.CONFIG_FATAL) {
      return { ok: false, message: '配置未加载，请先修复配置文件' };
    }
    try {
      setCapabilityEnabled(this.loadedConfig.configPath, target, enabled);
    } catch (err) {
      return { ok: false, message: this.safe(err.message) };
    }

    let next;
    try {
      next = this.loadConfig({
        userDataDir: this.userDataDir,
        configPath: this.configPath,
      });
    } catch (err) {
      this.configError = err.message;
      this.runtimeState = RUNTIME_STATES.CONFIG_FATAL;
      this.startupIssue = {
        kind: RUNTIME_STATES.CONFIG_FATAL,
        message: this.safe(`配置已写入，但重新读取失败：${err.message}`),
      };
      this.publishState();
      return { ok: false, message: this.startupIssue.message };
    }

    this.loadedConfig = next;
    this.configError = '';
    if (!this.manager) {
      this.runtimeStale = true;
      this.publishState();
      return {
        ok: true,
        applied: false,
        message: '能力配置已保存，将在模型运行时启动后生效',
      };
    }

    this.manager.updateLoaded(next);
    const applied = this.manager.reconfigure();
    if (!applied || applied.ok === false) {
      return {
        ok: false,
        applied: false,
        message: this.safe(applied?.message || '能力配置应用失败'),
      };
    }
    this.publishState();
    return {
      ok: true,
      applied: Boolean(applied.applied),
      message: applied.applied ? '新配置已生效' : '当前回合结束后生效',
    };
  }

  async shutdown(options) {
    const manager = this.manager;
    this.manager = null;
    this.pendingAccept = null;
    if (!manager) {
      return true;
    }
    return manager.shutdown(options);
  }
}

module.exports = {
  RUNTIME_STATES,
  RuntimeController,
  withApiKeyEnv,
};
