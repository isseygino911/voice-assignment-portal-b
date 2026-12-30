import { FORMATS, MAX_INDENT, STYLES, valueOf } from 'shared/schema.js';
import { LIST_GAP, themeOf } from 'shared/theme.js';
import { packDocx } from '../lib/docx.js';
import { SINGLE_LINE, TWIPS_PER_INDENT, TWIPS_PER_POINT } from './wordImport.js';

const STYLE_IDS = { normal: ['Normal', 'Normal'], title: ['Title', 'Title'], h1: ['Heading1', 'heading 1'], h2: ['Heading2', 'heading 2'], h3: ['Heading3', 'heading 3'] };
const NAMESPACE = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const TYPES = 'application/vnd.openxmlformats-officedocument.wordprocessingml';
const RELATIONS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const LEVELS = Array.from({ length: MAX_INDENT + 1 }, (_, level) => level);
const BULLETS = 1; // numbered lists count up from here

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
// Leaves out what XML cannot hold, or Word would call the whole file damaged.
const escape = (text) => text.toWellFormed().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/[&<>"]/g, (letter) => ESCAPES[letter]);
const twips = (points) => Math.round(points * TWIPS_PER_POINT);
const color = (value) => value.slice(1).toUpperCase();
const flag = (name, isOn) => (isOn === undefined ? '' : `<w:${name}${isOn ? '' : ' w:val="0"'}/>`);
const element = (name, attributes) => {
  const set = Object.entries(attributes).filter(([, value]) => value != null);
  return set.length ? `<w:${name} ${set.map(([key, value]) => `w:${key}="${value}"`).join(' ')}/>` : '';
};

// Word refuses children in another order than this, here and in paragraphProps.
const textProps = ({ font, bold, italic, strike, color: ink, size, underline, highlight, superscript, subscript }) =>
  [
    font && ['ascii', 'hAnsi', 'eastAsia', 'cs'].reduce((tag, key) => `${tag} w:${key}="${escape(font)}"`, '<w:rFonts') + '/>',
    flag('b', bold),
    flag('i', italic),
    flag('strike', strike),
    ink && `<w:color w:val="${ink === 'auto' ? ink : color(ink)}"/>`,
    size && `<w:sz w:val="${Math.round(size * 2)}"/>`,
    underline && '<w:u w:val="single"/>',
    highlight && `<w:shd w:val="clear" w:color="auto" w:fill="${color(highlight)}"/>`,
    (superscript || subscript) && `<w:vertAlign w:val="${superscript ? 'superscript' : 'subscript'}"/>`,
  ].filter(Boolean).join('');

// Only what is set, so the rest comes from the paragraph's style.
const paragraphProps = ({ styleId, numbering, rule, line, before, after, indent, first, align, outline }) =>
  [
    styleId && `<w:pStyle w:val="${styleId}"/>`,
    numbering && `<w:numPr><w:ilvl w:val="${numbering.level}"/><w:numId w:val="${numbering.id}"/></w:numPr>`,
    rule && `<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="4" w:color="${color(rule)}"/></w:pBdr>`,
    element('spacing', {
      before: before != null ? twips(before) : null,
      after: after != null ? twips(after) : null,
      ...(line != null && { line: Math.round((line / SINGLE_LINE) * 240), lineRule: 'auto' }),
    }),
    element('ind', { left: indent ? indent * TWIPS_PER_INDENT : null, ...(first != null && (first < 0 ? { hanging: twips(-first) } : { firstLine: twips(first) })) }),
    align && `<w:jc w:val="${align === 'justify' ? 'both' : align}"/>`,
    outline !== undefined && `<w:outlineLvl w:val="${outline}"/>`,
  ].filter(Boolean).join('');

const styleXml = (style, look) => {
  const [id, name] = STYLE_IDS[style];
  const outline = ['h1', 'h2', 'h3'].indexOf(style);
  return `<w:style w:type="paragraph"${style === 'normal' ? ' w:default="1"' : ''} w:styleId="${id}"><w:name w:val="${name}"/>${style === 'normal' ? '' : '<w:next w:val="Normal"/>'}<w:qFormat/><w:pPr>${paragraphProps({ ...look, ...(outline >= 0 && { outline }) })}</w:pPr><w:rPr>${textProps({ ...look, color: look.color ?? 'auto' })}</w:rPr></w:style>`;
};

const runXml = (node) => {
  const look = Object.fromEntries([
    ...FORMATS.filter((name) => node.marks.some((mark) => mark.type.name === name)).map((name) => [name, true]),
    ...['font', 'size', 'color', 'highlight'].map((name) => [name, valueOf(node.marks, name)]),
  ]);
  const text = node.text.split('\t').map((part) => part && `<w:t xml:space="preserve">${escape(part)}</w:t>`).join('<w:tab/>');
  return `<w:r><w:rPr>${textProps(look)}</w:rPr>${text}</w:r>`;
};

const listLevels = (format, label) =>
  LEVELS.map((level) => `<w:lvl w:ilvl="${level}"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${label(level)}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${(level + 1) * TWIPS_PER_INDENT}" w:hanging="${TWIPS_PER_INDENT / 2}"/></w:pPr></w:lvl>`).join('');

// Turns a document without suggestions into a .docx. What the editor cannot hold, such as pictures, is not in it.
const writeWordFile = (doc) => {
  let numId = BULLETS;
  let isCounting = false;
  const paragraphs = [];
  doc.forEach((node, _, index) => {
    const { style, list, indent, align, line, before, first, after } = node.attrs;
    // As in the editor, anything between two numbered paragraphs starts the count again.
    if (list === 'ordered' && !isCounting) numId++;
    isCounting = list === 'ordered';
    const isInside = !doc.attrs.theme && list && index + 1 < doc.childCount && doc.child(index + 1).attrs.list;
    const props = paragraphProps({
      styleId: style === 'normal' ? null : STYLE_IDS[style][0],
      numbering: list && { level: indent, id: list === 'bullet' ? BULLETS : numId },
      indent: list ? 0 : indent,
      align, line, before, first,
      after: after ?? (isInside ? LIST_GAP : null),
    });
    const runs = [];
    node.forEach((text) => runs.push(runXml(text)));
    paragraphs.push(`<w:p><w:pPr>${props}</w:pPr>${runs.join('')}</w:p>`);
  });
  const theme = themeOf(doc.attrs.theme);
  // A numbering of its own for each list, because not every program starts again when lists share one.
  const numberings = Array.from({ length: numId }, (_, i) => i + 1);
  const abstract = (id) => `<w:abstractNum w:abstractNumId="${id}"><w:multiLevelType w:val="multilevel"/>${id === BULLETS ? listLevels('bullet', () => '•') : listLevels('decimal', (level) => `%${level + 1}.`)}</w:abstractNum>`;
  return packDocx({
    '[Content_Types].xml': `${HEADER}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="${TYPES}.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="${TYPES}.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="${TYPES}.numbering+xml"/></Types>`,
    '_rels/.rels': `${HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${RELATIONS}/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/_rels/document.xml.rels': `${HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${RELATIONS}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${RELATIONS}/numbering" Target="numbering.xml"/></Relationships>`,
    'word/document.xml': `${HEADER}<w:document ${NAMESPACE}><w:body>${paragraphs.join('')}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`,
    'word/styles.xml': `${HEADER}<w:styles ${NAMESPACE}>${STYLES.map((style) => styleXml(style, theme[style])).join('')}</w:styles>`,
    'word/numbering.xml': `${HEADER}<w:numbering ${NAMESPACE}>${numberings.map(abstract).join('')}${numberings.map((id) => `<w:num w:numId="${id}"><w:abstractNumId w:val="${id}"/></w:num>`).join('')}</w:numbering>`,
  });
};

export { writeWordFile };
