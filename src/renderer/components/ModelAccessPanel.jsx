import { useEffect, useMemo, useRef, useState } from 'react';
import { chatCompletionsUrl, modelsUrl } from '../../provider-endpoints.mjs';
import DestructiveConfirmDialog from './DestructiveConfirmDialog.jsx';

const EMPTY_FORM = {
  id: '',
  name: '',
  baseUrl: 'https://api.openai.com/v1',
  model: '',
  credentialRef: '',
  kind: 'chat',
  imageInput: false,
  toolSupport: false,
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
        credentialRef: connection.credentialRef,
        kind: connection.kind || 'chat',
        imageInput: connection.imageInput === true,
        toolSupport: connection.toolSupport === true,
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
  const credentialOwner = useMemo(
    () => view.connections.find(
      (connection) => connection.id === form.credentialRef.replace(/^connection:/, ''),
    ) || null,
    [form.credentialRef, view.connections],
  );
  const credentialOwners = useMemo(
    () => view.connections.filter(
      (connection) => connection.credentialRef === `connection:${connection.id}`,
    ),
    [view.connections],
  );
  const persistedSharedProfileCount = view.connections.filter(
    (connection) => connection.credentialRef === form.credentialRef,
  ).length;
  const sharedProfileCount = persistedSharedProfileCount + (
    form.credentialRef && selected?.credentialRef !== form.credentialRef ? 1 : 0
  );
  const credentialRefChanged = Boolean(
    selected && selected.credentialRef !== form.credentialRef,
  );
  const credentialStatus = credentialRefChanged &&
    credentialOwner?.credentialRef !== form.credentialRef
    ? null
    : credentialOwner?.credentialStatus || null;
  const credentialEndpointMatches = Boolean(
    credentialOwner && endpointPreview &&
      chatCompletionsUrl(credentialOwner.baseUrl) === endpointPreview.chat,
  );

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

  function createProfile() {
    const source = selected ||
      view.connections.find((connection) => connection.id === view.currentId) ||
      view.connections[0] || null;
    credentialRequestRef.current += 1;
    setForm({
      ...EMPTY_FORM,
      baseUrl: source?.baseUrl || EMPTY_FORM.baseUrl,
      credentialRef: source?.credentialRef || '',
    });
    setShowKey(false);
    setCredentialLoading(false);
    clearFeedback();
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
  const source = credentialStatus?.source || 'missing';
  const secureAvailable =
    (credentialStatus?.backend || fallbackStatus?.backend)?.available !== false;
  const keyDisabled = pending !== '' || credentialLoading || !secureAvailable;
  const canFetch = Boolean(form.apiKey.trim()) || (
    credentialEndpointMatches && (source === 'env' || source === 'secure-store')
  );
  const keyHint = credentialOwner && !credentialEndpointMatches
    ? form.apiKey
      ? 'Base URL 尚未保存；刷新模型列表只使用当前表单中的 API Key'
      : 'Base URL 尚未保存；请输入 API Key 后刷新，避免把已保存凭据发送到新地址'
    : source === 'env'
      ? form.apiKey
        ? '密钥已安全保存；当前实际使用环境变量 MAKO_API_KEY'
        : '当前实际使用环境变量 MAKO_API_KEY；此连接尚未保存独立密钥'
      : credentialStatus?.label || (credentialOwner && !credentialRefChanged
        ? `复用“${credentialOwner.name}”的${credentialOwner.credentialStatus?.label || '网关凭据'}`
        : '此凭据来源尚未保存 API Key');

  function update(field, value) {
    setForm((current) => field === 'kind' && value !== 'chat'
      ? {
          ...current,
          kind: value,
          imageInput: false,
          toolSupport: false,
          reasoningEffortSupport: 'unsupported',
        }
      : { ...current, [field]: value });
    if (field === 'baseUrl' || field === 'apiKey') {
      setCatalog([]);
      setCatalogWarnings([]);
      setCatalogFetchedAt('');
    }
  }

  function selectCredentialRef(credentialRef) {
    const owner = view.connections.find(
      (connection) => connection.id === credentialRef.replace(/^connection:/, ''),
    );
    setForm((current) => ({
      ...current,
      credentialRef,
      apiKey: '',
      ...(owner && owner.id !== current.id ? { baseUrl: owner.baseUrl } : {}),
    }));
    setShowKey(false);
    clearFeedback();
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
        ...(form.credentialRef ? { credentialRef: form.credentialRef } : {}),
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
    const affected = view.connections.filter(
      (connection) => connection.credentialRef === selected.credentialRef,
    );
    const affectedNames = affected.map((connection) => `“${connection.name}”`).join('、');
    setConfirmation({
      kind: 'credential',
      title: `删除 ${affected.length} 个 profile 共用的已保存凭证？`,
      description: `将影响 ${affectedNames}。profile 配置会保留，但之后启动或重建模型运行时需要环境变量凭证，或重新保存 API Key。`,
      confirmLabel: '删除凭证',
    });
  }

  function requestConnectionDeletion() {
    if (!selected) return;
    const shared = view.connections.filter(
      (connection) => connection.credentialRef === selected.credentialRef,
    );
    const ownsCredential = selected.credentialRef === `connection:${selected.id}`;
    const description = ownsCredential && shared.length > 1
      ? `此 profile 是 ${shared.length} 个 profile 的共享凭据来源；请先为其它 profile 更换凭据来源。`
      : ownsCredential
        ? `将删除 ${endpointHost(selected.baseUrl)} 的 profile 配置及其已保存凭证。正在使用或作为新会话默认的 profile 不会被删除。`
        : `将删除 ${endpointHost(selected.baseUrl)} 的 profile 配置；共享的网关凭据会保留。正在使用的 profile 不会被删除。`;
    setConfirmation({
      kind: 'connection',
      title: `删除模型 profile“${selected.name}”？`,
      description,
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
            <button className="button connection-create" type="button" onClick={createProfile}>新建模型 profile</button>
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
                disabled={Boolean(pending) || Boolean(credentialOwner && credentialOwner.id !== form.id)}
                spellCheck={false}
                placeholder="https://api.example.com/v1"
                onChange={(event) => update('baseUrl', event.target.value)}
              />
            </label>
            <p className="model-base-url-hint">
              填写网关地址或 API 基础地址；未包含版本路径时自动补 /v1。下方显示实际请求地址。
            </p>
            {endpointPreview ? (
              <div className="model-endpoint-preview" aria-label="实际请求地址">
                <div><span>聊天请求</span><code>{endpointPreview.chat}</code></div>
                <div><span>模型列表</span><code>{endpointPreview.models}</code></div>
              </div>
            ) : form.baseUrl.trim() ? (
              <p className="model-endpoint-invalid">请输入不含凭证、查询参数或片段的 http(s) 地址。</p>
            ) : null}
            {credentialOwner && credentialOwner.id !== form.id ? (
              <p className="model-base-url-hint">
                此 profile 与“{credentialOwner.name}”共享网关地址和安全凭据。
              </p>
            ) : null}
            {credentialOwner?.id === form.id && sharedProfileCount > 1 ? (
              <p className="model-base-url-hint">
                修改此网关地址会同步影响 {sharedProfileCount} 个共享 profile。
              </p>
            ) : null}
            <label className="model-field">
              <span>网关凭据</span>
              <select
                value={form.credentialRef}
                disabled={Boolean(pending)}
                onChange={(event) => selectCredentialRef(event.target.value)}
              >
                <option value={form.id ? `connection:${form.id}` : ''}>此 profile 的独立凭据</option>
                {credentialOwners
                  .filter((owner) => owner.id !== form.id)
                  .map((owner) => (
                    <option value={owner.credentialRef} key={owner.id}>
                      复用“{owner.name}”的网关凭据
                    </option>
                  ))}
              </select>
            </label>
            <label className="model-field">
              <span>模型</span>
              <input list="connection-model-options" value={form.model} disabled={Boolean(pending)} spellCheck={false} onChange={(event) => update('model', event.target.value)} />
              <datalist id="connection-model-options">
                {catalog.map((model) => <option value={model} key={model} />)}
              </datalist>
            </label>
            <label className="model-field">
              <span>用途</span>
              <select value={form.kind} disabled={Boolean(pending)} onChange={(event) => update('kind', event.target.value)}>
                <option value="chat">对话</option>
                <option value="image">图像生成（待接入产物链）</option>
                <option value="3d">3D 生成（待接入产物链）</option>
              </select>
            </label>
            {form.kind === 'chat' ? (
              <div className="model-capability-row">
                <label>
                  <input type="checkbox" checked={form.imageInput} disabled={Boolean(pending)} onChange={(event) => update('imageInput', event.target.checked)} />
                  支持图片输入
                </label>
                <label>
                  <input type="checkbox" checked={form.toolSupport} disabled={Boolean(pending)} onChange={(event) => update('toolSupport', event.target.checked)} />
                  支持工具调用
                </label>
              </div>
            ) : null}
            <div className="model-catalog-row">
              <button className="button" type="button" disabled={Boolean(pending) || !canFetch} onClick={refreshModels}>
                {pending === 'models' ? '刷新中…' : '刷新模型列表'}
              </button>
              <span>
                {catalogWarnings.join('；')}
                {catalogFetchedAt ? `${catalogWarnings.length ? '；' : ''}${new Date(catalogFetchedAt).toLocaleString()}` : ''}
              </span>
            </div>
            {form.kind === 'chat' ? (
              <label className="model-field">
                <span>推理强度支持</span>
                <select value={form.reasoningEffortSupport} disabled={Boolean(pending)} onChange={(event) => update('reasoningEffortSupport', event.target.value)}>
                  <option value="unknown">未声明（不发送）</option>
                  <option value="supported">明确支持低/中/高</option>
                  <option value="unsupported">不支持（不发送）</option>
                </select>
              </label>
            ) : null}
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
            {sharedProfileCount > 1 ? (
              <p className="model-key-hint">更新或删除此 Key 会影响 {sharedProfileCount} 个共享 profile。</p>
            ) : null}
            {message ? <div className="model-feedback" role="status">{message}</div> : null}

            <footer className="connection-actions">
              {selected && selected.kind === 'chat' && selected.id !== view.currentId ? (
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
