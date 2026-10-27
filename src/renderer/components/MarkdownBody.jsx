import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import rehypeSanitize from 'rehype-sanitize';
import { markdownSanitizeSchema } from '../lib/sanitize-schema.mjs';

function MarkdownLink({ node: _node, ...props }) {
  function preventNavigation(event) {
    event.preventDefault();
  }

  return <a {...props} onClick={preventNavigation} onAuxClick={preventNavigation} />;
}

function MarkdownTable({ node: _node, ...props }) {
  return (
    <div className="markdown-table-wrap">
      <table {...props} />
    </div>
  );
}

const markdownComponents = {
  a: MarkdownLink,
  table: MarkdownTable,
};

export default function MarkdownBody({ text }) {
  const source = text === undefined || text === null ? '' : String(text);
  return (
    <div className="event-body markdown-body">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeHighlight, [rehypeSanitize, markdownSanitizeSchema]]}
        components={markdownComponents}
      >
        {source}
      </ReactMarkdown>
    </div>
  );
}
