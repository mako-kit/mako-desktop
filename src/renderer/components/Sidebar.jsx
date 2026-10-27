function BrandLogo() {
  return (
    <svg className="brand-logo" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M4.5 18V6.5L12 13l7.5-6.5V18" />
    </svg>
  );
}

function SettingsIcon() {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M12.2 2h-.4a2 2 0 0 0-2 2v.2a2 2 0 0 1-1 1.7l-.4.2a2 2 0 0 1-2 0l-.2-.1a2 2 0 0 0-2.7.7l-.2.4a2 2 0 0 0 .7 2.7l.2.1a2 2 0 0 1 1 1.7v.5a2 2 0 0 1-1 1.7l-.2.1a2 2 0 0 0-.7 2.7l.2.4a2 2 0 0 0 2.7.7l.2-.1a2 2 0 0 1 2 0l.4.2a2 2 0 0 1 1 1.7v.2a2 2 0 0 0 2 2h.4a2 2 0 0 0 2-2v-.2a2 2 0 0 1 1-1.7l.4-.2a2 2 0 0 1 2 0l.2.1a2 2 0 0 0 2.7-.7l.2-.4a2 2 0 0 0-.7-2.7l-.2-.1a2 2 0 0 1-1-1.7v-.5a2 2 0 0 1 1-1.7l.2-.1a2 2 0 0 0 .7-2.7l-.2-.4a2 2 0 0 0-2.7-.7l-.2.1a2 2 0 0 1-2 0l-.4-.2a2 2 0 0 1-1-1.7V4a2 2 0 0 0-2-2Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

export default function Sidebar({
  phase,
  statusLabel,
  settingsOpen,
  onToggleSettings,
  settingsButtonRef,
  settingsPanelRef,
  themeSelectRef,
  themePreference,
  onThemeChange,
}) {
  return (
    <aside className="sidebar" aria-label="mako 导航">
      <div className="sidebar-top">
        <div className="sidebar-brand" role="img" aria-label="mako">
          <BrandLogo />
        </div>
      </div>

      <nav id="agent-nav" className="sidebar-nav" aria-label="Agent 导航" />

      <div className="sidebar-bottom">
        <span className="sr-only" data-phase={phase} role="status" aria-live="polite">
          {statusLabel}
        </span>
        <button
          id="settings-button"
          className="icon-button sidebar-settings"
          type="button"
          aria-label="设置"
          title="设置"
          aria-controls="settings-panel"
          aria-expanded={settingsOpen}
          onClick={onToggleSettings}
          ref={settingsButtonRef}
        >
          <SettingsIcon />
        </button>

        <section
          id="settings-panel"
          className="settings-panel"
          aria-label="设置"
          hidden={!settingsOpen}
          ref={settingsPanelRef}
        >
          <label className="settings-row" htmlFor="theme-select">
            <span>外观</span>
            <select
              id="theme-select"
              aria-label="选择主题"
              value={themePreference}
              onChange={(event) => onThemeChange(event.target.value)}
              ref={themeSelectRef}
            >
              <option value="auto">自动</option>
              <option value="light">浅色</option>
              <option value="dark">深色</option>
            </select>
          </label>
        </section>
      </div>
    </aside>
  );
}
