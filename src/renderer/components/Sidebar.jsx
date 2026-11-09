import { useRef } from 'react';
import { usePopover } from '../hooks/usePopover.js';

const appearanceOptions = [
  { value: 'auto', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
];

const accentOptions = [
  { value: 'blue', label: '清蓝' },
  { value: 'teal', label: '湖青' },
  { value: 'green', label: '松绿' },
  { value: 'rose', label: '暖红' },
  { value: 'orange', label: '暖橘' },
];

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
  themePreference,
  onThemeChange,
  accentPreference,
  onAccentChange,
  sessionsSlot,
  settingsExtra = null,
}) {
  const firstAppearanceRef = useRef(null);
  const settings = usePopover({ focusRef: firstAppearanceRef });

  return (
    <aside className="sidebar" aria-label="mako 导航">
      <nav id="agent-nav" className="sidebar-nav" aria-label="Agent 导航">
        {sessionsSlot}
      </nav>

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
          aria-expanded={settings.open}
          onClick={settings.toggle}
          ref={settings.buttonRef}
        >
          <SettingsIcon />
        </button>

        <section
          id="settings-panel"
          className="settings-panel"
          aria-label="设置"
          hidden={!settings.open}
          ref={settings.panelRef}
        >
          <h2 className="settings-title">设置</h2>
          <section className="settings-section" aria-labelledby="appearance-heading">
            <h3 id="appearance-heading">外观</h3>
            <div className="appearance-choices" role="group" aria-label="外观模式">
              {appearanceOptions.map((option, index) => (
                <button
                  className="appearance-choice"
                  type="button"
                  aria-pressed={themePreference === option.value}
                  key={option.value}
                  onClick={() => onThemeChange(option.value)}
                  ref={index === 0 ? firstAppearanceRef : undefined}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </section>
          <section className="settings-section" aria-labelledby="accent-heading">
            <h3 id="accent-heading">主题色</h3>
            <div className="accent-choices" role="group" aria-label="主题色">
              {accentOptions.map((option) => (
                <button
                  className="accent-choice"
                  type="button"
                  data-accent={option.value}
                  aria-label={`主题色：${option.label}`}
                  aria-pressed={accentPreference === option.value}
                  key={option.value}
                  onClick={() => onAccentChange(option.value)}
                >
                  <span className="accent-swatch" aria-hidden="true" />
                  <span>{option.label}</span>
                </button>
              ))}
            </div>
          </section>
          {settingsExtra}
        </section>
      </div>
    </aside>
  );
}
