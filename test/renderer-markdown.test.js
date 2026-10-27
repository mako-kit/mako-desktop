'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let React;
let renderToStaticMarkup;
let ReactMarkdown;
let remarkGfm;
let rehypeHighlight;
let rehypeSanitize;
let markdownSanitizeSchema;

test.before(async () => {
  React = (await import('react')).default;
  ({ renderToStaticMarkup } = await import('react-dom/server'));
  ReactMarkdown = (await import('react-markdown')).default;
  remarkGfm = (await import('remark-gfm')).default;
  rehypeHighlight = (await import('rehype-highlight')).default;
  rehypeSanitize = (await import('rehype-sanitize')).default;
  ({ markdownSanitizeSchema } = await import(
    pathToFileURL(path.join(__dirname, '..', 'src', 'renderer', 'lib', 'sanitize-schema.mjs')).href
  ));
});

function renderMarkdown(source) {
  return renderToStaticMarkup(
    React.createElement(
      ReactMarkdown,
      {
        remarkPlugins: [remarkGfm],
        rehypePlugins: [rehypeHighlight, [rehypeSanitize, markdownSanitizeSchema]],
      },
      source,
    ),
  );
}

test('GFM markdown renders tables, lists, quotes, links, and highlighted code', () => {
  const html = renderMarkdown(`# Title

| File | Size |
| --- | --- |
| \`a.js\` | 1 KB |

- one
- **two**

> quote

[mako](https://example.com)

\`inline\`

\`\`\`js
const value = 1;
\`\`\`
`);

  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /<table>/);
  assert.match(html, /<td><code>a\.js<\/code><\/td>/);
  assert.match(html, /<ul>/);
  assert.match(html, /<strong>two<\/strong>/);
  assert.match(html, /<blockquote>/);
  assert.match(html, /href="https:\/\/example\.com"/);
  assert.match(html, /<p><code>inline<\/code><\/p>/);
  assert.match(html, /<code class="hljs language-js">/);
  assert.match(html, /<span class="hljs-keyword">const<\/span>/);
});

test('untrusted markdown cannot inject HTML, images, or script URLs', () => {
  const html = renderMarkdown(`<script>alert(1)</script>

<img src="x" onerror="alert(1)">

<span class="settings-panel" style="position:fixed">raw</span>

[bad](javascript:alert(1))

![image](https://example.com/x.png)
`);

  assert.equal(html.includes('<script'), false);
  assert.equal(html.includes('<img'), false);
  assert.equal(html.includes('onerror'), false);
  assert.equal(html.includes('class="settings-panel"'), false);
  assert.equal(html.includes('style="'), false);
  assert.equal(html.includes('javascript:'), false);
  assert.equal(html.includes('example.com/x.png'), false);
});
