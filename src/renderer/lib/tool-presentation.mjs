const labels = Object.freeze({
  read: '读取',
  write: '写入',
  network: '网络',
  exec: '执行',
  tool: '工具',
});

export const hostToolStateLabels = Object.freeze({
  requested: '已请求',
  approval: '等待确认',
  running: '执行中',
  completed: '已提交结果',
  cancelled: '已取消',
  late: '结果已过期',
});

export function presentTool(tool, args = {}) {
  const name = typeof tool === 'string' ? tool : '';
  let type = 'tool';
  if (name.includes('__files__read') || name.includes('__files__list') || name === 'read_file') {
    type = 'read';
  } else if (name.includes('__files__write') || name === 'write_file') {
    type = 'write';
  } else if (name.includes('__network__') || name === 'http_request') {
    type = 'network';
  } else if (name.includes('__process__') || name === 'shell') {
    type = 'exec';
  }

  let target = '';
  if (type === 'read' || type === 'write') {
    target = typeof args?.path === 'string' ? args.path : '';
  } else if (type === 'network') {
    try {
      target = new URL(args?.url).origin;
    } catch (_error) {
      target = typeof args?.url === 'string' ? args.url : '';
    }
  } else if (type === 'exec') {
    const program = typeof args?.program === 'string' ? args.program : '';
    const argv = Array.isArray(args?.args) ? args.args.map(String) : [];
    target = [program, ...argv].filter(Boolean).join(' ');
  }
  return { toolType: type, toolTypeLabel: labels[type], target };
}
