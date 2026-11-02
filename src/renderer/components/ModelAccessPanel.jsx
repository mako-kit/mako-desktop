import { useEffect, useState } from 'react';
import { connectionKindLabel } from '../lib/errors.mjs';

function errorMessage(err) {
  return err && err.message ? err.message : String(err);
}

function keyHint(view) {
  if (!view) {
    return '';
  }
  if (view.envPreferred) {
    return '当前使用外部环境变量密钥，保存不会覆盖它';
  }
  const status = view.keyStatus || {};
  const masked = status.masked ? ` · ${status.masked}` : '';
  return `密钥来源：${status.label || '未配置'}${masked}`;
}

function resultTone(result) {
  if (!result) {
    return '';
  }
  return result.ok ? ' success' : ' error';
}

function formatTestResult(result) {
  if (!result) {
    return '';
  }
  const status = result.status === null || result.status === undefined ? '无 HTTP 状态' : `HTTP ${result.status}`;
  const duration = Number.isFinite(result.durationMs) ? ` · ${result.durationMs}ms` : '';
  return `${connectionKindLabel(result.kind)} · ${status}${duration}${result.message ? ` · ${result.message}` : ''}`;
}

export default function ModelAccessPanel({ open, onClose, onSaved }) {
  const [view, setView] = useState(null);
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [key, setKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [fieldError, setFieldError] = useState('');
  const [testResult, setTestResult] = useState(null);
  const [saveResult, setSaveResult] = useState(null);
  const [pendingAction, setPendingAction] = useState(null);

  useEffect(() => {
    if (!open) {
      setView(null);
      setBaseUrl('');
      setModel('');
      setKey('');
      setShowKey(false);
      setLoadError('');
      setFieldError('');
      setTestResult(null);
      setSaveResult(null);
      setPendingAction(null);
      return undefined;
    }

    let cancelled = false;
    setPendingAction('load');
    setLoadError('');
    setFieldError('');
    setTestResult(null);
    setSaveResult(null);
    Promise.resolve(window.mako.getModelAccess())
      .then((result) => {
        if (cancelled) {
          return;
        }
        if (!result || result.ok === false) {
          setLoadError(result?.message || '无法读取模型接入配置');
          return;
        }
        setView(result);
        setBaseUrl(result.baseUrl || '');
        setModel(result.model || '');
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadError(errorMessage(err));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setPendingAction(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  if (!open) {
    return null;
  }

  const readOnly = view ? view.readOnly === true : false;
  const envPreferred = view ? view.envPreferred === true : false;
  const busy = pendingAction !== null;
  const editingDisabled = readOnly || busy;

  function close() {
    setKey('');
    setShowKey(false);
    onClose();
  }

  async function reveal(target) {
    try {
      const result = await window.mako.revealModelAccess(target);
      if (result && result.ok === false) {
        setFieldError(result.message || '无法定位文件');
      }
    } catch (err) {
      setFieldError(errorMessage(err));
    }
  }

  async function test() {
    if (readOnly || pendingAction) {
      return;
    }
    setPendingAction('test');
    setFieldError('');
    setTestResult(null);
    setSaveResult(null);
    try {
      const result = await window.mako.testModelAccess({
        baseUrl,
        model,
        ...(key.trim() ? { key: key.trim() } : {}),
      });
      setTestResult(result || { ok: false, kind: 'internal', message: '测试连接无响应' });
    } catch (err) {
      setTestResult({ ok: false, kind: 'internal', message: errorMessage(err) });
    } finally {
      setPendingAction(null);
    }
  }

  async function save() {
    if (readOnly || pendingAction) {
      return;
    }
    setPendingAction('save');
    setFieldError('');
    setTestResult(null);
    setSaveResult(null);
    try {
      const result = await window.mako.saveModelAccess({
        baseUrl,
        model,
        ...(key.trim() ? { key: key.trim() } : {}),
      });
      if (!result || result.ok === false) {
        setFieldError(
          result?.field === 'baseUrl'
            ? `接口地址：${result.message || '保存失败'}`
            : result?.field === 'model'
              ? `模型：${result.message || '保存失败'}`
              : result?.message || '保存失败',
        );
        return;
      }
      setKey('');
      setShowKey(false);
      setSaveResult(result);
      try {
        const next = await window.mako.getModelAccess();
        if (next && next.ok !== false) {
          setView(next);
          setBaseUrl(next.baseUrl || baseUrl);
          setModel(next.model || model);
        }
      } catch (_err) {
        // 保存已经成功，刷新视图失败不影响保存结果。
      }
      if (onSaved) {
        onSaved(result);
      }
    } catch (err) {
      setFieldError(errorMessage(err));
    } finally {
      setPendingAction(null);
    }
  }

  return (
    <div
      className="model-access-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          close();
        }
      }}
    >
      <section
        className="model-access-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="model-access-title"
        data-model-panel=""
        data-read-only={readOnly ? 'true' : 'false'}
      >
        <header className="model-access-header">
          <div>
            <h2 id="model-access-title">模型接入</h2>
            <p className="model-access-subtitle">
              {readOnly
                ? '配置文件无法读取，面板只读。请先修复文件后重试。'
                : '填写 OpenAI 兼容接口；保存后将在重试或下次发送时生效。'}
            </p>
          </div>
          <button
            className="icon-button model-access-close"
            type="button"
            aria-label="取消并关闭"
            title="取消"
            data-model-cancel=""
            onClick={close}
          >
            ×
          </button>
        </header>

        {loadError ? (
          <div className="model-feedback error" role="alert">
            {loadError}
          </div>
        ) : null}

        <label className="model-field" htmlFor="model-base-url">
          <span>接口地址</span>
          <input
            id="model-base-url"
            data-model-field="baseUrl"
            type="text"
            value={baseUrl}
            disabled={editingDisabled}
            spellCheck={false}
            onChange={(event) => setBaseUrl(event.target.value)}
          />
        </label>

        <label className="model-field" htmlFor="model-name">
          <span>模型</span>
          <input
            id="model-name"
            data-model-field="model"
            type="text"
            value={model}
            disabled={editingDisabled}
            spellCheck={false}
            onChange={(event) => setModel(event.target.value)}
          />
        </label>

        <label className="model-field" htmlFor="model-key">
          <span>密钥</span>
          <div className="model-key-row">
            <input
              id="model-key"
              data-model-field="key"
              type={showKey ? 'text' : 'password'}
              value={key}
              disabled={editingDisabled || envPreferred}
              placeholder={
                readOnly
                  ? '只读'
                  : envPreferred
                    ? '使用外部环境变量密钥'
                    : view?.keyStatus?.source === 'auth'
                      ? '留空则保持已保存密钥'
                      : '输入密钥'
              }
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setKey(event.target.value)}
            />
            <button
              className="button model-key-toggle"
              type="button"
              disabled={editingDisabled || envPreferred || !key}
              onClick={() => setShowKey((current) => !current)}
            >
              {showKey ? '隐藏' : '显示'}
            </button>
          </div>
        </label>
        <div className="model-key-hint" data-model-key-status="">
          {keyHint(view)}
        </div>

        {view ? (
          <div className="model-paths">
            <div className="model-path-row">
              <span>配置</span>
              <code title={view.configPath}>{view.configPath || '—'}</code>
              <button
                className="button model-path-button"
                type="button"
                data-model-reveal="config"
                disabled={!view.configPath}
                onClick={() => reveal('config')}
              >
                Finder 中显示
              </button>
            </div>
            <div className="model-path-row">
              <span>凭证</span>
              <code title={view.authPath}>{view.authPath || '—'}</code>
              <button
                className="button model-path-button"
                type="button"
                data-model-reveal="auth"
                disabled={!view.authPath}
                onClick={() => reveal('auth')}
              >
                Finder 中显示
              </button>
            </div>
          </div>
        ) : null}

        {readOnly && view?.configError ? (
          <div className="model-feedback error" role="alert">
            {view.configError}
          </div>
        ) : null}
        {fieldError ? (
          <div className="model-feedback error" role="alert">
            {fieldError}
          </div>
        ) : null}
        {testResult ? (
          <div
            className={`model-feedback${resultTone(testResult)}`}
            data-model-test-result={testResult.ok ? 'ok' : 'error'}
            role="status"
          >
            {formatTestResult(testResult)}
          </div>
        ) : null}
        {saveResult ? (
          <div
            className={`model-feedback${saveResult.warning ? ' warning' : ' success'}`}
            data-model-save-result={saveResult.savedKey ? 'saved' : 'skipped'}
            role="status"
          >
            {saveResult.warning || saveResult.message}
          </div>
        ) : null}

        <div className="model-access-actions">
          <button
            className="button"
            type="button"
            data-model-test=""
            disabled={editingDisabled || !view}
            onClick={test}
          >
            {pendingAction === 'test' ? '测试中…' : '测试连接'}
          </button>
          <button
            className="button primary"
            type="button"
            data-model-save=""
            disabled={editingDisabled || !view}
            onClick={save}
          >
            {pendingAction === 'save' ? '保存中…' : '保存'}
          </button>
          <button
            className="button"
            type="button"
            data-model-cancel=""
            onClick={close}
          >
            取消
          </button>
        </div>
      </section>
    </div>
  );
}
