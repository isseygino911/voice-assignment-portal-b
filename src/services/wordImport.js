import { MAX_INDENT, schema, VALUES } from 'shared/schema.js';
import { broken, child, childrenOf, openDocx, parseXml } from '../lib/docx.js';

const HIGHLIGHTS = {
  yellow: '#ffff00', green: '#00ff00', cyan: '#00ffff', magenta: '#ff00ff', blue: '#0000ff', red: '#ff0000', darkBlue: '#00008b', darkCyan: '#008b8b',
  darkGreen: '#006400', darkMagenta: '#8b008b', darkRed: '#8b0000', darkYellow: '#808000', darkGray: '#a9a9a9', lightGray: '#d3d3d3', black: '#000000', white: '#ffffff',
};
const STYLE_NAMES = { title: 'title', 'heading 1': 'h1', 'heading 2': 'h2', 'heading 3': 'h3' };
const FLAGS = { 'w:b': 'bold', 'w:i': 'italic', 'w:strike': 'strike', 'w:dstrike': 'strike' };
const TWIPS_PER_POINT = 20;
const TWIPS_PER_INDENT = 720; // half an inch
const SINGLE_LINE = 1.17; // Word's "single" spacing as a multiple of the text size, for most fonts

const val = (node, name) => child(node, name)?.attrs['w:val'];
const isOn = (value) => !['0', 'false', 'off'].includes(value);
const round = (number) => Math.round(number * 100) / 100;
const hex = (value) => (/^[0-9a-f]{6}$/i.test(value ?? '') ? `#${value.toLowerCase()}` : null);
const points = (value) => (Number.isFinite(Number(value)) && value !== undefined ? round(Number(value) / TWIPS_PER_POINT) : undefined);

// What a <w:rPr> says about text. Only what it mentions is in the result, so later ones can be laid over earlier ones.
const textLook = (props, themeFonts) => {
  const look = {};
  for (const node of props?.children ?? []) {
    const value = node.attrs?.['w:val'];
    if (FLAGS[node.name]) look[FLAGS[node.name]] = isOn(value);
    else if (node.name === 'w:u') look.underline = value !== 'none';
    else if (node.name === 'w:vertAlign') Object.assign(look, { superscript: value === 'superscript', subscript: value === 'subscript' });
    else if (node.name === 'w:color') look.color = hex(value);
    else if (node.name === 'w:sz') look.size = Number(value) / 2;
    else if (node.name === 'w:highlight') look.highlight = HIGHLIGHTS[value] ?? null;
    else if (node.name === 'w:shd') look.highlight = hex(node.attrs['w:fill']);
    else if (node.name === 'w:vanish') look.hidden = isOn(value);
    else if (node.name === 'w:rFonts') {
      const font = themeFonts[(node.attrs['w:asciiTheme'] ?? '').slice(0, 5)] ?? node.attrs['w:ascii'] ?? node.attrs['w:hAnsi'];
      if (font) look.font = font;
    }
  }
  return look;
};

const paragraphLook = (props) => {
  const look = {};
  const align = val(props, 'w:jc');
  if (align) look.align = { center: 'center', right: 'right', end: 'right', both: 'justify', distribute: 'justify' }[align] ?? 'left';
  const spacing = child(props, 'w:spacing')?.attrs ?? {};
  if (spacing['w:before'] !== undefined) look.before = points(spacing['w:before']);
  if (spacing['w:after'] !== undefined) look.after = points(spacing['w:after']);
  if (spacing['w:line'] !== undefined) look.lineRule = { value: Number(spacing['w:line']), isPoints: ['exact', 'atLeast'].includes(spacing['w:lineRule']) };
  const indent = child(props, 'w:ind')?.attrs ?? {};
  const left = indent['w:left'] ?? indent['w:start'];
  if (left !== undefined) look.left = Number(left) || 0;
  if (indent['w:firstLine'] !== undefined) look.first = points(indent['w:firstLine']);
  if (indent['w:hanging'] !== undefined) look.first = -points(indent['w:hanging']);
  const numbering = child(props, 'w:numPr');
  if (numbering) look.numbering = { id: val(numbering, 'w:numId'), level: Number(val(numbering, 'w:ilvl') ?? 0) };
  const border = child(child(props, 'w:pBdr'), 'w:bottom')?.attrs;
  if (border) look.rule = ['none', 'nil'].includes(border['w:val']) ? null : hex(border['w:color']) ?? '#000000';
  const contextual = child(props, 'w:contextualSpacing');
  if (contextual) look.tight = isOn(contextual.attrs['w:val']);
  return look;
};

const readStyles = (xml, themeFonts) => {
  const root = child(xml, 'w:styles');
  const defaults = child(root, 'w:docDefaults');
  const base = {
    text: textLook(child(child(defaults, 'w:rPrDefault'), 'w:rPr'), themeFonts),
    paragraph: paragraphLook(child(child(defaults, 'w:pPrDefault'), 'w:pPr')),
  };
  const styles = new Map(childrenOf(root, 'w:style').map((node) => [node.attrs['w:styleId'], node]));
  const resolved = new Map();
  // A style with everything it inherits. `seen` stops styles that are based on each other.
  const resolve = (id, seen = new Set()) => {
    const node = styles.get(id);
    if (!node || seen.has(id)) return { text: {}, paragraph: {} };
    if (resolved.has(id)) return resolved.get(id);
    const parent = resolve(val(node, 'w:basedOn'), seen.add(id));
    const style = {
      name: val(node, 'w:name')?.toLowerCase(),
      text: { ...parent.text, ...textLook(child(node, 'w:rPr'), themeFonts) },
      paragraph: { ...parent.paragraph, ...paragraphLook(child(node, 'w:pPr')) },
    };
    resolved.set(id, style);
    return style;
  };
  const normalId = [...styles.values()].find((node) => node.attrs['w:type'] === 'paragraph' && isOn(node.attrs['w:default'] ?? '0'))?.attrs['w:styleId'];
  const paragraphStyle = (id) => {
    const style = resolve(styles.has(id) ? id : normalId);
    return { ...style, text: { ...base.text, ...style.text }, paragraph: { ...base.paragraph, ...style.paragraph } };
  };
  return { ids: [...styles.keys()], paragraphStyle, textStyle: (id) => resolve(id).text };
};

const readNumbering = (xml) => {
  const root = xml && child(xml, 'w:numbering');
  const lists = new Map(childrenOf(root, 'w:abstractNum').map((node) => [node.attrs['w:abstractNumId'], node]));
  const numbers = new Map(childrenOf(root, 'w:num').map((node) => [node.attrs['w:numId'], lists.get(val(node, 'w:abstractNumId'))]));
  return ({ id, level }) => {
    const found = childrenOf(numbers.get(id), 'w:lvl').find((node) => Number(node.attrs['w:ilvl']) === level);
    return found ? val(found, 'w:numFmt') ?? 'decimal' : 'none';
  };
};

const lineOf = ({ lineRule }, size) => {
  if (!lineRule?.value) return SINGLE_LINE;
  return round(lineRule.isPoints ? lineRule.value / TWIPS_PER_POINT / size : (lineRule.value / 240) * SINGLE_LINE);
};
const isAllowed = (type, value) => {
  try {
    type.create({ value });
    return true;
  } catch {
    return false;
  }
};

// Reads a Word file. Returns { content, leftOut }: a document for the editor, and what of the file is not in it, in words.
const readWordFile = async (buffer) => {
  const docx = openDocx(buffer);
  const load = async (name) => {
    const text = await docx.read(name);
    return text === null ? null : parseXml(text);
  };
  const [main, stylesXml, numberingXml, themeXml] = await Promise.all(['word/document.xml', 'word/styles.xml', 'word/numbering.xml', 'word/theme/theme1.xml'].map(load));
  const body = child(child(main ?? parseXml(''), 'w:document'), 'w:body');
  if (!body) throw broken();

  const fontScheme = child(child(child(themeXml ?? parseXml(''), 'a:theme'), 'a:themeElements'), 'a:fontScheme');
  const themeFont = (name) => child(child(fontScheme, name), 'a:latin')?.attrs.typeface;
  const styles = readStyles(stylesXml ?? parseXml(''), { minor: themeFont('a:minorFont'), major: themeFont('a:majorFont') });
  const formatOf = readNumbering(numberingXml);

  const counts = {};
  const leaveOut = (what) => (counts[what] = (counts[what] ?? 0) + 1);

  const themeEntry = ({ text, paragraph }) => {
    const size = text.size || 10;
    const entry = {
      font: text.font ?? 'Times New Roman', size, color: text.color, bold: Boolean(text.bold), italic: Boolean(text.italic),
      align: paragraph.align ?? 'left', line: lineOf(paragraph, size), before: paragraph.before ?? 0, after: paragraph.after ?? 0, first: paragraph.numbering ? 0 : paragraph.first ?? 0, rule: paragraph.rule,
    };
    return Object.fromEntries(Object.entries(entry).filter(([, value]) => value != null));
  };
  const theme = { normal: themeEntry(styles.paragraphStyle()) };
  for (const id of styles.ids) {
    const style = styles.paragraphStyle(id);
    if (STYLE_NAMES[style.name]) theme[STYLE_NAMES[style.name]] = themeEntry(style);
  }

  const paragraphs = [];
  // Text of a paragraph as [{ text, look }], a line break as null.
  const readRuns = (node, paragraphText, runs) => {
    for (const item of node.children) {
      if (item.name === 'w:r') {
        const props = child(item, 'w:rPr');
        const look = { ...paragraphText, ...styles.textStyle(val(props, 'w:rStyle')), ...textLook(props, { minor: themeFont('a:minorFont'), major: themeFont('a:majorFont') }) };
        if (look.hidden) continue;
        const add = (text) => runs.push({ text, look });
        for (const part of item.children) {
          if (part.name === 'w:t') add(part.children.join(''));
          else if (part.name === 'w:tab') add('\t');
          else if (part.name === 'w:noBreakHyphen') add('\u2011');
          else if (part.name === 'w:br' || part.name === 'w:cr') {
            if (!part.attrs['w:type'] || part.attrs['w:type'] === 'textWrapping') runs.push(null);
          } else if (part.name === 'w:drawing' || part.name === 'w:pict' || part.name === 'w:object') leaveOut('picture');
          else if (part.name === 'mc:AlternateContent') leaveOut(JSON.stringify(part).includes('w:txbxContent') ? 'text box' : 'picture');
          else if (part.name === 'w:footnoteReference' || part.name === 'w:endnoteReference') leaveOut('footnote');
          else if (part.name === 'w:commentReference') leaveOut('comment');
          else if (part.name === 'w:sym') leaveOut('symbol');
        }
      } else if (item.name === 'm:oMath' || item.name === 'm:oMathPara') leaveOut('equation');
      else if (item.name === 'w:sdt') readRuns(child(item, 'w:sdtContent') ?? { children: [] }, paragraphText, runs);
      // Tracked insertions count as accepted, and tracked deletions (w:del, w:moveFrom) as gone.
      else if (['w:hyperlink', 'w:ins', 'w:moveTo', 'w:smartTag', 'w:fldSimple', 'w:dir', 'w:bdo'].includes(item.name)) readRuns(item, paragraphText, runs);
    }
    return runs;
  };

  const readParagraph = (node) => {
    const props = child(node, 'w:pPr');
    const styleId = val(props, 'w:pStyle');
    const wordStyle = styles.paragraphStyle(styleId);
    const style = STYLE_NAMES[wordStyle.name] ?? 'normal';
    const usual = theme[style] ?? theme.normal;
    const look = { ...wordStyle.paragraph, ...paragraphLook(props) };
    const size = wordStyle.text.size || usual.size;

    const format = look.numbering && look.numbering.id !== '0' ? formatOf(look.numbering) : 'none';
    const list = format === 'none' ? null : format === 'bullet' ? 'bullet' : 'ordered';
    const wanted = { align: look.align ?? 'left', line: lineOf(look, size), before: look.before ?? 0, after: look.after ?? 0, first: list ? 0 : look.first ?? 0 };
    const attrs = {
      style,
      list,
      indent: Math.min(MAX_INDENT, Math.max(0, list ? look.numbering.level : Math.round((look.left ?? 0) / TWIPS_PER_INDENT))),
      ...Object.fromEntries(Object.entries(wanted).filter(([key, value]) => value !== usual[key])),
    };

    const lines = [[]];
    for (const run of readRuns(node, wordStyle.text, [])) {
      if (!run) {
        lines.push([]);
        continue;
      }
      // Control characters cannot be shown, and a real line break inside a text would split it on screen only.
      const text = run.text.replace(/[\u0000-\u0008\u000a-\u001f]/g, '');
      if (!text) continue;
      const marks = ['bold', 'italic', 'underline', 'strike', 'superscript', 'subscript'].filter((name) => run.look[name] && !usual[name]).map((name) => schema.mark(name));
      for (const name of Object.keys(VALUES)) {
        const value = run.look[name];
        if (value != null && value !== usual[name] && isAllowed(schema.marks[name], value)) marks.push(schema.mark(name, { value }));
      }
      lines.at(-1).push(schema.text(text, marks));
    }
    lines.forEach((line, index) => {
      const inside = { ...(index > 0 && { before: 0, first: 0, list: null }), ...(index < lines.length - 1 && { after: 0 }) };
      paragraphs.push({ attrs: { ...attrs, ...inside }, content: line, styleId, tight: look.tight });
    });
  };

  const readBlocks = (node) => {
    for (const item of node.children) {
      if (item.name === 'w:p') readParagraph(item);
      else if (item.name === 'w:tbl') {
        leaveOut('table');
        for (const row of childrenOf(item, 'w:tr')) for (const cell of childrenOf(row, 'w:tc')) readBlocks(cell);
      } else if (item.name === 'w:sdt') readBlocks(child(item, 'w:sdtContent') ?? { children: [] });
      else if (item.name === 'w:ins' || item.name === 'w:customXml') readBlocks(item);
    }
  };
  readBlocks(body);
  for (const name of docx.names.filter((part) => /^word\/(header|footer)\d*\.xml$/.test(part))) if (/<w:t[ >]/.test(await docx.read(name))) leaveOut('header or footer');

  // Word can leave out the space between neighbours of the same style, as it does in lists.
  paragraphs.forEach((paragraph, index) => {
    if (!paragraph.tight) return;
    const isSame = (other) => other && other.styleId === paragraph.styleId;
    if (isSame(paragraphs[index - 1])) paragraph.attrs.before = 0;
    if (isSame(paragraphs[index + 1])) paragraph.attrs.after = 0;
  });

  const nodes = paragraphs.map(({ attrs, content }) => schema.node('paragraph', attrs, content));
  const doc = schema.node('doc', { theme }, nodes.length ? nodes : [schema.node('paragraph')]);
  doc.check();
  return { content: doc.toJSON(), leftOut: Object.entries(counts).map(([what, count]) => ({ what, count })) };
};

export { readWordFile, SINGLE_LINE, TWIPS_PER_INDENT, TWIPS_PER_POINT };
