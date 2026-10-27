import { defaultSchema } from 'rehype-sanitize';

const FORBIDDEN_TAGS = new Set([
  'img',
  'input',
  'picture',
  'source',
  'video',
  'audio',
  'iframe',
  'object',
  'embed',
  'form',
  'button',
  'textarea',
  'select',
  'option',
  'style',
  'link',
  'meta',
  'base',
]);

export const markdownSanitizeSchema = {
  ...defaultSchema,
  tagNames: defaultSchema.tagNames.filter((tag) => !FORBIDDEN_TAGS.has(tag)),
  attributes: {
    ...defaultSchema.attributes,
    // rehype-highlight runs before sanitize; keep only its generated classes.
    code: [['className', /^language-./, 'hljs']],
    span: [['className', /^hljs-/]],
  },
  protocols: {
    ...defaultSchema.protocols,
    href: ['http', 'https', 'mailto'],
  },
};
