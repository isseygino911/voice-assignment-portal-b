import { Schema } from 'prosemirror-model';

const STYLES = ['normal', 'title', 'h1', 'h2', 'h3'];
const TAGS = { normal: 'p', title: 'h1', h1: 'h1', h2: 'h2', h3: 'h3' };
const LISTS = [null, 'bullet', 'ordered'];
const ALIGNMENTS = ['left', 'center', 'right', 'justify'];
const MAX_INDENT = 8;
const SUGGESTION_ID = /^\d{1,10}-[a-z0-9]{6,20}(-[a-z0-9]{1,8})?$/;

const check = (test, label) => (value) => {
  if (!test(value)) throw new RangeError(`Invalid ${label}: ${JSON.stringify(value)}`);
};

const isBetween = (min, max) => (value) => typeof value === 'number' && value >= min && value <= max;
const orNull = (test) => (value) => value === null || test(value);

const isColor = (value) => typeof value === 'string' && /^#[0-9a-f]{6}$/.test(value);
const isFont = (value) => typeof value === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,59}$/u.test(value);

// Formats with a value. Sizes are in points. Two people can set one at the same time, so text can hold several of a kind
// and the last one counts. If the newer replaced the older, undoing it could not bring the older back.
const VALUES = {
  color: { check: isColor, css: (value) => ({ color: value }) },
  highlight: { check: isColor, css: (value) => ({ backgroundColor: value }) },
  font: { check: isFont, css: (value) => ({ fontFamily: fontStack(value) }) },
  size: { check: isBetween(1, 400), css: (value) => ({ fontSize: `${value}pt` }) },
};

// Free fonts with the same letter widths, for computers without Microsoft's.
const STAND_INS = { Calibri: 'Carlito', Cambria: 'Caladea' };
const SERIF = /serif|times|georgia|cambria|garamond|song|宋/i;
const fontStack = (font) => [font, STAND_INS[font]].filter(Boolean).map((name) => `"${name}"`).concat(SERIF.test(font) ? 'serif' : 'sans-serif').join(', ');

const PARAGRAPH_CHECKS = {
  style: (value) => STYLES.includes(value),
  list: (value) => LISTS.includes(value),
  indent: (value) => Number.isInteger(value) && value >= 0 && value <= MAX_INDENT,
  // null: whatever the paragraph's style says. `line` is a multiple of the text size, the rest are points.
  align: orNull((value) => ALIGNMENTS.includes(value)),
  line: orNull(isBetween(0.5, 10)),
  before: orNull(isBetween(0, 500)),
  after: orNull(isBetween(0, 500)),
  first: orNull(isBetween(-500, 500)),
};

// What a document's own styles can say, such as those of the Word file it came from: { normal: { font, size, ... }, h1: ... }
const THEME_CHECKS = {
  font: isFont,
  size: VALUES.size.check,
  color: isColor,
  bold: (value) => typeof value === 'boolean',
  italic: (value) => typeof value === 'boolean',
  align: PARAGRAPH_CHECKS.align,
  line: PARAGRAPH_CHECKS.line,
  before: PARAGRAPH_CHECKS.before,
  after: PARAGRAPH_CHECKS.after,
  first: PARAGRAPH_CHECKS.first,
  rule: isColor, // a line under the paragraph
};
const isTheme = (theme) =>
  typeof theme === 'object' && !Array.isArray(theme) &&
  Object.entries(theme).every(([style, look]) => STYLES.includes(style) && look && typeof look === 'object' && Object.entries(look).every(([key, value]) => Object.hasOwn(THEME_CHECKS, key) && THEME_CHECKS[key](value)));

// CSS for paragraph attributes, as { textAlign: 'center' }.
const paragraphCss = ({ align, line, before, after, first }) => ({
  ...(align && { textAlign: align }),
  ...(line != null && { lineHeight: String(line) }),
  ...(before != null && { marginTop: `${before}pt` }),
  ...(after != null && { marginBottom: `${after}pt` }),
  ...(first != null && { textIndent: `${first}pt` }),
});
const cssText = (css) => Object.entries(css).map(([key, value]) => `${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}:${value}`).join(';');
const paragraphDom = (attrs) => ({ 'data-style': attrs.style, 'data-indent': attrs.indent, ...(attrs.list && { 'data-list': attrs.list }) });

// Suggestion ids carry their author and the version they were shared in: "<user id>-<version>-<random>", or without the
// last part when shared alone. The server only accepts new ids from that user.
const authorOf = (id) => Number(id.split('-')[0]);
const random = (length) => Math.random().toString(36).slice(2, 2 + length).padEnd(length, '0');
const newVersionId = (userId) => `${userId}-${random(10)}`;
const newSuggestionId = (versionId) => `${versionId}-${random(6)}`;
const versionOf = (id) => id.split('-').slice(0, 2).join('-');
const authorHue = (userId) => (userId * 137) % 360;

const suggestionAttrs = (id, css = '') => ({ 'data-suggestion': id, style: `--hue:${authorHue(authorOf(id))}${css}` });

// On text, a suggestion mark covers that text. On a paragraph, it covers the line break in front of that paragraph.
// `excludes: ''` lets several people's suggestions sit on the same text. There is no parseDOM, so pasted
// content never carries suggestions with it.
const suggestionMark = (tag) => ({
  attrs: { id: { validate: check((id) => typeof id === 'string' && SUGGESTION_ID.test(id), 'suggestion id') } },
  excludes: '',
  inclusive: false,
  toDOM: (mark, inline) => [inline ? tag : 'div', { ...suggestionAttrs(mark.attrs.id), class: inline ? 'sug' : `sug-break sug-break-${tag}` }, 0],
});

const isFormatChange = (change) => {
  if (!change || typeof change !== 'object') return false;
  if (change.attrs) {
    const entries = Object.entries(change.attrs);
    return entries.length > 0 && entries.every(([key, value]) => Object.hasOwn(PARAGRAPH_CHECKS, key) && PARAGRAPH_CHECKS[key](value));
  }
  if (Object.hasOwn(VALUES, change.mark)) return change.add === false ? change.value === undefined : change.add === true && VALUES[change.mark].check(change.value);
  return FORMATS.includes(change.mark) && typeof change.add === 'boolean' && change.value === undefined;
};

const FORMATS = ['bold', 'italic', 'underline', 'strike', 'superscript', 'subscript'];

const formatClass = ({ mark, add, attrs }) =>
  attrs
    ? Object.entries(attrs).map(([key, value]) => `as-${key}-${value}`).join(' ')
    : Object.hasOwn(VALUES, mark) ? `as-set-${mark}` : `as-${add ? '' : 'not-'}${mark}`;

// The proposed value comes from the outside, so `as-set-` makes the text under it let go of its own.
const formatCss = ({ mark, add, value }) => (add && Object.hasOwn(VALUES, mark) ? `;${cssText(VALUES[mark].css(value))}` : '');

const valueMark = (name) => ({
  attrs: { value: { validate: check(VALUES[name].check, name) } },
  excludes: '',
  toDOM: ({ attrs: { value } }) => ['span', { [`data-${name}`]: value, style: cssText(VALUES[name].css(value)) }, 0],
  // Only text copied from the portal brings these. Other pages put a colour and font on everything.
  parseDOM: [{
    tag: `span[data-${name}]`,
    getAttrs: (dom) => {
      const value = name === 'size' ? Number(dom.dataset.size) : dom.dataset[name];
      return VALUES[name].check(value) && { value };
    },
  }],
});

const schema = new Schema({
  nodes: {
    doc: {
      content: 'paragraph+',
      marks: 'insertion deletion format',
      attrs: { theme: { default: null, validate: check(orNull(isTheme), 'theme') } },
    },
    // One flat block type, as in Google Docs and Word: headings and lists are paragraph attributes.
    // That keeps every structural edit a line break or an attribute change.
    paragraph: {
      content: 'text*',
      attrs: {
        style: { default: 'normal', validate: check(PARAGRAPH_CHECKS.style, 'style') },
        list: { default: null, validate: check(PARAGRAPH_CHECKS.list, 'list') },
        indent: { default: 0, validate: check(PARAGRAPH_CHECKS.indent, 'indent') },
        ...Object.fromEntries(['align', 'line', 'before', 'after', 'first'].map((key) => [key, { default: null, validate: check(PARAGRAPH_CHECKS[key], key) }])),
      },
      toDOM: ({ attrs }) => [TAGS[attrs.style], { ...paragraphDom(attrs), style: cssText(paragraphCss(attrs)) }, 0],
      parseDOM: [
        { tag: 'h1[data-style=title]', attrs: { style: 'title' } },
        ...['h1', 'h2', 'h3'].map((tag) => ({ tag, attrs: { style: tag } })),
        { tag: 'li', getAttrs: (dom) => ({ list: dom.parentNode?.nodeName === 'OL' ? 'ordered' : 'bullet' }) },
        {
          tag: 'p',
          getAttrs: (dom) => ({
            list: LISTS.includes(dom.dataset.list) ? dom.dataset.list : null,
            indent: Math.min(MAX_INDENT, Math.max(0, Number.parseInt(dom.dataset.indent, 10) || 0)),
            align: ALIGNMENTS.includes(dom.style.textAlign) ? dom.style.textAlign : null,
          }),
        },
      ],
    },
    text: {},
  },
  marks: {
    insertion: suggestionMark('ins'),
    deletion: suggestionMark('del'),
    // A proposed format is stored beside the text and only applied when it is accepted.
    format: {
      attrs: {
        id: { validate: check((id) => typeof id === 'string' && SUGGESTION_ID.test(id), 'suggestion id') },
        change: { validate: check((change) => isFormatChange(change), 'format change') },
      },
      excludes: '',
      inclusive: false,
      toDOM: (mark, inline) => [
        inline ? 'span' : 'div',
        { ...suggestionAttrs(mark.attrs.id, formatCss(mark.attrs.change)), class: `sug-format ${formatClass(mark.attrs.change)}` },
        0,
      ],
    },
    bold: { toDOM: () => ['strong', 0], parseDOM: [{ tag: 'strong' }, { tag: 'b' }] },
    italic: { toDOM: () => ['em', 0], parseDOM: [{ tag: 'em' }, { tag: 'i' }] },
    underline: { toDOM: () => ['u', 0], parseDOM: [{ tag: 'u' }] },
    strike: { toDOM: () => ['s', 0], parseDOM: [{ tag: 's' }] },
    superscript: { toDOM: () => ['sup', 0], parseDOM: [{ tag: 'sup' }] },
    subscript: { toDOM: () => ['sub', 0], parseDOM: [{ tag: 'sub' }] },
    ...Object.fromEntries(Object.keys(VALUES).map((name) => [name, valueMark(name)])),
  },
});

const SUGGESTION_MARKS = ['insertion', 'deletion', 'format'];
const isSuggestion = (mark) => SUGGESTION_MARKS.includes(mark.type.name);
// The value that counts, or null.
const valueOf = (marks, name) => marks.findLast((mark) => mark.type.name === name)?.attrs.value ?? null;
const emptyDoc = () => schema.node('doc', null, [schema.node('paragraph')]);

export { schema, FORMATS, VALUES, STYLES, TAGS, ALIGNMENTS, MAX_INDENT, cssText, fontStack, paragraphCss, paragraphDom, valueOf, authorOf, authorHue, versionOf, newVersionId, newSuggestionId, isSuggestion, emptyDoc };
