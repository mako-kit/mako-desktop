import { artifactLinks, externalArtifactUrl } from '../lib/artifact-links.mjs';

function ArtifactIcon({ kind }) {
  if (kind === 'image') {
    return (
      <svg className="artifact-icon" viewBox="0 0 24 24" aria-hidden="true">
        <rect x="3" y="4" width="18" height="16" rx="3" />
        <circle cx="9" cy="10" r="2" />
        <path d="m5 18 5-5 3 3 2-2 4 4" />
      </svg>
    );
  }
  return (
    <svg className="artifact-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z" />
      <path d="m4 7.5 8 4.5 8-4.5M12 12v9" />
    </svg>
  );
}

export default function ArtifactCards({ text }) {
  const artifacts = artifactLinks(text);
  if (artifacts.length === 0) return null;
  return (
    <section className="artifact-list" aria-label="模型结果链接">
      {artifacts.map((artifact) => (
        <article className="artifact-card" data-artifact-kind={artifact.kind} key={artifact.url}>
          <ArtifactIcon kind={artifact.kind} />
          <div className="artifact-copy">
            <div className="artifact-heading">
              <strong>{artifact.kind === 'image' ? '图像结果' : '3D 结果'}</strong>
              {artifact.format ? <span>{artifact.format}</span> : null}
            </div>
            <div className="artifact-name">{artifact.label}</div>
            <code title={artifact.url}>{artifact.host} · {artifact.url}</code>
            <small>
              {artifact.kind === 'image'
                ? '远程图像链接；未在应用内下载'
                : '外部模型文件；未在应用内伪装预览'}
            </small>
            {externalArtifactUrl(artifact.url) ? (
              <button
                type="button"
                className="button artifact-open"
                onClick={() => window.mako.openArtifact(artifact.url)}
              >
                打开产物
              </button>
            ) : null}
          </div>
        </article>
      ))}
    </section>
  );
}
