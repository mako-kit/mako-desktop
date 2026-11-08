import { useEffect, useMemo, useState } from 'react';

const EMPTY_FORM = {
  id: '',
  name: '',
  baseUrl: 'https://api.openai.com/v1',
  model: '',
  reasoningEffortSupport: 'unknown',
  replacementKey: '',
};

function formFor(connection) {
  return connection
    ? {
        id: connection.id,
        name: connection.name,
        baseUrl: connection.baseUrl,
        model: connection.model,
        reasoningEffortSupport: connection.reasoningEffortSupport || 'unknown',
        replacementKey: '',
      }
    : { ...EMPTY_FORM };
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

  const selected = useMemo(
    () => view.connections.find((connection) => connection.id === form.id) || null,
    [form.id, view.connections],
  );

  useEffect(() => {
    if (!open) return;
    const connection =
      view.connections.find((item) => item.id === view.currentId) || view.connections[0] || null;
    setForm(formFor(connection));
    setMessage('');
    setCatalog([]);
    setCatalogWarnings([]);
    setCatalogFetchedAt('');
  }, [open, view.currentId, view.connections]);

  if (!open) return null;

  const source = selected?.credentialStatus?.source || 'missing';
  const secureAvailable = selected?.credentialStatus?.backend?.available !== false;
  const keyDisabled = pending !== '' || source === 'env' || !secureAvailable;
  const canFetch = source === 'env' || source === 'secure-store' || Boolean(form.replacementKey.trim());

  function update(field, value) {
    setForm((current) => ({ ...current, [field]: value }));
    if (field === 'baseUrl' || field === 'replacementKey') {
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
    const result = await run('save', () => actions.save(form));
    if (result?.ok) {
      setMessage(result.warning || '连接已保存');
      if (result.connection) setForm(formFor(result.connection));
    }
  }

  async function refreshModels() {
    const result = await run('models', () =>
      actions.fetchModels({
        ...(form.id ? { id: form.id } : {}),
        baseUrl: form.baseUrl,
        ...(form.replacementKey.trim() ? { replacementKey: form.replacementKey.trim() } : {}),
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

  return (
    <div className="model-access-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className="model-access-panel connection-panel" role="dialog" aria-modal="true" aria-labelledby="model-access-title">
        <header className="model-access-header">
          <div>
            <h2 id="model-access-title">模型连接</h2>
            <p className="model-access-subtitle">管理 OpenAI-compatible 端点；密钥由系统安全存储保护。</p>
          </div>
          <button className="icon-button model-access-close" type="button" aria-label="关闭" onClick={onClose}>×</button>
        </header>

        <div className="connection-layout">
          <aside className="connection-list" aria-label="模型连接列表">
            {view.connections.map((connection) => (
              <button
                className={connection.id === form.id ? 'connection-row active' : 'connection-row'}
                type="button"
                key={connection.id}
                onClick={() => {
                  setForm(formFor(connection));
                  setCatalog([]);
                  setCatalogWarnings([]);
                  setCatalogFetchedAt('');
                  setMessage('');
                }}
              >
                <strong>{connection.name}</strong>
                <span>{endpointHost(connection.baseUrl)} · {connection.model}</span>
                <small>
                  {connection.id === view.currentId ? '新会话默认 · ' : ''}
                  {connection.credentialStatus?.label || '凭证状态未知'}
                </small>
              </button>
            ))}
            <button className="button connection-create" type="button" onClick={() => setForm(formFor(null))}>新建连接</button>
          </aside>

          <div className="connection-form">
            <label className="model-field">
              <span>名称</span>
              <input value={form.name} disabled={Boolean(pending)} onChange={(event) => update('name', event.target.value)} />
            </label>
            <label className="model-field">
              <span>接口地址</span>
              <input value={form.baseUrl} disabled={Boolean(pending)} spellCheck={false} onChange={(event) => update('baseUrl', event.target.value)} />
            </label>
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
            <label className="model-field">
              <span>替换密钥</span>
              <input type="password" autoComplete="off" value={form.replacementKey} disabled={keyDisabled} placeholder={source === 'env' ? '环境变量凭证正在覆盖' : secureAvailable ? '留空则保持现有凭证' : '系统安全存储不可用'} onChange={(event) => update('replacementKey', event.target.value)} />
            </label>
            <p className="model-key-hint">{selected?.credentialStatus?.label || '新连接尚未保存凭证'}</p>
            {message ? <div className="model-feedback" role="status">{message}</div> : null}

            <footer className="connection-actions">
              {selected && selected.id !== view.currentId ? (
                <button className="button" type="button" disabled={Boolean(pending)} onClick={() => run('current', () => actions.setCurrent(selected.id))}>设为新会话默认</button>
              ) : null}
              {selected ? (
                <button className="button" type="button" disabled={Boolean(pending) || source === 'env'} onClick={() => run('credential', () => actions.deleteCredential(selected.id))}>删除已保存凭证</button>
              ) : null}
              {selected ? (
                <button className="button danger-button" type="button" disabled={Boolean(pending)} onClick={() => run('delete', () => actions.remove(selected.id))}>删除连接</button>
              ) : null}
              <button className="button primary" type="button" disabled={Boolean(pending)} onClick={save}>{pending === 'save' ? '保存中…' : '保存'}</button>
            </footer>
          </div>
        </div>
      </section>
    </div>
  );
}
