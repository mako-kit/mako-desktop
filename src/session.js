'use strict';

const { CODES, STEER_INJECTED } = require('./binding');
const { HostToolScheduler } = require('./host-tools/scheduler');

const TERMINAL_STATUSES = new Set([
  CODES.STATUS_DONE,
  CODES.STATUS_CANCELLED,
  CODES.STATUS_FAILED,
  CODES.STATUS_BUDGET_EXCEEDED,
  CODES.STATUS_INTERRUPTED,
]);

const terminalEventTypes = new Set(['done', 'error']);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class Session {
  constructor({
    binding,
    engineCreate = null,
    hostTools = null,
    config,
    configJson,
    onEvent = () => {},
    onState = () => {},
    onNotice = () => {},
    onQueue = () => {},
    onRunStarted = () => {},
    onRunAccepted = () => {},
    onHostToolState = () => {},
    runOptions = {},
    pollIntervalMs = 25,
    sleep = defaultSleep,
  }) {
    if (!binding) {
      throw new Error('Session requires a binding');
    }
    if (!configJson && !config) {
      throw new Error('Session requires config or configJson');
    }

    this.binding = binding;
    this.engineCreate = engineCreate || binding.engineCreate.bind(binding);
    this.hostTools = hostTools;
    this.configJson = configJson || JSON.stringify(config);
    this.onEvent = onEvent;
    this.onState = onState;
    this.onNotice = onNotice;
    this.onQueue = onQueue;
    this.onRunStarted = onRunStarted;
    this.onRunAccepted = onRunAccepted;
    this.onHostToolState = onHostToolState;
    this.runOptions = { ...runOptions };
    this.pollIntervalMs = pollIntervalMs;
    this.sleep = sleep;

    this.engine = null;
    this.hostScheduler = null;
    this.activeRun = null;
    this.turnPromise = null;
    this.phase = 'starting';
    this.status = null;
    // 仅用于显示：本会话输入过的排队文字（enqueue / steer 降级的返回 id → goal）。
    // 队列真相永远来自 mako_queue_snapshot；这里不参与任何判定。
    this.knownGoals = new Map();
  }

  open() {
    if (this.engine) {
      return this.snapshot();
    }
    const engine = this.createRegisteredEngine();
    try {
      this.status = this.binding.taskStatus(engine);
    } catch (err) {
      this.hostScheduler?.close('engine_create_failed');
      this.hostScheduler = null;
      this.binding.engineDestroy(engine);
      throw err;
    }
    this.engine = engine;
    this.phase = this.status === CODES.STATUS_RUNNING ? 'needs-resume' : 'idle';
    this.publishState();
    return this.snapshot();
  }

  createRegisteredEngine() {
    const engine = this.engineCreate(this.configJson);
    try {
      if (this.hostTools) {
        this.binding.registerHostTools(engine, JSON.stringify(this.hostTools.manifest));
        this.hostScheduler = new HostToolScheduler({
          binding: this.binding,
          engine,
          hostTools: this.hostTools,
          onState: this.onHostToolState,
        });
      }
      return engine;
    } catch (error) {
      this.hostScheduler?.close('registration_failed');
      this.hostScheduler = null;
      this.binding.engineDestroy(engine);
      throw error;
    }
  }

  destroyEngine(reason = 'engine_closed') {
    this.hostScheduler?.close(reason);
    this.hostScheduler = null;
    if (this.engine) {
      this.binding.engineDestroy(this.engine);
      this.engine = null;
    }
  }

  snapshot() {
    return { phase: this.phase, status: this.status };
  }

  startTurn(text, images = [], options = this.runOptions) {
    const goal = typeof text === 'string' ? text.trim() : '';
    if (!goal) {
      return Promise.resolve({ ignored: true });
    }
    const frozenOptions = { ...options };
    return this.trackTurn(() => this.runTurn(goal, images, frozenOptions));
  }

  setRunOptions(options) {
    this.runOptions = { ...options };
  }

  // steer 三种去向：注入活动 run / 终态竞争下被 core 降级入队 / 调用被拒绝。
  steer(text) {
    const goal = typeof text === 'string' ? text.trim() : '';
    if (!goal) {
      return { outcome: 'rejected', message: '内容为空' };
    }
    if (!this.activeRun) {
      return { outcome: 'rejected', message: '当前没有运行中的回合，可改用排队' };
    }
    let id;
    try {
      id = this.binding.steer(this.activeRun, goal);
    } catch (err) {
      return { outcome: 'rejected', message: err.message };
    }
    if (id === STEER_INJECTED) {
      return { outcome: 'injected' };
    }
    const key = String(id);
    this.knownGoals.set(key, goal);
    this.publishQueue();
    return { outcome: 'queued', id: key };
  }

  enqueue(text) {
    const goal = typeof text === 'string' ? text.trim() : '';
    if (!goal) {
      return { ok: false, message: '内容为空' };
    }
    if (!this.engine || this.phase === 'fatal') {
      return { ok: false, message: '引擎不可用' };
    }
    let id;
    try {
      id = this.binding.enqueue(this.engine, goal);
    } catch (err) {
      return { ok: false, message: err.message };
    }
    const key = String(id);
    this.knownGoals.set(key, goal);
    if (this.turnPromise) {
      this.publishQueue();
    } else {
      // 空闲时 core 会立即把该条排空为后续 run，经 mako_next_run 取回驱动。
      this.trackTurn(() => this.drainIdle());
    }
    return { ok: true, id: key };
  }

  cancelQueued(id) {
    if (!this.engine || this.phase === 'fatal') {
      return { ok: false, message: '引擎不可用' };
    }
    const key = String(id);
    let removed;
    try {
      removed = this.binding.cancelQueued(this.engine, BigInt(key));
    } catch (err) {
      return { ok: false, message: err.message };
    }
    if (removed) {
      this.knownGoals.delete(key);
    }
    this.publishQueue();
    return { ok: true, removed };
  }

  queueSnapshot() {
    if (!this.engine) {
      return [];
    }
    const items = this.binding.queueSnapshot(this.engine).map((item) => ({
      id: String(item.id),
      goal: typeof item.goal === 'string' ? item.goal : '',
    }));
    for (const item of items) {
      if (!this.knownGoals.has(item.id)) {
        this.knownGoals.set(item.id, item.goal);
      }
    }
    return items;
  }

  publishQueue() {
    try {
      this.onQueue(this.queueSnapshot());
    } catch (err) {
      this.notice(`读取队列失败: ${err.message}`);
    }
  }

  resume() {
    return this.trackTurn(() => this.resumeRun());
  }

  decide(callId, decision) {
    if (!this.activeRun) {
      this.notice('当前没有可确认的动作');
      return false;
    }
    if (typeof callId !== 'string' || callId.length === 0) {
      throw new Error('call_id must be a non-empty string');
    }

    let decisionCode;
    if (decision === true || decision === 'approve') {
      decisionCode = CODES.DECISION_APPROVE;
    } else if (decision === false || decision === 'reject') {
      decisionCode = CODES.DECISION_REJECT;
    } else {
      throw new Error('decision must be approve or reject');
    }
    this.binding.decide(this.activeRun, callId, decisionCode);
    return true;
  }

  cancel() {
    if (!this.activeRun) {
      this.notice('当前没有运行中的回合');
      return false;
    }
    if (this.phase === 'cancelling') {
      return true;
    }
    this.binding.cancel(this.activeRun);
    this.phase = 'cancelling';
    this.publishState();
    return true;
  }

  async shutdown({ timeoutMs = 2000 } = {}) {
    if (this.activeRun) {
      try {
        this.cancel();
      } catch (err) {
        this.notice(`退出前取消失败: ${err.message}`);
      }
    }

    const turn = this.turnPromise;
    if (turn) {
      await Promise.race([
        turn.then(
          () => {},
          () => {},
        ),
        this.sleep(timeoutMs),
      ]);
    }

    if (this.activeRun) {
      this.notice('退出前仍有活动回合，未销毁 engine');
      return false;
    }
    return this.dispose();
  }

  dispose() {
    if (this.activeRun) {
      return false;
    }
    if (this.engine && this.phase === 'fatal') {
      return false;
    }
    if (this.engine) {
      this.destroyEngine();
    }
    return true;
  }

  trackTurn(run) {
    if (this.turnPromise) {
      this.notice('当前回合仍在进行，请等待或取消');
      return this.turnPromise;
    }
    const promise = Promise.resolve().then(run);
    this.turnPromise = promise;
    promise
      .finally(() => {
        if (this.turnPromise === promise) {
          this.turnPromise = null;
        }
      })
      .catch(() => {});
    return promise;
  }

  async runTurn(goal, images = [], options = {}) {
    try {
      if (!this.engine || this.phase === 'fatal') {
        this.notice('引擎不可用；请重启应用');
        return;
      }
      const status = this.binding.taskStatus(this.engine);
      this.status = status;

      let run;
      const withImages = Array.isArray(images) && images.length > 0;
      if (status === CODES.STATUS_IDLE) {
        run = this.binding.submitInputWithOptions
          ? this.binding.submitInputWithOptions(this.engine, goal, images, options)
          : withImages
            ? this.binding.submitInput(this.engine, goal, images)
            : this.binding.submit(this.engine, goal);
      } else if (TERMINAL_STATUSES.has(status)) {
        run = this.binding.continueTaskInputWithOptions
          ? this.binding.continueTaskInputWithOptions(this.engine, goal, images, options)
          : withImages
            ? this.binding.continueTaskInput(this.engine, goal, images)
            : this.binding.continueTask(this.engine, goal);
      } else if (status === CODES.STATUS_RUNNING) {
        this.phase = 'needs-resume';
        this.publishState();
        this.notice('任务仍在运行中，请先恢复未完成的回合');
        return;
      } else {
        this.notice(`无法从状态 ${status} 开始新回合`);
        return;
      }
      this.onRunAccepted({ text: goal, hadImages: withImages, options: { ...options } });
      await this.executeRun(run);
      await this.drainQueue();
    } catch (err) {
      this.handleTurnFailure(err, '回合失败');
    } finally {
      this.finishTurn();
    }
  }

  async resumeRun() {
    try {
      if (!this.engine || this.phase === 'fatal') {
        this.notice('引擎不可用；请重启应用');
        return;
      }
      const status = this.binding.taskStatus(this.engine);
      this.status = status;
      if (status !== CODES.STATUS_RUNNING) {
        this.notice(`当前状态 ${status} 无需恢复`);
        return;
      }

      const run = this.binding.resume(this.engine);
      await this.executeRun(run);
      await this.drainQueue();
    } catch (err) {
      this.handleTurnFailure(err, '恢复失败');
    } finally {
      this.finishTurn();
    }
  }

  async drainIdle() {
    try {
      await this.drainQueue();
    } catch (err) {
      this.handleTurnFailure(err, '排队回合失败');
    } finally {
      this.finishTurn();
    }
  }

  // run 到达终态后，core 已把输入队列排空为下一个 run；逐个取回驱动，直到 POLL_EMPTY。
  async drainQueue() {
    for (;;) {
      if (!this.engine || this.phase === 'fatal') {
        return;
      }
      const run = await this.awaitNextRun();
      if (!run) {
        this.publishQueue();
        return;
      }
      let items = [];
      try {
        items = this.queueSnapshot();
      } catch (err) {
        this.notice(`读取队列失败: ${err.message}`);
      }
      // 起跑项 = 已知但已离开快照的最早一条（core 在上一 run 终态时就已取走它）。
      const pending = new Set(items.map((item) => item.id));
      const startedId = [...this.knownGoals.keys()].find((key) => !pending.has(key)) ?? null;
      const goal = startedId ? this.knownGoals.get(startedId) : '';
      if (startedId) {
        this.knownGoals.delete(startedId);
      }
      this.onQueue(items);
      this.onRunStarted({ source: 'queue', id: startedId, goal });
      await this.executeRun(run);
    }
  }

  // 上一 run 的 POLL_CLOSED 与 core 自动起下一 run 之间有时间窗：此刻 next_run 可能仍是
  // POLL_EMPTY，且快照已少一项、status 尚未变 RUNNING（实测）。只要还有“本会话提交过、
  // 已离开快照但尚未驱动”的条目，或快照非空、或 RUNNING，就在有限时间内继续取；否则那个
  // run 会无人 poll。时间窗由 core 决定，壳只等待（见 spec K8）。
  async awaitNextRun({ timeoutMs = 2000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const run = this.binding.nextRun(this.engine);
      if (run) {
        return run;
      }
      const snapshot = this.binding.queueSnapshot(this.engine).map((item) => String(item.id));
      const pending = new Set(snapshot);
      const taken = [...this.knownGoals.keys()].filter((key) => !pending.has(key));
      const running = this.binding.taskStatus(this.engine) === CODES.STATUS_RUNNING;
      if (snapshot.length === 0 && taken.length === 0 && !running) {
        return null;
      }
      if (Date.now() >= deadline) {
        for (const key of taken) {
          this.knownGoals.delete(key);
        }
        if (taken.length > 0) {
          this.notice('排队的输入未能取得对应回合（core 未在预期时间内启动），已从列表移除');
        }
        return null;
      }
      await this.sleep(this.pollIntervalMs);
    }
  }

  async executeRun(run, { allowRecovery = true } = {}) {
    this.activeRun = run;
    this.phase = 'running';
    this.publishState();
    try {
      await this.drive(run, { allowRecovery });
    } finally {
      this.activeRun = null;
    }
  }

  finishTurn() {
    if (this.phase !== 'fatal') {
      this.refreshAfterTurn();
    }
    this.turnPromise = null;
  }

  handleTurnFailure(err, prefix) {
    if (err.runLive) {
      this.phase = 'fatal';
      this.publishState();
      this.notice(`${prefix}: ${err.message}；仍有活动回合，未销毁 engine`);
      return;
    }
    this.notice(`${prefix}: ${err.message}`);
  }

  async drive(run, { allowRecovery }) {
    let sawTerminal = false;
    let failure = null;

    let closed = false;
    for (;;) {
      let eventActivity = false;
      let hostActivity = false;
      try {
        for (let index = 0; index < 32; index += 1) {
          const result = this.binding.pollEvent(run);
          if (result.code === CODES.POLL_EMPTY) break;
          if (result.code === CODES.POLL_CLOSED) {
            closed = true;
            break;
          }
          if (result.code !== CODES.POLL_OK) {
            throw new Error(`unexpected poll code: ${result.code}`);
          }
          eventActivity = true;
          let envelope;
          try {
            envelope = JSON.parse(result.bytes.toString('utf8'));
          } catch (err) {
            this.notice(`丢弃无法解析的事件: ${err.message}`);
            continue;
          }
          if (terminalEventTypes.has(envelope.event?.type)) {
            sawTerminal = true;
          }
          this.onEvent(envelope);
        }
        hostActivity = this.hostScheduler?.tick() || false;
      } catch (err) {
        failure = err;
        break;
      }
      if (closed) break;
      if (!eventActivity && !hostActivity) {
        await this.sleep(this.pollIntervalMs);
      } else if (this.hostScheduler?.pendingCount) {
        await this.sleep(this.pollIntervalMs);
      } else {
        await this.sleep(0);
      }
    }

    if (failure) {
      const closed = await this.drainAfterFailure(run);
      if (closed) {
        this.binding.runDestroy(run);
      }
      const error = new Error(failure.message, { cause: failure });
      error.runLive = !closed;
      throw error;
    }

    if (!sawTerminal) {
      this.binding.runDestroy(run);
      if (allowRecovery) {
        await this.recoverPoisoned();
      } else {
        this.failPoisonedEngine();
      }
      return;
    }

    this.binding.runDestroy(run);
  }

  async drainAfterFailure(run) {
    try {
      this.binding.cancel(run);
    } catch (_err) {}

    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      let result;
      try {
        result = this.binding.pollEvent(run);
      } catch (_err) {
        return false;
      }
      try {
        this.hostScheduler?.tick();
      } catch (_error) {
        return false;
      }
      if (result.code === CODES.POLL_CLOSED) return true;
      if (result.code === CODES.POLL_EMPTY) {
        await this.sleep(this.pollIntervalMs);
      } else {
        await this.sleep(0);
      }
    }
    return false;
  }

  async recoverPoisoned() {
    if (this.knownGoals.size > 0) {
      // 队列在 core 内存中，engine 重建即失（头文件语义）。
      this.knownGoals.clear();
      this.onQueue([]);
      this.notice('排队内容已随引擎重建清空');
    }
    this.destroyEngine('poisoned');
    this.activeRun = null;
    this.status = null;
    this.phase = 'recovering';
    this.publishState();
    this.notice('检测到后台回合异常结束，正在恢复任务');

    try {
      this.engine = this.createRegisteredEngine();
      this.status = this.binding.taskStatus(this.engine);
      if (this.status !== CODES.STATUS_RUNNING) {
        this.phase = 'idle';
        this.publishState();
        this.notice('恢复已完成，但没有未完成的回合');
        return;
      }

      const run = this.binding.resume(this.engine);
      await this.executeRun(run, { allowRecovery: false });
    } catch (err) {
      if (err.runLive) {
        this.phase = 'fatal';
        this.publishState();
        this.notice(`恢复失败: ${err.message}；仍有活动回合，未销毁 engine`);
        return;
      }
      this.failPoisonedEngine();
      this.notice(`恢复失败: ${err.message}`);
    }
  }

  failPoisonedEngine() {
    if (this.engine) {
      this.destroyEngine('poisoned');
    }
    this.activeRun = null;
    this.status = null;
    this.phase = 'fatal';
    this.publishState();
    this.notice('后台回合异常结束，任务无法自动恢复；请重启应用');
  }

  refreshAfterTurn() {
    if (!this.engine) {
      return;
    }
    try {
      this.status = this.binding.taskStatus(this.engine);
      this.phase = this.status === CODES.STATUS_RUNNING ? 'needs-resume' : 'idle';
    } catch (err) {
      this.notice(`读取任务状态失败: ${err.message}`);
      this.phase = 'fatal';
    }
    this.publishState();
  }

  publishState() {
    this.onState(this.snapshot());
  }

  notice(message) {
    this.onNotice(message);
  }
}

module.exports = {
  Session,
  TERMINAL_STATUSES,
};
