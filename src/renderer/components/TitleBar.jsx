export default function TitleBar() {
  return (
    <header className="titlebar">
      <div className="titlebar-brand">
        <svg className="brand-logo titlebar-logo" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d="M4.5 18V6.5L12 13l7.5-6.5V18" />
        </svg>
        <span className="titlebar-title">mako</span>
      </div>
    </header>
  );
}
