import { useEffect, useMemo, useRef, useState } from 'react';
import { chatCompletionsUrl, modelsUrl } from '../../provider-endpoints.mjs';
import DestructiveConfirmDialog from './DestructiveConfirmDialog.jsx';

const EMPTY_FORM = {
  id: '',
  name: '',
  baseUrl: 'https://api.openai.com/v1',
  model: '',
  reasoningEffortSupport: 'unknown',
  apiKey: '',
};

function formFor(connection, apiKey = '') {
  return connection
    ? {
        id: connection.id,
        name: connection.name,
        baseUrl: connection.baseUrl,
        model: connection.model,
        reasoningEffortSupport: connection.reasoningEffortSupport || 'unknown',
        apiKey,
      }
    : { ...EMPTY_FORM };
}

function EyeIcon({ visible }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z" />
      <circle cx="12" cy="12" r="2.5" />
      {visible ? <path d="m4 4 16 16" /> : null}
    </svg>
  );
}

function endpointHost(baseUrl) {
  try {
    return new URL(baseUrl).host;
  } catch (_error) {
    return baseUrl;
  }
}

export default function ModelAccessPanel({ open, onClose, view, actions }) {
  const [form, setForm] = useState(EMPTY_FORM);
  const [pending, setPending] = useState('');
  const [message, setMessage] = useState('');
  const [catalog, setCatalog] = useState([]);
  const [catalogWarnings, setCatalogWarnings] = useState([]);
  const [catalogFetchedAt, setCatalogFetchedAt] = useState('');
  const [confirmation, setConfirmation] = useState(null);
  const [showKey, setShowKey] = useState(false);
  const [credentialLoading, setCredentialLoading] = useState(false);
  const credentialRequestRef = useRef(0);
  const initializedRef = useRef(false);

  const selected = useMemo(
    () => view.connections.find((connection) => connection.id === form.id) || null,
    [form.id, view.connections],
  );
  const endpointPreview = useMemo(() => {
    try {
      return {
        chat: chatCompletionsUrl(form.baseUrl),
        models: modelsUrl(form.baseUrl),
      };
    } catch (_error) {
      return null;
    }
  }, [form.baseUrl]);

  useEffect(() => {
    if (!open) {
      initializedRef.current = false;
      credentialRequestRef.current += 1;
      setForm(EMPTY_FORM);
      setShowKey(false);
      setCredentialLoading(false);
      return;
    }
    if (initializedRef.current || view.connections.length === 0) return;
    initializedRef.current = true;
    const connection =
      view.connections.find((item) => item.id === view.currentId) || view.connections[0] || null;
    selectConnection(connection);
  }, [open, view.currentId, view.connections]);

  function clearFeedback() {
    setMessage('');
    setCatalog([]);
    setCatalogWarnings([]);
    setCatalogFetchedAt('');
    setConfirmation(null);
  }

  async function selectConnection(connection) {
    const requestId = credentialRequestRef.current + 1;
    credentialRequestRef.current = requestId;
    setForm(formFor(connection));
    setShowKey(false);
    clearFeedback();
    if (!connection) {
      setCredentialLoading(false);
      return;
    }
    setCredentialLoading(true);
    try {
      const result = await actions.readCredential(connection.id);
      if (credentialRequestRef.current !== requestId) return;
      if (!result || result.ok === false) {
        setMessage(result?.message || '无法读取已保存密钥');
        return;
      }
      setForm((current) =>
        current.id === connection.id
          ? { ...current, apiKey: typeof result.key === 'string' ? result.key : '' }
          : current,
      );
    } catch (error) {
      if (credentialRequestRef.current === requestId) {
        setMessage(error?.message || String(error));
      }
    } finally {
      if (credentialRequestRef.current === requestId) setCredentialLoading(false);
    }
  }

  function closePanel() {
    credentialRequestRef.current += 1;
    setForm(EMPTY_FORM);
    setShowKey(false);
    setCredentialLoading(false);
    onClose();
  }

  if (!open) return null;

  const fallbackStatus = view.connections[0]?.credentialStatus;
  const source = selected?.credentialStatus?.source || fallbackStatus?.source || 'missing';
  const secureAvailable =
    (selected?.credentialStatus?.backend || fallbackStatus?.backend)?.available !== false;
  const keyDisabled = pending !== '' || credentialLoading || !secureAvailable;
  const canFetch = source === 'env' || Boolean(form.apiKey.trim());
  const keyHint = source === 'env'
    ? form.apiKey
      ? '密钥已安全保存；当前实际使用环境变量 MAKO_API_KEY'
      : '当前实际使用环境变量 MAKO_API_KEY；此连接尚未保存独立密钥'
    : selected?.credentialStatus?.label || '新连接尚未保存凭证';

  function update(field, value) {
    setForm((current) => ({ ...current, [field]: value }));
    if (field === 'baseUrl' || field === 'apiKey') {
      setCatalog([]);
      setCatalogWarnings([]);
      setCatalogFetchedAt('');
    }
  }

  async function run(name, action) {
    if (pending) return null;
    setPending(name);
    setMessage('');
    try {
      return await action();
    } catch (error) {
      setMessage(error?.message || String(error));
      return { ok: false };
    } finally {
      setPending('');
    }
  }

  async function save() {
    const wasNew = !form.id;
    const apiKey = form.apiKey.trim();
    const result = await run('save', () => actions.save(form));
    if (!result) return;
    if (result.connection) setForm(formFor(result.connection, apiKey));
    if (!result.ok) {
      setMessage(result.message || '连接或 API Key 保存失败');
      return;
    }
    setMessage(
      result.warning || (result.applied
        ? '连接和 API Key 已保存，模型运行时已就绪'
        : wasNew && result.becameCurrent
          ? '连接已保存，并设为新会话默认'
          : '连接已保存'),
    );
    setShowKey(false);
  }

  async function refreshModels() {
    const result = await run('models', () =>
      actions.fetchModels({
        ...(form.id ? { id: form.id } : {}),
        baseUrl: form.baseUrl,
        ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
      }),
    );
    if (!result) return;
    if (result.ok) {
      setCatalog(result.models || []);
      setCatalogWarnings(result.warnings || []);
      setCatalogFetchedAt(result.fetchedAt || '');
      setMessage(result.message || '模型列表已更新');
    } else {
      setMessage(result.message || '无法获取模型列表，请手动输入');
    }
  }

  function requestCredentialDeletion() {
    if (!selected) return;
    setConfirmation({
      kind: 'credential',
      title: `删除“${selected.name}”的已保存凭证？`,
      description: '连接配置会保留，但之后启动或重建模型运行时需要环境变量凭证，或重新保存 API 密钥。',
      confirmLabel: '删除凭证',
    });
  }

  function requestConnectionDeletion() {
    if (!selected) return;
    setConfirmation({
      kind: 'connection',
      title: `删除模型连接“${selected.name}”？`,
      description: `将删除 ${endpointHost(selected.baseUrl)} 的连接配置及其已保存凭证。正在使用或作为新会话默认的连接不会被删除。`,
      confirmLabel: '删除连接',
    });
  }

  async function confirmDeletion() {
    const requested = confirmation;
    setConfirmation(null);
    if (!requested || !selected) return;
    if (requested.kind === 'credential') {
      const result = await run('credential', () => actions.deleteCredential(selected.id));
      if (result?.ok) {
        setForm((current) => ({ ...current, apiKey: '' }));
        setShowKey(false);
      }
    } else if (requested.kind === 'connection') {
      const result = await run('delete', () => actions.remove(selected.id));
      if (result?.ok) await selectConnection(null);
    }
  }

  return (
    <div className="model-access-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) closePanel();
    }}>
      <section className="model-access-panel connection-panel" role="dialog" aria-modal="true" aria-labelledby="model-access-title" aria-hidden={Boolean(confirmation)} inert={confirmation ? true : undefined}>
        <header className="model-access-header">
          <div>
            <h2 id="model-access-title">模型连接</h2>
            <p className="model-access-subtitle">管理 OpenAI 兼容的 Chat Completions 连接；密钥由系统安全存储保护。</p>
          </div>
          <button className="icon-button model-access-close" type="button" aria-label="关闭" onClick={closePanel}>×</button>
        </header>

        <div className="connection-layout">
          <aside className="connection-list" aria-label="模型连接列表">
            {view.connections.map((connection) => (
              <button
                className={connection.id === form.id ? 'connection-row active' : 'connection-row'}
                type="button"
                key={connection.id}
                onClick={() => selectConnection(connection)}
              >
                <strong>{connection.name}</strong>
                <span>{endpointHost(connection.baseUrl)} · {connection.model}</span>
                <small>
                  {connection.id === view.currentId ? '新会话默认 · ' : ''}
                  {connection.credentialStatus?.label || '凭证状态未知'}
                </small>
              </button>
            ))}
            <button className="button connection-create" type="button" onClick={() => selectConnection(null)}>新建连接</button>
          </aside>

          <div className="connection-form">
            <label className="model-field">
              <span>名称</span>
              <input value={form.name} disabled={Boolean(pending)} onChange={(event) => update('name', event.target.value)} />
            </label>
            <label className="model-field">
              <span>API 基础地址（Base URL）</span>
              <input
                value={form.baseUrl}
                disabled={Boolean(pending)}
                spellCheck={false}
                placeholder="https://api.example.com/v1"
                onChange={(event) => update('baseUrl', event.target.value)}
              />
            </label>
            <p className="model-base-url-hint">
              填写服务提供的 API 基础地址，例如 https://api.example.com/v1；下方显示实际请求地址。不会自动补 /v1。
            </p>
            {endpointPreview ? (
              <div className="model-endpoint-preview" aria-label="实际请求地址">
                <div><span>聊天请求</span><code>{endpointPreview.chat}</code></div>
                <div><span>模型列表</span><code>{endpointPreview.models}</code></div>
              </div>
            ) : form.baseUrl.trim() ? (
              <p className="model-endpoint-invalid">请输入不含凭证、查询参数或片段的 http(s) 地址。</p>
            ) : null}
            <label className="model-field">
              <span>模型</span>
              <input list="connection-model-options" value={form.model} disabled={Boolean(pending)} spellCheck={false} onChange={(event) => update('model', event.target.value)} />
              <datalist id="connection-model-options">
                {catalog.map((model) => <option value={model} key={model} />)}
              </datalist>
            </label>
            <div className="model-catalog-row">
              <button className="button" type="button" disabled={Boolean(pending) || !canFetch} onClick={refreshModels}>
                {pending === 'models' ? '刷新中…' : '刷新模型列表'}
              </button>
              <span>
                {catalogWarnings.join('；')}
                {catalogFetchedAt ? `${catalogWarnings.length ? '；' : ''}${new Date(catalogFetchedAt).toLocaleString()}` : ''}
              </span>
            </div>
            <label className="model-field">
              <span>推理强度支持</span>
              <select value={form.reasoningEffortSupport} disabled={Boolean(pending)} onChange={(event) => update('reasoningEffortSupport', event.target.value)}>
                <option value="unknown">未知（仅自动）</option>
                <option value="supported">支持低/中/高</option>
                <option value="unsupported">不支持（仅自动）</option>
              </select>
            </label>
            <div className="model-field">
              <label htmlFor="model-api-key">API Key</label>
              <div className="model-key-row">
                <input
                  id="model-api-key"
                  type={showKey ? 'text' : 'password'}
                  autoComplete="off"
                  value={form.apiKey}
                  disabled={keyDisabled}
                  placeholder={credentialLoading ? '读取中…' : secureAvailable ? '输入 API Key' : '系统安全存储不可用'}
                  onChange={(event) => update('apiKey', event.target.value)}
                />
                <button
                  className="model-key-toggle"
                  type="button"
                  aria-label={showKey ? '隐藏 API Key' : '显示 API Key'}
                  aria-pressed={showKey}
                  title={showKey ? '隐藏 API Key' : '显示 API Key'}
                  disabled={keyDisabled || !form.apiKey}
                  onClick={() => setShowKey((visible) => !visible)}
                >
                  <EyeIcon visible={showKey} />
                </button>
              </div>
            </div>
            <p className="model-key-hint">{keyHint}</p>
            {message ? <div className="model-feedback" role="status">{message}</div> : null}

            <footer className="connection-actions">
              {selected && selected.id !== view.currentId ? (
                <button className="button" type="button" disabled={Boolean(pending)} onClick={() => run('current', () => actions.setCurrent(selected.id))}>设为新会话默认</button>
              ) : null}
              {selected ? (
                <button className="button" type="button" disabled={Boolean(pending)} onClick={requestCredentialDeletion}>删除已保存凭证</button>
              ) : null}
              {selected ? (
                <button className="button danger-button" type="button" disabled={Boolean(pending)} onClick={requestConnectionDeletion}>删除连接</button>
              ) : null}
              <button className="button primary" type="button" disabled={Boolean(pending)} onClick={save}>{pending === 'save' ? '保存中…' : '保存'}</button>
            </footer>
          </div>
        </div>
      </section>
      <DestructiveConfirmDialog
        confirmation={confirmation}
        onCancel={() => setConfirmation(null)}
        onConfirm={confirmDeletion}
      />
    </div>
  );
}
