const IMAGE_EXTENSIONS = new Set([
  'avif',
  'gif',
  'jpeg',
  'jpg',
  'png',
  'webp',
  'svg',
]);

const MODEL_EXTENSIONS = new Set([
  '3mf',
  'fbx',
  'glb',
  'gltf',
  'obj',
  'ply',
  'stl',
  'usdz',
]);

const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/giu;

export function externalArtifactUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function trimMarkdownPunctuation(raw) {
  let value = raw;
  while (/[.,;:!?]$/u.test(value)) value = value.slice(0, -1);
  for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']]) {
    while (
      value.endsWith(close) &&
      value.split(open).length < value.split(close).length
    ) {
      value = value.slice(0, -1);
    }
  }
  return value;
}

function markdownLabel(source, index, image) {
  const prefix = source.slice(Math.max(0, index - 300), index);
  const pattern = image
    ? /!\[([^\]]*)\]\(\s*<?$/u
    : /(?:^|[^!])\[([^\]]+)\]\(\s*<?$/u;
  return prefix.match(pattern)?.[1]?.trim() || '';
}

function isMarkdownImage(source, index) {
  const prefix = source.slice(Math.max(0, index - 300), index);
  return /!\[[^\]]*\]\(\s*<?$/u.test(prefix);
}

function fileDetails(url) {
  const segment = url.pathname.split('/').filter(Boolean).at(-1) || '';
  let filename = segment;
  try {
    filename = decodeURIComponent(segment);
  } catch (_error) {
    // Keep the encoded path segment when a gateway returns malformed escapes.
  }
  const extension = segment.includes('.')
    ? segment.slice(segment.lastIndexOf('.') + 1).toLocaleLowerCase()
    : '';
  return { extension, filename };
}

export function artifactLinks(text) {
  const source = text === undefined || text === null ? '' : String(text);
  const artifacts = [];
  const seen = new Set();
  for (const match of source.matchAll(URL_PATTERN)) {
    const candidate = trimMarkdownPunctuation(match[0]);
    let url;
    try {
      url = new URL(candidate);
    } catch (_error) {
      continue;
    }
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      seen.has(url.href)
    ) {
      continue;
    }
    const imageSyntax = isMarkdownImage(source, match.index);
    const { extension, filename } = fileDetails(url);
    const kind = imageSyntax || IMAGE_EXTENSIONS.has(extension)
      ? 'image'
      : MODEL_EXTENSIONS.has(extension)
        ? '3d'
        : null;
    if (!kind) continue;
    const label = markdownLabel(source, match.index, imageSyntax) || filename || url.host;
    seen.add(url.href);
    artifacts.push({
      kind,
      label,
      url: url.href,
      format: extension ? extension.toLocaleUpperCase() : '',
      host: url.host,
    });
  }
  return artifacts;
}

export const artifactExtensionSets = Object.freeze({
  image: IMAGE_EXTENSIONS,
  '3d': MODEL_EXTENSIONS,
});
