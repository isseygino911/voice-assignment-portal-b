import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { packDocx } from '../src/lib/docx.js';
import { readWordFile } from '../src/services/wordImport.js';
import { wordFile } from './wordFile.js';

const STYLES = `
  <w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="200"/></w:pPr></w:pPrDefault></w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:rFonts w:ascii="Arial"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="H"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:pBdr><w:bottom w:val="single" w:color="4F81BD"/></w:pBdr><w:jc w:val="center"/></w:pPr><w:rPr><w:b/><w:color w:val="1F3A4D"/><w:sz w:val="32"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Q"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="720"/></w:pPr><w:rPr><w:i/></w:rPr></w:style>
  <w:style w:type="character" w:styleId="Link"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>`;
const NUMBERING = `
  <w:abstractNum w:abstractNumId="7"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="lowerLetter"/></w:lvl></w:abstractNum>
  <w:num w:numId="3"><w:abstractNumId w:val="7"/></w:num>`;

const p = (runs, props = '') => `<w:p><w:pPr>${props}</w:pPr>${runs}</w:p>`;
const r = (text, props = '') => `<w:r><w:rPr>${props}</w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`;
const read = async (body, options = {}) => {
  const { content, leftOut } = await readWordFile(wordFile(body, { styles: STYLES, numbering: NUMBERING, ...options }));
  const set = (attrs) => Object.fromEntries(Object.entries(attrs).filter(([key, value]) => value !== null && value !== 0 && !(key === 'style' && value === 'normal')));
  const looks = (marks = []) => marks.map(({ type, attrs }) => (attrs ? `${type} ${attrs.value}` : type));
  return {
    theme: content.attrs.theme,
    leftOut,
    lines: content.content.map(({ attrs, content: texts = [] }) => [set(attrs), ...texts.map(({ text, marks }) => (marks ? [text, ...looks(marks)] : text))]),
  };
};

describe('reading a Word file', () => {
  test('its styles become the styles of the document, and text in them needs no formatting of its own', async () => {
    const { theme, lines } = await read(p(r('Title'), '<w:pStyle w:val="H"/>') + p(r('Body')));
    assert.deepEqual(
      [theme.normal.font, theme.normal.size, theme.normal.after, theme.h1.font, theme.h1.size, theme.h1.color, theme.h1.bold, theme.h1.align, theme.h1.rule, theme.normal.rule],
      ['Arial', 11, 10, 'Arial', 16, '#1f3a4d', true, 'center', '#4f81bd', undefined],
    );
    assert.deepEqual(lines, [[{ style: 'h1' }, 'Title'], [{}, 'Body']]);
  });

  test('formatting set by hand stays on the text that has it', async () => {
    const { lines } = await read(
      p(
        [
          r('plain '), r('bold', '<w:b/>'), r('not', '<w:b w:val="0"/>'), r('all', '<w:i/><w:u w:val="single"/><w:strike/>'), r('2', '<w:vertAlign w:val="superscript"/>'),
          r('look', '<w:rFonts w:ascii="Georgia"/><w:sz w:val="29"/><w:color w:val="FF0000"/><w:highlight w:val="yellow"/>'), r('auto', '<w:color w:val="auto"/>'),
        ].join(''),
      ),
    );
    assert.deepEqual(lines, [[
      {}, 'plain ', ['bold', 'bold'], 'not', ['all', 'italic', 'underline', 'strike'], ['2', 'superscript'],
      ['look', 'color #ff0000', 'highlight #ffff00', 'font Georgia', 'size 14.5'], 'auto',
    ]]);
  });

  test('paragraphs keep alignment, spacing, indents and lists', async () => {
    const { lines } = await read(
      p(r('right'), '<w:jc w:val="right"/><w:spacing w:before="120" w:after="0" w:line="480"/>') +
        p(r('first'), '<w:jc w:val="both"/><w:ind w:left="1440" w:firstLine="360"/>') +
        p(r('quote'), '<w:pStyle w:val="Q"/>') +
        p(r('dot'), '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="3"/></w:numPr>') +
        p(r('letter'), '<w:numPr><w:ilvl w:val="1"/><w:numId w:val="3"/></w:numPr>') +
        p(r('unlisted'), '<w:numPr><w:numId w:val="0"/></w:numPr>'),
    );
    assert.deepEqual(lines, [
      [{ align: 'right', before: 6, line: 2.34 }, 'right'],
      [{ align: 'justify', indent: 2, first: 18 }, 'first'],
      [{ indent: 1 }, ['quote', 'italic']],
      [{ list: 'bullet' }, 'dot'],
      [{ list: 'ordered', indent: 1 }, 'letter'],
      [{}, 'unlisted'],
    ]);
  });

  test('no words are lost from links, tables, content boxes, tracked changes and line breaks', async () => {
    const { lines, leftOut } = await read(
      p(`<w:hyperlink>${r('link', '<w:rStyle w:val="Link"/>')}</w:hyperlink><w:ins>${r(' added')}</w:ins><w:del><w:r><w:delText>gone</w:delText></w:r></w:del>${r('hidden', '<w:vanish/>')}`) +
        `<w:tbl><w:tr><w:tc>${p(r('A'))}</w:tc><w:tc>${p(r('B'))}</w:tc></w:tr></w:tbl>` +
        `<w:sdt><w:sdtContent>${p(r('boxed'))}</w:sdtContent></w:sdt>` +
        p('<w:r><w:t>one</w:t><w:br/><w:t>two</w:t><w:tab/><w:t>&lt;3 &amp; caf&#233;</w:t></w:r>'),
    );
    assert.deepEqual(lines.map(([, ...texts]) => texts.map((text) => (Array.isArray(text) ? text[0] : text)).join('')), ['link added', 'A', 'B', 'boxed', 'one', 'two\t<3 & café']);
    assert.deepEqual(lines[0][1], ['link', 'underline', 'color #0563c1']);
    assert.deepEqual(leftOut, [{ what: 'table', count: 1 }]);
  });

  test('what cannot be shown is counted', async () => {
    const { leftOut } = await read(p('<w:r><w:drawing/></w:r><w:r><w:drawing/></w:r><w:r><w:footnoteReference/></w:r><m:oMath/>') + p(''), {
      'word/header1.xml': '<w:hdr><w:t>Name</w:t></w:hdr>',
      'word/footer1.xml': '<w:ftr/>',
    });
    assert.deepEqual(leftOut, [{ what: 'picture', count: 2 }, { what: 'footnote', count: 1 }, { what: 'equation', count: 1 }, { what: 'header or footer', count: 1 }]);
  });

  test('styles based on each other, odd fonts and an empty file still open', async () => {
    const loop = '<w:style w:type="paragraph" w:styleId="A"><w:basedOn w:val="B"/></w:style><w:style w:type="paragraph" w:styleId="B"><w:basedOn w:val="A"/></w:style>';
    assert.deepEqual((await read(p(r('x', '<w:rFonts w:ascii="a&quot;}body{"/>'), '<w:pStyle w:val="A"/>'), { styles: loop })).lines, [[{}, 'x']]);
    assert.deepEqual((await read('')).lines, [[{}]]);
  });

  for (const [label, buffer] of [
    ['not a zip', Buffer.from('hello')],
    ['a zip that is not Word', packDocx({ 'a.txt': 'hello' })],
    ['a cut-off file', wordFile(p(r('x'))).subarray(0, -40)],
    ['broken XML', wordFile('<w:p><w:r></w:p>')],
  ]) {
    test(`${label} is refused with a clear message`, () => assert.rejects(readWordFile(buffer), { status: 422, message: /Word file/ }));
  }
});
