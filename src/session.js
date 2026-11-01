'use strict';

const { CODES } = require('./binding');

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
    config,
    configJson,
    onEvent = () => {},
    onState = () => {},
    onNotice = () => {},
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
    this.configJson = configJson || JSON.stringify(config);
    this.onEvent = onEvent;
    this.onState = onState;
    this.onNotice = onNotice;
    this.pollIntervalMs = pollIntervalMs;
    this.sleep = sleep;

    this.engine = null;
    this.activeRun = null;
    this.turnPromise = null;
    this.phase = 'starting';
    this.status = null;
  }

  open() {
    if (this.engine) {
      return this.snapshot();
    }
    const engine = this.binding.engineCreate(this.configJson);
    try {
      this.status = this.binding.taskStatus(engine);
    } catch (err) {
      this.binding.engineDestroy(engine);
      throw err;
    }
    this.engine = engine;
    this.phase = this.status === CODES.STATUS_RUNNING ? 'needs-resume' : 'idle';
    this.publishState();
    return this.snapshot();
  }

  snapshot() {
    return { phase: this.phase, status: this.status };
  }

  startTurn(text) {
    const goal = typeof text === 'string' ? text.trim() : '';
    if (!goal) {
      return Promise.resolve({ ignored: true });
    }
    return this.trackTurn(() => this.runTurn(goal));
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
      this.binding.engineDestroy(this.engine);
      this.engine = null;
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

  async runTurn(goal) {
    try {
      if (!this.engine || this.phase === 'fatal') {
        this.notice('引擎不可用；请重启应用');
        return;
      }
      const status = this.binding.taskStatus(this.engine);
      this.status = status;

      let run;
      if (status === CODES.STATUS_IDLE) {
        run = this.binding.submit(this.engine, goal);
      } else if (TERMINAL_STATUSES.has(status)) {
        run = this.binding.continueTask(this.engine, goal);
      } else if (status === CODES.STATUS_RUNNING) {
        this.phase = 'needs-resume';
        this.publishState();
        this.notice('任务仍在运行中，请先恢复未完成的回合');
        return;
      } else {
        this.notice(`无法从状态 ${status} 开始新回合`);
        return;
      }
      await this.executeRun(run);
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
    } catch (err) {
      this.handleTurnFailure(err, '恢复失败');
    } finally {
      this.finishTurn();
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

    for (;;) {
      let result;
      try {
        result = this.binding.pollEvent(run);
      } catch (err) {
        failure = err;
        break;
      }

      if (result.code === CODES.POLL_OK) {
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
      } else if (result.code === CODES.POLL_EMPTY) {
        await this.sleep(this.pollIntervalMs);
      } else if (result.code === CODES.POLL_CLOSED) {
        break;
      } else {
        failure = new Error(`unexpected poll code: ${result.code}`);
        break;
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
      if (result.code === CODES.POLL_CLOSED) {
        return true;
      }
      if (result.code === CODES.POLL_EMPTY) {
        await this.sleep(this.pollIntervalMs);
      }
    }
    return false;
  }

  async recoverPoisoned() {
    this.binding.engineDestroy(this.engine);
    this.engine = null;
    this.activeRun = null;
    this.status = null;
    this.phase = 'recovering';
    this.publishState();
    this.notice('检测到后台回合异常结束，正在恢复任务');

    try {
      this.engine = this.binding.engineCreate(this.configJson);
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
      this.binding.engineDestroy(this.engine);
      this.engine = null;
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
