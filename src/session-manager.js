'use strict';

const { approvalModeForHostTools, toCoreConfig } = require('./config');
const { createDesktopHostTools } = require('./host-tools');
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
    });
  }

  openSession(id) {
    const entry = this.registry.get(id);
    if (!entry) {
      throw new Error(`unknown session: ${id}`);
    }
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
        ...(this.engineCreate ? { engineCreate: this.engineCreate } : {}),
        config: this.configFor(entry, hostTools.toolNames),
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
        onRunAccepted: (info) =>
          this.onRunAccepted({
            sessionId: entry.id,
            text: info?.text,
            hadImages: Boolean(info?.hadImages),
          }),
        ...(this.pollIntervalMs ? { pollIntervalMs: this.pollIntervalMs } : {}),
      });
      this.session = session;
      this.activeId = entry.id;
      session.open();
    } catch (err) {
      try {
        session?.dispose();
      } catch (_cleanupError) {}
      this.session = null;
      this.post({ type: 'state', sessionId: entry.id, phase: 'fatal', status: null });
      this.post({ type: 'notice', message: err.message });
      this.publishSessions();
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
