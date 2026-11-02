// 纯显示用的中文标签。状态值来自 core（mako_task_status / approval_mode），这里只做翻译。

export const taskStatusLabels = Object.freeze({
  0: '未开始',
  1: '运行中',
  2: '已完成',
  3: '已取消',
  4: '失败',
  5: '超出预算',
  6: '已中断',
});

export const phaseLabels = Object.freeze({
  starting: '启动中',
  idle: '就绪',
  running: '执行中',
  cancelling: '取消中',
  'needs-resume': '待恢复',
  recovering: '恢复中',
  fatal: '不可用',
});

export const approvalModeLabels = Object.freeze({
  'read-only': '只读',
  'on-request': '按需确认',
  'full-access': '完全访问',
});

export function taskStatusLabel(status) {
  return status === null || status === undefined ? '' : taskStatusLabels[status] || `状态 ${status}`;
}

export function formatCreatedAt(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
