'use strict';

const {
  describeModelAccess,
  saveModelAccess,
} = require('./model-access');
const { setCapabilityEnabled } = require('./capabilities');
const { fetchModelCatalog } = require('./model-catalog');
const {
  deleteModelConnection,
  listModelConnections,
  modelSnapshotForConnection,
  saveModelConnection,
  setCurrentModelConnection,
} = require('./model-connections');
const { gatewayBaseUrl } = require('./provider-endpoints.mjs');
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

function publicMutationResult(result) {
  if (!result || typeof result !== 'object') return result;
  const { loaded: _loaded, ...view } = result;
  return view;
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
    emit = () => {},
    runtimeSearch = () => ({ resourcesPath: null }),
    fetchImpl = globalThis.fetch,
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
    this.emit = emit;
    this.runtimeSearch = runtimeSearch;
    this.fetchImpl = fetchImpl;

    this.runtimeState = null;
    this.runtimeStale = false;
    this.startupIssue = null;
    this.loadedConfig = null;
    this.configError = '';
    this.manager = null;
    this.binding = null;
    this.recentGoals = new Map();
    this.diagnostics = [];
    this.pendingAccept = null;
  }

  currentConnection() {
    if (!this.loadedConfig) return null;
    return this.loadedConfig.config.model_connections.find(
      (connection) => connection.id === this.loadedConfig.config.current_model_connection_id,
    ) || null;
  }

  resolveCredential(snapshot = null) {
    const ref = snapshot?.credentialRef || this.currentConnection()?.credential_ref;
    const credential = this.credentials.resolve(ref);
    if (
      !snapshot &&
      this.loadedConfig?.config.credential_binding_confirmed === false &&
      credential.source !== 'env'
    ) {
      return { key: null, source: 'missing' };
    }
    return credential;
  }

  credentialIssue(credential) {
    if (credential.source === 'secure-store-unavailable') return '系统安全凭证存储不可用；请设置 MAKO_API_KEY';
    if (credential.source === 'unreadable') return '安全凭证无法读取，请重新保存';
    return '未找到可用的模型凭证，请配置模型连接';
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

    const credential = this.resolveCredential();
    if (!credential.key) {
      this.runtimeState = RUNTIME_STATES.NEEDS_CREDENTIAL;
      this.runtimeStale = false;
      this.startupIssue = {
        kind: RUNTIME_STATES.NEEDS_CREDENTIAL,
        message: this.credentialIssue(credential),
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
    this.diagnostics = [];
    this.binding = this.createBinding({ libraryPath: library.path });

    const registry = new this.SessionRegistry({
      userDataDir: this.userDataDir,
      defaultTaskdir: this.loadedConfig.config.taskdir,
      defaultModelSnapshot: modelSnapshotForConnection(this.currentConnection()),
    });
    const manager = new this.SessionManager({
      binding: this.binding,
      loaded: this.loadedConfig,
      registry,
      post: (message) => this.publish(message),
      engineCreate: (configJson, snapshot) => this.engineCreate(configJson, snapshot),
      onRunAccepted: (info) => this.acceptRun(info),
    });
    this.manager = manager;
    manager.boot();
    for (const item of this.diagnostics) {
      this.publish({ type: 'diagnostic', ...item });
    }
    return manager;
  }

  engineCreate(configJson, snapshot = null) {
    if (!this.binding) {
      throw new Error('运行时尚未创建');
    }
    const credential = this.resolveCredential(snapshot);
    if (!credential.key) {
      throw new Error('未找到可用的模型凭证');
    }
    return this.binding.engineCreateWithApiKey(configJson, credential.key);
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
      const refs = new Set();
      const current = this.currentConnection();
      if (current) refs.add(current.credential_ref);
      for (const session of this.manager?.registry?.list?.() || []) {
        if (session.modelSnapshot?.credentialRef) refs.add(session.modelSnapshot.credentialRef);
      }
      const keys = [];
      for (const ref of refs) {
        const key = this.credentials.resolve(ref).key;
        if (key && !keys.includes(key)) keys.push(key);
      }
      return keys;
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
      const active = this.manager?.registry?.get?.(this.manager.activeId);
      const credential = this.resolveCredential(active?.modelSnapshot || null);
      if (!credential.key) {
        this.discardManager();
        this.runtimeState = RUNTIME_STATES.NEEDS_CREDENTIAL;
        this.runtimeStale = false;
        this.startupIssue = {
          kind: RUNTIME_STATES.NEEDS_CREDENTIAL,
          message: this.credentialIssue(credential),
        };
        this.publishState();
        return {
          ok: false,
          action: RUNTIME_STATES.NEEDS_CREDENTIAL,
          message: this.startupIssue.message,
        };
      }
      const applied = this.applyReconfigure();
      if (!applied.ok) {
        return applied;
      }
    }

    if (!this.manager) {
      const credential = this.resolveCredential();
      if (!credential.key) {
        this.runtimeState = RUNTIME_STATES.NEEDS_CREDENTIAL;
        this.startupIssue = {
          kind: RUNTIME_STATES.NEEDS_CREDENTIAL,
          message: this.credentialIssue(credential),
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
      authPath: this.credentials.storePath,
      credentials: this.credentials,
      configError: this.configError,
    });
  }

  reloadConfig() {
    return this.loadConfig({
      userDataDir: this.userDataDir,
      configPath: this.configPath,
    });
  }

  getModelConnections() {
    if (!this.loadedConfig) return { ok: false, message: '配置文件不可读，请先修复' };
    return listModelConnections(this.loadedConfig, this.credentials);
  }

  getModelCredential(id) {
    const connection = this.loadedConfig?.config.model_connections.find((item) => item.id === id);
    if (!connection) return { ok: false, message: '未知模型连接' };
    if (this.loadedConfig.config.credential_binding_confirmed === false) {
      return { ok: true, key: '', stored: false, envOverride: false };
    }
    const stored = this.credentials.readStored(connection.credential_ref);
    const effective = this.credentials.describe(connection.credential_ref);
    if (stored.source === 'unreadable') {
      return { ok: false, message: effective.label };
    }
    return {
      ok: true,
      key: stored.key || '',
      stored: Boolean(stored.key),
      envOverride: effective.source === 'env',
    };
  }

  saveModelConnection(payload = {}) {
    if (!this.loadedConfig) return { ok: false, message: '配置文件不可读，请先修复' };
    const result = saveModelConnection({
      loaded: this.loadedConfig,
      configPath: this.loadedConfig.configPath || this.configPath,
      payload,
      credentials: this.credentials,
      reload: () => this.reloadConfig(),
    });
    if (result.loaded && (result.ok || result.configSaved)) {
      this.loadedConfig = result.loaded;
      this.manager?.updateLoaded(this.loadedConfig);
      this.publishSessions();
      this.publishState();
    }
    let applied = false;
    if (result.ok && result.savedKey) {
      if (!this.manager && this.runtimeState === RUNTIME_STATES.NEEDS_CREDENTIAL) {
        try {
          this.createRuntime();
          this.runtimeState = RUNTIME_STATES.READY;
          this.runtimeStale = false;
          this.startupIssue = null;
          applied = true;
          this.publishState();
          this.publishSessions();
        } catch (error) {
          this.discardManager();
          this.setRuntimeFatal('runtime-fatal', `凭证已保存，但运行时启动失败：${error.message}`);
        }
      } else {
        this.markCredentialChanged(
          result.connection?.id,
          result.connection?.credentialRef,
        );
      }
    }
    return { ...publicMutationResult(result), applied };
  }

  deleteModelConnection(id) {
    if (!this.loadedConfig) return { ok: false, message: '配置文件不可读，请先修复' };
    const result = deleteModelConnection({
      loaded: this.loadedConfig,
      configPath: this.loadedConfig.configPath || this.configPath,
      id,
      usageCount: this.manager?.connectionUsage(id) || 0,
      credentials: this.credentials,
      reload: () => this.reloadConfig(),
    });
    if (result.ok && result.loaded) {
      this.loadedConfig = result.loaded;
      this.manager?.updateLoaded(this.loadedConfig);
      this.publishSessions();
    }
    return publicMutationResult(result);
  }

  setCurrentModelConnection(id) {
    if (!this.loadedConfig) return { ok: false, message: '配置文件不可读，请先修复' };
    const result = setCurrentModelConnection({
      loaded: this.loadedConfig,
      configPath: this.loadedConfig.configPath || this.configPath,
      id,
      reload: () => this.reloadConfig(),
    });
    if (result.ok) {
      this.loadedConfig = result.loaded;
      this.manager?.updateLoaded(this.loadedConfig);
      this.publishSessions();
    }
    return publicMutationResult(result);
  }

  deleteModelCredential(id) {
    const connection = this.loadedConfig?.config.model_connections.find((item) => item.id === id);
    if (!connection) return { ok: false, message: '未知模型连接' };
    if (this.loadedConfig.config.credential_binding_confirmed === false) {
      return { ok: false, message: '请先保存连接以确认凭证绑定' };
    }
    const result = this.credentials.remove(connection.credential_ref);
    if (result.ok && result.deleted) this.markCredentialChanged(id, connection.credential_ref);
    return result;
  }

  markCredentialChanged(connectionId, credentialRef = '') {
    const active = this.manager?.registry?.get?.(this.manager.activeId);
    if (
      active?.modelSnapshot?.connectionId !== connectionId &&
      active?.modelSnapshot?.credentialRef !== credentialRef
    ) return;
    this.runtimeStale = true;
    this.publishState();
  }

  async fetchModels(payload = {}) {
    if (!this.loadedConfig) return { ok: false, message: '配置文件不可读，请先修复' };
    const connection = payload.id
      ? this.loadedConfig.config.model_connections.find((item) => item.id === payload.id)
      : null;
    if (payload.id && !connection) {
      return { ok: false, kind: 'invalid_response', status: null, models: [], warnings: [], message: '未知模型 profile' };
    }
    const baseUrl = payload.baseUrl || connection?.base_url;
    let normalizedBaseUrl;
    try {
      normalizedBaseUrl = gatewayBaseUrl(baseUrl);
    } catch (error) {
      return { ok: false, kind: 'invalid_response', status: null, models: [], warnings: [], message: error.message };
    }
    const explicitCredentialRef = typeof payload.credentialRef === 'string'
      ? payload.credentialRef.trim()
      : '';
    const credentialRef = explicitCredentialRef || connection?.credential_ref || '';
    const suppliedKey = typeof payload.apiKey === 'string' ? payload.apiKey.trim() : '';
    const credentialOwner = credentialRef
      ? this.loadedConfig.config.model_connections.find(
          (item) => item.credential_ref === credentialRef &&
            credentialRef === `connection:${item.id}`,
        )
      : null;
    if (credentialRef && !credentialOwner && !suppliedKey) {
      return { ok: false, kind: 'invalid_response', status: null, models: [], warnings: [], message: '未知网关凭据来源' };
    }
    const credentialMatchesEndpoint = credentialOwner?.base_url === normalizedBaseUrl;
    const status = credentialMatchesEndpoint
      ? this.credentials.describe(credentialRef)
      : null;
    const explicit = status?.source === 'env'
      ? ''
      : suppliedKey;
    const resolved = explicit
      ? { key: explicit }
      : credentialMatchesEndpoint && (
        this.loadedConfig.config.credential_binding_confirmed !== false ||
        status?.source === 'env'
      )
        ? this.credentials.resolve(credentialRef)
        : { key: null };
    return fetchModelCatalog({
      baseUrl: normalizedBaseUrl,
      apiKey: resolved.key,
      fetchImpl: this.fetchImpl,
    });
  }

  setSessionModelSettings(payload = {}) {
    if (!this.manager) return { ok: false, message: '引擎不可用' };
    const result = this.manager.setModelSettings(payload.sessionId, payload);
    if (result.ok && result.applied) {
      this.runtimeStale = false;
      this.publishState();
    }
    return result;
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
    const connection = this.currentConnection();
    return this.fetchModels({
      id: connection?.id,
      baseUrl: payload.baseUrl,
      apiKey: payload.key,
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
        const credential = this.resolveCredential();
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
      return this.credentials.storePath;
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

    const credential = this.resolveCredential();
    if (!credential.key) {
      this.runtimeState = RUNTIME_STATES.NEEDS_CREDENTIAL;
      this.startupIssue = {
        kind: RUNTIME_STATES.NEEDS_CREDENTIAL,
        message: this.credentialIssue(credential),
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
};
