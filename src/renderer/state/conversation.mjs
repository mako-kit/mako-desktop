import { presentTool } from '../lib/tool-presentation.mjs';

export const loadingLabels = Object.freeze({
  running: '思考中…',
  cancelling: '取消中…',
  recovering: '恢复中…',
});

const HIDDEN_LOADING = Object.freeze({ visible: false, label: '' });
const EMPTY_STREAMING = Object.freeze({ runId: null, text: '' });

export const initialConversationState = {
  phase: 'starting',
  runtimeState: null,
  runtimeStale: false,
  startupIssue: null,
  items: [],
  nextId: 1,
  lastAssistantText: '',
  streaming: EMPTY_STREAMING,
  loading: HIDDEN_LOADING,
  emptyStateDismissed: false,
};

function loadingFor(phase) {
  const label = loadingLabels[phase];
  return label ? { visible: true, label } : HIDDEN_LOADING;
}

function appendItem(state, item) {
  const id = state.nextId;
  return {
    ...state,
    items: [...state.items, { ...item, id }],
    nextId: id + 1,
    emptyStateDismissed: true,
  };
}

function appendAssistant(state, text) {
  return {
    ...appendItem(state, { kind: 'assistant', text }),
    lastAssistantText: text,
    loading: HIDDEN_LOADING,
  };
}

function thinkingLoading(state) {
  return state.loading.visible ? state.loading : loadingFor(state.phase);
}

function lockConfirmItems(items) {
  return items.map((item) =>
    item.kind === 'confirm' && !item.disabled ? { ...item, disabled: true } : item,
  );
}

function replaceItem(items, index, item) {
  const next = items.slice();
  next[index] = item;
  return next;
}

function text(value) {
  return value === undefined || value === null ? '' : String(value);
}

function hasOwn(object, key) {
  return Boolean(object) && Object.prototype.hasOwnProperty.call(object, key);
}

function clearStreaming(state) {
  if (state.streaming.runId === null && state.streaming.text === '') {
    return state;
  }
  return { ...state, streaming: EMPTY_STREAMING };
}

function findCall(items, callId, runId) {
  return items.findLastIndex((item) =>
    (item.kind === 'action' || item.kind === 'confirm') &&
    item.callId === callId && (item.runId == null || runId == null || item.runId === runId),
  );
}

export function conversationRows(items, active) {
  const rows = [];
  const calls = new Map();
  let group;
  for (const item of items) {
    if (item.kind === 'action' || item.kind === 'confirm' || item.kind === 'result') {
      const call = item.kind === 'result' ? calls.get(item.sourceId) : null;
      if (call) {
        call.result = item;
        continue;
      }
      if (!group) {
        group = { id: item.id, kind: 'process', closed: false, calls: [] };
        rows.push(group);
      }
      const row = { item };
      group.calls.push(row);
      if (item.kind !== 'result') calls.set(item.id, row);
      continue;
    }
    if (group && (item.kind === 'done' || item.kind === 'error' ||
      (item.kind === 'user' && item.steer !== 'injected'))) {
      group.closed = true;
      group = undefined;
    }
    rows.push(item);
  }
  if (group && !active) group.closed = true;
  return rows;
}

function handleEvent(state, envelope) {
  const event = envelope && envelope.event;
  if (!event || !event.type) {
    return appendItem(state, { kind: 'notice', message: '收到无法识别的事件' });
  }

  if (event.type === 'model_route' || event.type === 'model_usage') return state;

  if (event.type === 'text_delta') {
    const runId = envelope.run_id ?? state.streaming.runId;
    const previous = runId === state.streaming.runId ? state.streaming.text : '';
    return {
      ...state,
      streaming: { runId, text: previous + text(event.text) },
      loading: HIDDEN_LOADING,
      emptyStateDismissed: true,
    };
  }

  if (event.type === 'stream_reset') {
    return {
      ...state,
      streaming: { runId: envelope.run_id ?? state.streaming.runId, text: '' },
      loading: thinkingLoading(state),
    };
  }

  if (event.type === 'text') {
    const text = event.text === undefined || event.text === null ? '' : String(event.text);
    return clearStreaming(appendAssistant(state, text));
  }

  if (event.type === 'action_request') {
    const presentation = presentTool(text(event.tool), event.args);
    const runId = envelope.run_id;
    const index = findCall(state.items, event.call_id, runId);
    if (index >= 0) {
      const existing = state.items[index];
      return {
        ...state,
        items: replaceItem(state.items, index, {
          ...existing,
          runId: runId ?? existing.runId,
          tool: text(event.tool),
          args: event.args,
          ...presentation,
          hostState: existing.hostState || 'requested',
        }),
        loading: existing.kind === 'confirm' ? HIDDEN_LOADING : thinkingLoading(state),
        emptyStateDismissed: true,
      };
    }
    return {
      ...appendItem(state, {
        kind: 'action',
        runId,
        callId: event.call_id,
        tool: text(event.tool),
        args: event.args,
        ...presentation,
        hostState: 'requested',
      }),
      loading: thinkingLoading(state),
    };
  }

  if (event.type === 'need_confirm') {
    const presentation = presentTool(text(event.tool), event.args);
    const runId = envelope.run_id;
    const index = findCall(state.items, event.call_id, runId);
    if (index >= 0) {
      const existing = state.items[index];
      return {
        ...state,
        items: replaceItem(state.items, index, {
          ...existing,
          kind: 'confirm',
          runId: runId ?? existing.runId,
          tool: text(event.tool),
          args: event.args,
          ...presentation,
          hostState: 'approval',
          disabled: existing.disabled === true || state.phase !== 'running',
        }),
        loading: HIDDEN_LOADING,
        emptyStateDismissed: true,
      };
    }
    return {
      ...appendItem(state, {
        kind: 'confirm',
        runId,
        callId: event.call_id,
        tool: text(event.tool),
        args: event.args,
        ...presentation,
        hostState: 'approval',
        disabled: state.phase !== 'running',
      }),
      loading: HIDDEN_LOADING,
    };
  }

  if (event.type === 'action_result') {
    const index = findCall(state.items, event.call_id, envelope.run_id);
    const source = state.items[index];
    const result = {
      kind: 'result',
      sourceId: source?.id,
      callId: event.call_id,
      tool: source ? source.tool : '',
      isError: Boolean(event.is_error),
      summary: text(event.summary),
      toolType: source?.toolType || 'tool',
      toolTypeLabel: source?.toolTypeLabel || '工具',
      target: source?.target || '',
      fullResult: source?.hostResult,
    };
    if (hasOwn(event, 'error_reason') && event.error_reason !== null) {
      result.errorReason = text(event.error_reason);
    }
    return {
      ...appendItem(state, result),
      loading: thinkingLoading(state),
    };
  }

  if (event.type === 'done') {
    const answer = typeof event.answer === 'string' ? event.answer : '';
    let next = state;
    if (answer && answer !== state.lastAssistantText) {
      next = appendAssistant(next, answer);
    }
    return {
      ...clearStreaming(appendItem(next, { kind: 'done', turns: text(event.turns) })),
      loading: HIDDEN_LOADING,
    };
  }

  if (event.type === 'error') {
    const error = { kind: 'error', message: text(event.message) };
    if (hasOwn(event, 'reason') && event.reason !== null) {
      error.reason = text(event.reason);
    }
    if (hasOwn(event, 'retryable')) {
      error.retryable = event.retryable !== false;
    }
    if (hasOwn(event, 'http_status')) {
      error.httpStatus = event.http_status;
    }
    return {
      ...clearStreaming(appendItem(state, error)),
      loading: HIDDEN_LOADING,
    };
  }

  return appendItem(state, { kind: 'notice', message: `未知事件类型: ${event.type}` });
}

export function conversationReducer(state, action) {
  switch (action.type) {
    case 'state': {
      const phase = (action.state && action.state.phase) || 'starting';
      const loading = loadingFor(phase);
      const next = {
        ...state,
        phase,
        items: phase === 'running' ? state.items : lockConfirmItems(state.items),
        loading,
        emptyStateDismissed: state.emptyStateDismissed || loading.visible,
      };
      if (hasOwn(action.state, 'runtimeState')) {
        next.runtimeState = action.state.runtimeState;
      }
      if (hasOwn(action.state, 'runtimeStale')) {
        next.runtimeStale = Boolean(action.state.runtimeStale);
      }
      if (hasOwn(action.state, 'startupIssue')) {
        next.startupIssue =
          action.state.startupIssue && typeof action.state.startupIssue === 'object'
            ? { ...action.state.startupIssue }
            : null;
      }
      return next;
    }
    case 'loading':
      return {
        ...state,
        loading: { visible: true, label: action.label },
        emptyStateDismissed: true,
      };
    case 'refresh-loading': {
      const loading = loadingFor(state.phase);
      return {
        ...state,
        loading,
        emptyStateDismissed: state.emptyStateDismissed || loading.visible,
      };
    }
    case 'hide-loading':
      return { ...state, loading: HIDDEN_LOADING };
    case 'user':
      return {
        ...appendItem(state, {
          kind: 'user',
          text: action.text,
          ...(Array.isArray(action.images) && action.images.length > 0
            ? { images: action.images.map(({ name, thumbnail }) => ({ name, thumbnail })) }
            : {}),
        }),
        lastAssistantText: '',
        streaming: EMPTY_STREAMING,
        loading: HIDDEN_LOADING,
      };
    case 'event':
      return handleEvent(state, action.envelope);
    case 'host-tool-state': {
      const update = action.state || {};
      const index = findCall(state.items, update.call_id, update.run_id);
      const presentation = presentTool(update.tool, update.arguments);
      if (index < 0) {
        return appendItem(state, {
          kind: 'action',
          runId: update.run_id,
          callId: update.call_id,
          tool: text(update.tool),
          args: update.arguments,
          ...presentation,
          hostState: update.state,
          ...(hasOwn(update, 'result') ? { hostResult: update.result } : {}),
        });
      }
      const existing = state.items[index];
      return {
        ...state,
        items: replaceItem(state.items, index, {
          ...existing,
          ...presentation,
          runId: update.run_id ?? existing.runId,
          hostState: update.state,
          requestId: update.request_id,
          ...(hasOwn(update, 'result') ? { hostResult: update.result } : {}),
        }),
      };
    }
    case 'notice': {
      const message = text(action.message);
      return appendItem(state, { kind: 'notice', message });
    }
    case 'run-started':
      // core 从输入队列排空出的后续 run：显示用户当时排队的文字。
      return {
        ...appendItem(state, {
          kind: 'user',
          text: text(action.goal) || '（排队的输入）',
          source: 'queue',
        }),
        lastAssistantText: '',
        streaming: EMPTY_STREAMING,
        loading: { visible: true, label: loadingLabels.running },
      };
    case 'steer':
      if (action.outcome === 'injected') {
        return appendItem(state, { kind: 'user', text: text(action.text), steer: 'injected' });
      }
      if (action.outcome === 'queued') {
        return appendItem(state, {
          kind: 'notice',
          message: `回合已结束，已转入队列 #${text(action.id)}`,
        });
      }
      return appendItem(state, { kind: 'notice', message: `未能插入：${text(action.message)}` });
    case 'session-switched':
      // 切换会话 = 新 engine；旧对话不显示（core 不重放历史，壳不自存副本）。
      return {
        ...initialConversationState,
        phase: state.phase,
        items: [
          {
            kind: 'notice',
            id: 1,
            message: '已切换会话。该会话的历史暂不可显示（core 尚未提供回放），可直接继续对话。',
          },
        ],
        nextId: 2,
        emptyStateDismissed: true,
      };
    case 'decide':
      return {
        ...state,
        items: state.items.map((item) =>
          item.kind === 'confirm' && item.callId === action.callId &&
            (action.runId === undefined ? !item.disabled : item.runId === action.runId)
            ? { ...item, disabled: true, ...(action.decision ? { decision: action.decision } : {}) }
            : item,
        ),
      };
    default:
      return state;
  }
}
