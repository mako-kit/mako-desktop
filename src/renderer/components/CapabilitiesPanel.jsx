export default function CapabilitiesPanel({ view }) {
  if (!view) {
    return null;
  }
  const servers = view.mcpServers || [];
  const hostTools = view.hostTools || { files: true, allowedOrigins: [], execAllowlist: [] };
  return (
    <section className="capabilities" aria-label="能力">
      <div className="capabilities-title">能力</div>
      <p className="capabilities-note">
        当前版本只装配 desktop host-tools；旧 MCP 与 Skill 配置会保留，但不会提供给 core。
      </p>
      <div className="capability-row">
        <span>图片输入</span>
        <span className="capability-meta">{view.imageSupport ? '已开启' : '未开启（image_support）'}</span>
      </div>
      <div className="capability-row">
        <span>工作区文件</span>
        <span className="capability-meta">读取 / 写入</span>
      </div>
      <div className="capability-row">
        <span>网络</span>
        <span className="capability-meta">
          {hostTools.allowedOrigins.length > 0
            ? `${hostTools.allowedOrigins.length} 个 HTTPS origin`
            : '未注册'}
        </span>
      </div>
      <div className="capability-row">
        <span>命令执行</span>
        <span className="capability-meta">
          {hostTools.execAllowlist.length > 0
            ? `${hostTools.execAllowlist.join('、')} · 始终逐次确认`
            : '未注册'}
        </span>
      </div>
      {servers.length === 0 && !view.skill ? <div className="capability-meta">未配置 MCP server 或 skill。</div> : null}
      {servers.map((server) => (
        <div key={server.name} className="capability-row" data-capability={`mcp:${server.name}`}>
          <div className="capability-info">
            <div>MCP · {server.name}</div>
            <code className="capability-meta">{[server.command, ...server.args].join(' ')}</code>
            {server.envNames.length > 0 ? (
              <div className="capability-meta">环境变量：{server.envNames.join('、')}</div>
            ) : null}
          </div>
          <span className="capability-meta">未装配</span>
        </div>
      ))}
      {view.skill ? (
        <div className="capability-row" data-capability="skill">
          <div className="capability-info">
            <div>Skill</div>
            <code className="capability-meta">{view.skill.dir}</code>
            {!view.skill.exists ? <div className="capability-meta capability-warn">目录不存在</div> : null}
          </div>
          <span className="capability-meta">未装配</span>
        </div>
      ) : null}
    </section>
  );
}
