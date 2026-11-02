function Toggle({ id, checked, onChange, label }) {
  return (
    <input
      id={id}
      className="capability-toggle"
      type="checkbox"
      role="switch"
      aria-label={label}
      checked={checked}
      onChange={(event) => onChange(event.target.checked)}
    />
  );
}

export default function CapabilitiesPanel({ view, onToggle }) {
  if (!view) {
    return null;
  }
  const servers = view.mcpServers || [];
  return (
    <section className="capabilities" aria-label="能力">
      <div className="capabilities-title">能力</div>
      <p className="capabilities-note">来自 ~/.mako/mako.config.json；显示的是配置，不是实际装配结果。</p>
      <div className="capability-row">
        <span>图片输入</span>
        <span className="capability-meta">{view.imageSupport ? '已开启' : '未开启（image_support）'}</span>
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
          <Toggle
            id={`mcp-${server.name}`}
            label={`启用 MCP ${server.name}`}
            checked={server.enabled}
            onChange={(enabled) => onToggle({ kind: 'mcp', name: server.name }, enabled)}
          />
        </div>
      ))}
      {view.skill ? (
        <div className="capability-row" data-capability="skill">
          <div className="capability-info">
            <div>Skill</div>
            <code className="capability-meta">{view.skill.dir}</code>
            {!view.skill.exists ? <div className="capability-meta capability-warn">目录不存在</div> : null}
          </div>
          <Toggle
            id="skill-toggle"
            label="启用 skill"
            checked={view.skill.enabled}
            onChange={(enabled) => onToggle({ kind: 'skill' }, enabled)}
          />
        </div>
      ) : null}
    </section>
  );
}
