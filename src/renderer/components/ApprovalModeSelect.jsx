import { approvalModeLabels } from '../lib/labels.mjs';

const MODES = ['read-only', 'on-request', 'full-access'];

// 审批策略在 core；这里只切换会话的 approval_mode 配置（main 按新配置重建 engine）。
export default function ApprovalModeSelect({ session, pending, onChange }) {
  if (!session) {
    return null;
  }
  function change(event) {
    const mode = event.target.value;
    const warning = session.execEnabled
      ? '命令执行已启用；为保证逐次确认，当前 engine 会整体按“按需确认”运行，文件写入和网络也会询问。仍保存“完全访问”选择吗？'
      : '完全访问会自动放行文件写入和网络访问。确定切换？';
    if (mode === 'full-access' && !window.confirm(warning)) {
      event.target.value = session.approvalMode;
      return;
    }
    onChange(session.id, mode);
  }
  return (
    <label className="settings-row" htmlFor="approval-select">
      <span>
        审批
        {pending ? <span className="settings-hint">（本回合结束后生效）</span> : null}
        {session.execRequiresConfirmation ? (
          <span className="settings-hint">（命令执行始终逐次确认）</span>
        ) : null}
      </span>
      <select id="approval-select" aria-label="审批模式" value={session.approvalMode} onChange={change}>
        {MODES.map((mode) => (
          <option key={mode} value={mode}>
            {approvalModeLabels[mode]}
          </option>
        ))}
      </select>
    </label>
  );
}
