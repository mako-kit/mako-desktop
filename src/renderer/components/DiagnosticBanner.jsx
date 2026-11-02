export default function DiagnosticBanner({ diagnostics }) {
  if (diagnostics.length === 0) {
    return null;
  }
  return (
    <div className="diagnostic-banner" role="alert">
      {diagnostics.map((item) => (
        <div key={item.code} className="diagnostic" data-diagnostic={item.code}>
          <div>{item.message}</div>
          {Array.isArray(item.tried) && item.tried.length > 0 ? (
            <details>
              <summary>已尝试的路径</summary>
              <ul>
                {item.tried.map((entry) => (
                  <li key={entry}>
                    <code>{entry}</code>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ))}
    </div>
  );
}
