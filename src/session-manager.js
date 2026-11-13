'use strict';

const { approvalModeForHostTools, toCoreConfig } = require('./config');
const { createDesktopHostTools } = require('./host-tools');
const { modelSnapshotForConnection } = require('./model-connections');
const { Session } = require('./session');

// 持有会话登记表与唯一活动 Session（单 engine / 单活动 run 纪律）。
// 只做编排：切换、新建、按新配置重建 engine；推进与状态全部在 core。
class SessionManager {
  constructor({
    binding,
    loaded,
    registry,
    post = () => {},
    createSession = (options) => new Session(options),
    createHostTools = createDesktopHostTools,
    engineCreate = null,
    onRunAccepted = () => {},
    pollIntervalMs,
  }) {
    if (!binding || !loaded || !registry) {
      throw new Error('SessionManager requires binding, loaded config and registry');
    }
    this.binding = binding;
    this.loaded = loaded;
    this.registry = registry;
    this.post = post;
    this.createSession = createSession;
    this.createHostTools = createHostTools;
    this.engineCreate = engineCreate;
    this.onRunAccepted = onRunAccepted;
    this.pollIntervalMs = pollIntervalMs;
    this.session = null;
    this.activeId = null;
    this.pendingReconfigure = false;
  }

  boot() {
    this.openSession(this.registry.activeId());
    return this.list();
  }

  current() {
    if (!this.session) {
      throw new Error('engine is not ready');
    }
    return this.session;
  }

  busy() {
    return Boolean(this.session && this.session.turnPromise);
  }

  list() {
    const state = this.session ? this.session.snapshot() : { phase: 'fatal', status: null };
    const hostToolNames = this.session?.hostTools?.toolNames || [];
    return {
      activeId: this.activeId,
      pendingReconfigure: this.pendingReconfigure,
      sessions: this.registry.list().map((entry) => {
        const approvalMode = entry.approvalMode || this.loaded.config.approval_mode || 'on-request';
        const effectiveApprovalMode = approvalModeForHostTools(approvalMode, hostToolNames);
        return {
          id: entry.id,
          name: entry.name,
          createdAt: entry.createdAt,
          approvalMode,
          effectiveApprovalMode,
          execEnabled: hostToolNames.includes('mako__process__exec'),
          execRequiresConfirmation: approvalMode !== effectiveApprovalMode,
          modelSnapshot: entry.modelSnapshot ? { ...entry.modelSnapshot } : null,
          pendingModelSettings: entry.pendingModelSettings
            ? { ...entry.pendingModelSettings }
            : null,
          active: entry.id === this.activeId,
          ...(entry.id === this.activeId ? { phase: state.phase, status: state.status } : {}),
        };
      }),
    };
  }

  publishSessions() {
    this.post({ type: 'sessions', ...this.list() });
  }

  configFor(entry, hostToolNames) {
    return toCoreConfig(this.loaded.config, {
      taskdir: entry.taskdir,
      approvalMode: entry.approvalMode,
      hostToolNames,
      modelSnapshot: entry.modelSnapshot,
    });
  }

  runOptionsFor(entry) {
    const pending = entry.pendingModelSettings || {};
    const snapshot = entry.modelSnapshot || {};
    return {
      model: pending.model || snapshot.model || this.loaded.config.model,
      reasoning_effort:
        pending.reasoningEffort || snapshot.requestedReasoningEffort || 'auto',
    };
  }

  openSession(id, { modelSnapshot = null, commitModelSnapshot = false, reportFailure = true } = {}) {
    const registered = this.registry.get(id);
    if (!registered) {
      throw new Error(`unknown session: ${id}`);
    }
    const entry = modelSnapshot ? { ...registered, modelSnapshot } : registered;
    let session;
    try {
      const hostConfig = this.loaded.config.host_tools || {};
      const hostTools = this.createHostTools({
        workspaceRoot: this.loaded.config.workspace,
        deniedRoots: [entry.taskdir],
        allowedOrigins: hostConfig.allowed_origins || [],
        execAllowlist: hostConfig.exec_allowlist || [],
      });
      session = this.createSession({
        binding: this.binding,
        ...(this.engineCreate
          ? { engineCreate: (configJson) => this.engineCreate(configJson, entry.modelSnapshot) }
          : {}),
        config: this.configFor(entry, hostTools.toolNames),
        runOptions: this.runOptionsFor(entry),
        hostTools,
        onEvent: (envelope) => this.post({ type: 'event', sessionId: entry.id, envelope }),
        onHostToolState: (state) =>
          this.post({ type: 'host-tool-state', sessionId: entry.id, ...state }),
        onState: (state) => {
          this.post({ type: 'state', sessionId: entry.id, ...state });
          this.publishSessions();
        },
        onNotice: (message) => this.post({ type: 'notice', message }),
        onQueue: (items) => this.post({ type: 'queue', sessionId: entry.id, items }),
        onRunStarted: (info) => this.post({ type: 'run-started', sessionId: entry.id, ...info }),
        onRunAccepted: (info) => {
          const options = info?.options || this.runOptionsFor(entry);
          const current = this.registry.get(entry.id)?.modelSnapshot || entry.modelSnapshot;
          if (current) {
            this.registry.setModelSnapshot(entry.id, {
              ...current,
              model: options.model || current.model,
              requestedReasoningEffort: options.reasoning_effort || 'auto',
              effectiveReasoningEffort: options.reasoning_effort || 'auto',
              reasoningStatus: options.reasoning_effort === 'auto' ? 'omitted' : 'applied',
            });
            this.publishSessions();
          }
          this.onRunAccepted({
            sessionId: entry.id,
            text: info?.text,
            hadImages: Boolean(info?.hadImages),
            options,
          });
        },
        ...(this.pollIntervalMs ? { pollIntervalMs: this.pollIntervalMs } : {}),
      });
      this.session = session;
      this.activeId = entry.id;
      session.open();
      if (commitModelSnapshot && modelSnapshot) {
        this.registry.setModelSnapshot(entry.id, modelSnapshot);
      }
    } catch (err) {
      try {
        session?.dispose();
      } catch (_cleanupError) {}
      this.session = null;
      if (reportFailure) {
        this.post({ type: 'state', sessionId: entry.id, phase: 'fatal', status: null });
        this.post({ type: 'notice', message: err.message });
        this.publishSessions();
      }
      throw err;
    }
    this.publishSessions();
    return session;
  }

  closeSession() {
    if (!this.session) {
      return true;
    }
    if (!this.session.dispose()) {
      return false;
    }
    this.session = null;
    return true;
  }

  activate(id) {
    if (id === this.activeId && this.session) {
      return { ok: true };
    }
    if (!this.registry.get(id)) {
      return { ok: false, message: `未知会话：${id}` };
    }
    if (this.busy()) {
      return { ok: false, message: '当前会话仍有回合在进行，请等待结束或取消后再切换' };
    }
    if (!this.closeSession()) {
      return { ok: false, message: '当前会话的引擎无法安全关闭，请重启应用' };
    }
    this.registry.setActive(id);
    this.pendingReconfigure = false;
    this.post({ type: 'session-switched', sessionId: id });
    try {
      this.openSession(id);
    } catch (err) {
      return { ok: false, message: err.message };
    }
    return { ok: true };
  }

  create(name) {
    if (this.busy()) {
      return { ok: false, message: '当前会话仍有回合在进行，请等待结束或取消后再新建' };
    }
    const entry = this.registry.create(name);
    const result = this.activate(entry.id);
    return result.ok ? { ok: true, id: entry.id } : result;
  }

  setApprovalMode(id, mode) {
    this.registry.setApprovalMode(id, mode);
    if (id === this.activeId) {
      return this.reconfigure();
    }
    this.publishSessions();
    return { ok: true, applied: true };
  }

  connectionUsage(id) {
    return this.registry.connectionUsage(id);
  }

  setModelSettings(id, { connectionId, model, reasoningEffort = 'auto' } = {}) {
    if (id !== this.activeId || !this.session) {
      return { ok: false, message: '只能修改当前会话的模型设置' };
    }
    if (this.busy() || this.session.snapshot().phase !== 'idle') {
      return { ok: false, message: '当前回合尚未结束，不能切换模型设置' };
    }
    const connection = this.loaded.config.model_connections.find(
      (item) => item.id === connectionId,
    );
    if (!connection) return { ok: false, message: '未知模型连接' };
    if ((connection.kind || 'chat') !== 'chat') {
      return { ok: false, message: '此模型 profile 的宿主产物链尚未接入，不能作为聊天模型运行' };
    }
    const selectedModel = typeof model === 'string' ? model.trim() : '';
    if (!selectedModel) return { ok: false, message: '模型名称不能为空' };
    if (selectedModel !== connection.model) {
      return { ok: false, message: '模型 ID 与所选 profile 不一致，请在模型设置中保存该模型' };
    }
    if (!['auto', 'low', 'medium', 'high'].includes(reasoningEffort)) {
      return { ok: false, message: '无效的推理强度' };
    }
    if (reasoningEffort !== 'auto' && connection.reasoning_effort_support !== 'supported') {
      return { ok: false, message: '此连接未声明支持非自动推理强度' };
    }
    const previous = this.registry.get(id).modelSnapshot;
    const candidate = {
      connectionId: connection.id,
      connectionName: connection.name,
      baseUrl: connection.base_url,
      model: selectedModel,
      credentialRef: connection.credential_ref,
      kind: connection.kind,
      imageInput: connection.image_input,
      toolSupport: connection.tool_support,
      reasoningEffortSupport: connection.reasoning_effort_support,
      requestedReasoningEffort: reasoningEffort,
      effectiveReasoningEffort: reasoningEffort,
      reasoningStatus: reasoningEffort === 'auto' ? 'omitted' : 'applied',
    };
    const changesEngine =
      !previous ||
      previous.connectionId !== candidate.connectionId ||
      previous.baseUrl !== candidate.baseUrl ||
      previous.credentialRef !== candidate.credentialRef;
    if (changesEngine) {
      if (!this.closeSession()) {
        return { ok: false, message: '当前会话的引擎无法安全关闭，模型连接未切换' };
      }
      try {
        this.openSession(id, {
          modelSnapshot: candidate,
          commitModelSnapshot: true,
          reportFailure: false,
        });
      } catch (switchError) {
        try {
          this.openSession(id, { reportFailure: false });
        } catch (restoreError) {
          this.post({ type: 'state', sessionId: id, phase: 'fatal', status: null });
          this.post({
            type: 'notice',
            message: `模型连接切换失败，旧连接也无法恢复：${restoreError.message}`,
          });
          this.publishSessions();
          return { ok: false, message: `模型连接切换失败：${switchError.message}` };
        }
        this.post({ type: 'notice', message: '模型连接切换失败，已恢复旧连接' });
        return { ok: false, message: `模型连接切换失败：${switchError.message}` };
      }
      this.post({ type: 'notice', message: '模型连接已切换' });
      return { ok: true, applied: true, modelSnapshot: candidate };
    }
    this.registry.setPendingModelSettings(id, {
      model: selectedModel,
      reasoningEffort,
    });
    this.session.setRunOptions({ model: selectedModel, reasoning_effort: reasoningEffort });
    this.publishSessions();
    return { ok: true, applied: false, pending: true };
  }

  // 配置变化（审批模式、能力开关）后用新配置重建当前 engine。
  // 运行中不打断：等当前回合（含队列续跑）结束后再重建。
  reconfigure() {
    if (!this.session) {
      return { ok: false, message: '引擎不可用' };
    }
    if (this.busy()) {
      if (!this.pendingReconfigure) {
        this.pendingReconfigure = true;
        const turn = this.session.turnPromise;
        turn.finally(() => {
          if (this.pendingReconfigure) {
            this.applyReconfigure();
          }
        }).catch(() => {});
      }
      this.publishSessions();
      return { ok: true, applied: false };
    }
    return this.applyReconfigure();
  }

  applyReconfigure() {
    this.pendingReconfigure = false;
    const id = this.activeId;
    if (!this.closeSession()) {
      this.publishSessions();
      return { ok: false, message: '当前会话的引擎无法安全关闭，配置未生效' };
    }
    try {
      this.openSession(id);
    } catch (err) {
      return { ok: false, message: err.message };
    }
    this.post({ type: 'notice', message: '新配置已生效' });
    return { ok: true, applied: true };
  }

  updateLoaded(loaded) {
    this.loaded = loaded;
    const current = loaded.config.model_connections.find(
      (connection) => connection.id === loaded.config.current_model_connection_id,
    );
    if (current) {
      this.registry.setDefaultModelSnapshot(modelSnapshotForConnection(current));
    }
  }

  async shutdown(options) {
    const session = this.session;
    this.session = null;
    if (!session) {
      return true;
    }
    return session.shutdown(options);
  }
}

module.exports = {
  SessionManager,
};
