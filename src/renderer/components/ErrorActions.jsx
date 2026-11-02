function classes(role) {
  return role === 'primary' ? 'button primary' : 'button';
}

export default function ErrorActions({
  primary = 'config',
  retryDisabled = false,
  retryPending = false,
  onConfigure,
  onRetry,
}) {
  const configRole = primary === 'config' ? 'primary' : 'secondary';
  const retryRole = primary === 'retry' ? 'primary' : 'secondary';

  return (
    <div className="error-actions">
      <button
        className={classes(configRole)}
        type="button"
        data-model-action="configure"
        onClick={onConfigure}
      >
        配置模型接入
      </button>
      <button
        className={classes(retryRole)}
        type="button"
        data-model-action="retry"
        disabled={retryDisabled || retryPending}
        onClick={onRetry}
      >
        {retryPending ? '重试中…' : '重试'}
      </button>
    </div>
  );
}
