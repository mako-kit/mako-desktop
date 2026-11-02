import { approvalModeLabels } from '../lib/labels.mjs';

const MODES = ['read-only', 'on-request', 'full-access'];

// 审批策略在 core；这里只切换会话的 approval_mode 配置（main 按新配置重建 engine）。
export default function ApprovalModeSelect({ session, pending, onChange }) {
  if (!session) {
    return null;
  }
  function change(event) {
    const mode = event.target.value;
    if (mode === 'full-access' && !window.confirm('完全访问模式下，mako 执行工具不再询问你。确定切换？')) {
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
