export default function TitleBar({ sessionName, statusText }) {
  return (
    <header className="titlebar">
      <div className="titlebar-brand">
        <svg className="brand-logo titlebar-logo" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d="M4.5 18V6.5L12 13l7.5-6.5V18" />
        </svg>
        <span className="titlebar-title">mako</span>
        {sessionName ? (
          <span id="titlebar-session" className="titlebar-session">
            {sessionName}
            {statusText ? <span className="titlebar-status"> · {statusText}</span> : null}
          </span>
        ) : null}
      </div>
    </header>
  );
}
