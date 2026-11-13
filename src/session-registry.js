'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { writeJsonAtomic } = require('./json-file');
const { APPROVAL_MODES } = require('./config');

// 会话登记表：只存壳自己定义的东西（名称、taskdir、创建时间、审批模式偏好），
// 不存任何 core 状态——任务状态一律经 mako_task_status 读取（review 原则第十五条）。

const REGISTRY_VERSION = 2;
const DEFAULT_SESSION_ID = 'default';

function isApprovalMode(value) {
  return APPROVAL_MODES.includes(value);
}

function readJson(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      return null;
    }
    throw new Error(`failed to read ${file}: ${err.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`invalid JSON in ${file}: ${err.message}`);
  }
}

function normalizeModelSnapshot(value, fallback = null) {
  const source = value && typeof value === 'object' ? value : fallback;
  if (!source) return null;
  const required = ['connectionId', 'connectionName', 'baseUrl', 'model', 'credentialRef'];
  if (required.some((field) => typeof source[field] !== 'string' || !source[field])) return null;
  const requested = ['auto', 'low', 'medium', 'high'].includes(source.requestedReasoningEffort)
    ? source.requestedReasoningEffort
    : 'auto';
  return {
    connectionId: source.connectionId,
    connectionName: source.connectionName,
    baseUrl: source.baseUrl,
    model: source.model,
    credentialRef: source.credentialRef,
    kind: source.kind || 'chat',
    imageInput: source.imageInput === true,
    toolSupport: source.toolSupport === true,
    reasoningEffortSupport: source.reasoningEffortSupport || 'unknown',
    requestedReasoningEffort: requested,
    effectiveReasoningEffort: source.effectiveReasoningEffort || requested,
    reasoningStatus: source.reasoningStatus || (requested === 'auto' ? 'omitted' : 'applied'),
  };
}

function normalizeEntry(entry, defaultModelSnapshot = null) {
  if (!entry || typeof entry !== 'object') {
    return null;
  }
  if (typeof entry.id !== 'string' || typeof entry.taskdir !== 'string') {
    return null;
  }
  return {
    id: entry.id,
    name: typeof entry.name === 'string' && entry.name.trim() ? entry.name : entry.id,
    taskdir: entry.taskdir,
    createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : new Date(0).toISOString(),
    ...(isApprovalMode(entry.approvalMode) ? { approvalMode: entry.approvalMode } : {}),
    ...(normalizeModelSnapshot(entry.modelSnapshot, defaultModelSnapshot)
      ? { modelSnapshot: normalizeModelSnapshot(entry.modelSnapshot, defaultModelSnapshot) }
      : {}),
    ...(entry.pendingModelSettings && typeof entry.pendingModelSettings === 'object'
      ? { pendingModelSettings: { ...entry.pendingModelSettings } }
      : {}),
  };
}

class SessionRegistry {
  constructor({ userDataDir, defaultTaskdir, defaultModelSnapshot = null, now = () => new Date() }) {
    if (!userDataDir) {
      throw new Error('SessionRegistry requires userDataDir');
    }
    if (!defaultTaskdir) {
      throw new Error('SessionRegistry requires defaultTaskdir');
    }
    this.file = path.join(userDataDir, 'sessions.json');
    this.sessionsRoot = path.join(userDataDir, 'sessions');
    this.defaultTaskdir = defaultTaskdir;
    this.defaultModelSnapshot = normalizeModelSnapshot(defaultModelSnapshot);
    this.now = now;
    this.data = this.load();
  }

  load() {
    const stored = readJson(this.file);
    const sessions = Array.isArray(stored?.sessions)
      ? stored.sessions.map((entry) => normalizeEntry(entry, this.defaultModelSnapshot)).filter(Boolean)
      : [];
    if (!sessions.some((entry) => entry.id === DEFAULT_SESSION_ID)) {
      // MVP 时期的 taskdir 作为默认会话出现，不迁移、不改动。
      sessions.unshift({
        id: DEFAULT_SESSION_ID,
        name: '默认会话',
        taskdir: this.defaultTaskdir,
        createdAt: this.now().toISOString(),
        ...(this.defaultModelSnapshot ? { modelSnapshot: { ...this.defaultModelSnapshot } } : {}),
      });
    }
    const activeId = sessions.some((entry) => entry.id === stored?.activeId)
      ? stored.activeId
      : sessions[0].id;
    const data = { version: REGISTRY_VERSION, activeId, sessions };
    if (!stored || JSON.stringify(stored) !== JSON.stringify(data)) {
      writeJsonAtomic(this.file, data);
    }
    return data;
  }

  save() {
    writeJsonAtomic(this.file, this.data);
  }

  list() {
    return this.data.sessions.map((entry) => ({ ...entry }));
  }

  get(id) {
    const entry = this.data.sessions.find((item) => item.id === id);
    return entry ? { ...entry } : null;
  }

  activeId() {
    return this.data.activeId;
  }

  setActive(id) {
    if (!this.get(id)) {
      throw new Error(`unknown session: ${id}`);
    }
    this.data.activeId = id;
    this.save();
  }

  create(name) {
    const createdAt = this.now();
    const id = `s-${createdAt.getTime().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    const label =
      typeof name === 'string' && name.trim()
        ? name.trim()
        : `会话 ${this.data.sessions.length + 1}`;
    const entry = {
      id,
      name: label,
      taskdir: path.join(this.sessionsRoot, id, 'task'),
      createdAt: createdAt.toISOString(),
      ...(this.defaultModelSnapshot ? { modelSnapshot: { ...this.defaultModelSnapshot } } : {}),
    };
    this.data.sessions.push(entry);
    this.save();
    return { ...entry };
  }

  setDefaultModelSnapshot(snapshot) {
    this.defaultModelSnapshot = normalizeModelSnapshot(snapshot);
  }

  setApprovalMode(id, mode) {
    if (!isApprovalMode(mode)) {
      throw new Error(`invalid approval mode: ${mode}`);
    }
    const entry = this.data.sessions.find((item) => item.id === id);
    if (!entry) {
      throw new Error(`unknown session: ${id}`);
    }
    entry.approvalMode = mode;
    this.save();
    return { ...entry };
  }

  setModelSnapshot(id, snapshot) {
    const entry = this.data.sessions.find((item) => item.id === id);
    if (!entry) throw new Error(`unknown session: ${id}`);
    const normalized = normalizeModelSnapshot(snapshot);
    if (!normalized) throw new Error('invalid model snapshot');
    entry.modelSnapshot = normalized;
    delete entry.pendingModelSettings;
    this.save();
    return { ...entry, modelSnapshot: { ...normalized } };
  }

  setPendingModelSettings(id, settings) {
    const entry = this.data.sessions.find((item) => item.id === id);
    if (!entry) throw new Error(`unknown session: ${id}`);
    entry.pendingModelSettings = { ...settings };
    this.save();
    return { ...entry };
  }

  connectionUsage(connectionId) {
    return this.data.sessions.filter(
      (entry) => entry.modelSnapshot?.connectionId === connectionId,
    ).length;
  }
}

module.exports = {
  DEFAULT_SESSION_ID,
  SessionRegistry,
  isApprovalMode,
  normalizeModelSnapshot,
};
