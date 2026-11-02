export const loadingLabels = Object.freeze({
  running: '思考中…',
  cancelling: '取消中…',
  recovering: '恢复中…',
});

const HIDDEN_LOADING = Object.freeze({ visible: false, label: '' });
const EMPTY_STREAMING = Object.freeze({ runId: null, text: '' });

export const initialConversationState = {
  phase: 'starting',
  items: [],
  nextId: 1,
  lastAssistantText: '',
  streaming: EMPTY_STREAMING,
  loading: HIDDEN_LOADING,
  fatalMessage: '',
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

function clearStreaming(state) {
  if (state.streaming.runId === null && state.streaming.text === '') {
    return state;
  }
  return { ...state, streaming: EMPTY_STREAMING };
}

function handleEvent(state, envelope) {
  const event = envelope && envelope.event;
  if (!event || !event.type) {
    return appendItem(state, { kind: 'notice', message: '收到无法识别的事件' });
  }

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
    const index = state.items.findIndex(
      (item) =>
        item.callId === event.call_id && (item.kind === 'action' || item.kind === 'confirm'),
    );
    if (index >= 0) {
      const existing = state.items[index];
      return {
        ...state,
        items: replaceItem(state.items, index, {
          ...existing,
          tool: text(event.tool),
          args: event.args,
        }),
        loading: existing.kind === 'confirm' ? HIDDEN_LOADING : thinkingLoading(state),
        emptyStateDismissed: true,
      };
    }
    return {
      ...appendItem(state, {
        kind: 'action',
        callId: event.call_id,
        tool: text(event.tool),
        args: event.args,
      }),
      loading: thinkingLoading(state),
    };
  }

  if (event.type === 'need_confirm') {
    const index = state.items.findIndex(
      (item) =>
        item.callId === event.call_id && (item.kind === 'action' || item.kind === 'confirm'),
    );
    if (index >= 0) {
      const existing = state.items[index];
      return {
        ...state,
        items: replaceItem(state.items, index, {
          ...existing,
          kind: 'confirm',
          tool: text(event.tool),
          args: event.args,
          disabled: existing.disabled === true || state.phase !== 'running',
        }),
        loading: HIDDEN_LOADING,
        emptyStateDismissed: true,
      };
    }
    return {
      ...appendItem(state, {
        kind: 'confirm',
        callId: event.call_id,
        tool: text(event.tool),
        args: event.args,
        disabled: state.phase !== 'running',
      }),
      loading: HIDDEN_LOADING,
    };
  }

  if (event.type === 'action_result') {
    const source = state.items.find(
      (item) => item.callId === event.call_id && (item.kind === 'action' || item.kind === 'confirm'),
    );
    return {
      ...appendItem(state, {
        kind: 'result',
        callId: event.call_id,
        tool: source ? source.tool : '',
        isError: Boolean(event.is_error),
        summary: text(event.summary),
      }),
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
    return {
      ...clearStreaming(appendItem(state, { kind: 'error', message: text(event.message) })),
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
      return {
        ...state,
        phase,
        items: phase === 'running' ? state.items : lockConfirmItems(state.items),
        loading,
        emptyStateDismissed: state.emptyStateDismissed || loading.visible,
      };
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
    case 'notice': {
      const message = text(action.message);
      const next = appendItem(state, { kind: 'notice', message });
      return state.phase === 'fatal' ? { ...next, fatalMessage: message } : next;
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
          item.kind === 'confirm' && item.callId === action.callId
            ? { ...item, disabled: true, ...(action.decision ? { decision: action.decision } : {}) }
            : item,
        ),
      };
    default:
      return state;
  }
}
