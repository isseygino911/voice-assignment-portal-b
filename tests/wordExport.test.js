import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { FORMATS, schema, valueOf } from 'shared/schema.js';
import { LIST_GAP, themeOf } from 'shared/theme.js';
import { CONTENT_TYPE, openDocx } from '../src/lib/docx.js';
import { writeWordFile } from '../src/services/wordExport.js';
import { readWordFile } from '../src/services/wordImport.js';
import { docOf, p, setupSuite } from './helpers.js';

const ctx = setupSuite();

// How every paragraph and piece of text looks, wherever that comes from: its own attributes and marks, or the theme.
const looks = (doc) => {
  const theme = themeOf(doc.attrs.theme);
  return doc.content.content.map((node, index) => {
    const { style, list, indent, align, line, before, after, first } = node.attrs;
    const usual = theme[style];
    const isInside = !doc.attrs.theme && list && index + 1 < doc.childCount && doc.child(index + 1).attrs.list;
    return {
      style,
      list,
      indent,
      align: align ?? usual.align ?? 'left',
      line: line ?? usual.line,
      before: before ?? usual.before,
      after: after ?? (isInside ? LIST_GAP : usual.after),
      first: list ? 0 : first ?? usual.first ?? 0,
      texts: node.content.content.map(({ text, marks }) => ({
        text,
        formats: FORMATS.filter((name) => usual[name] || marks.some((mark) => mark.type.name === name)),
        ...Object.fromEntries(['font', 'size', 'color', 'highlight'].map((name) => [name, valueOf(marks, name) ?? usual[name] ?? null])),
      })),
    };
  });
};

const marked = (text, name, value) => schema.text(text, [schema.mark(name, value === undefined ? null : { value })]);
const paragraphs = [
  p('My title', { style: 'title' }),
  p('Heading one', { style: 'h1' }),
  p('Heading two', { style: 'h2' }),
  p('Heading three', { style: 'h3' }),
  schema.node('paragraph', null, [
    schema.text(' & < > "double" \'single\' &amp;\ttab\t中文 😀 '),
    ...FORMATS.map((name) => marked(name, name)),
    marked('colour', 'color', '#ff0000'),
    marked('highlight', 'highlight', '#ffff00'),
    marked('font', 'font', 'Georgia'),
    marked('size', 'size', 14.5),
  ]),
  p('set by hand', { align: 'justify', indent: 2, first: 18, before: 6, after: 3, line: 2 }),
  p('hanging', { align: 'right', first: -18 }),
  p(''),
  p('dot', { list: 'bullet' }),
  p('nested dot', { list: 'bullet', indent: 1 }),
  p('one', { list: 'ordered' }),
  p('two', { list: 'ordered' }),
  p('after the list'),
];

const BODY = { font: 'Arial', size: 11, color: '#222222', bold: false, italic: false, align: 'left', line: 1.5, before: 0, after: 6, first: 0 };
const OWN_THEME = { normal: BODY, h1: { ...BODY, size: 20, color: '#1f3a4d', bold: true, align: 'center', before: 12, rule: '#4f81bd' } };

describe('writing a Word file', () => {
  for (const [label, theme] of [
    ['no theme', null],
    ['its own theme', OWN_THEME],
  ]) {
    test(`a document with ${label} reads back looking the same`, async () => {
      const doc = schema.node('doc', { theme }, paragraphs);
      const { content, leftOut } = await readWordFile(writeWordFile(doc));
      const read = schema.nodeFromJSON(content);
      assert.deepEqual(looks(read), looks(doc));
      assert.equal(read.attrs.theme.h1.rule, theme?.h1.rule);
      assert.deepEqual(leftOut, []);
    });
  }

  test('numbering starts again after an ordinary paragraph', async () => {
    const item = (text) => p(text, { list: 'ordered' });
    const file = writeWordFile(docOf(item('one'), item('two'), 'between', item('one again')));
    const xml = await openDocx(file).read('word/document.xml');
    const [first, second, third] = [...xml.matchAll(/<w:numId w:val="(\d+)"\/>/g)].map(([, id]) => id);
    assert.equal(second, first);
    assert.notEqual(third, first);
  });

  test('characters XML cannot hold are left out', async () => {
    const xml = await openDocx(writeWordFile(docOf('a\u0000b\u0001c\u000bd\ufffee\uffff'))).read('word/document.xml');
    assert.match(xml, />abcde</);
  });
});

describe('exporting a document', () => {
  const exportAs = (user, id) => ctx.request(user, 'POST', `/api/documents/${id}/export`);
  const textFor = async (user, id) => {
    const res = await exportAs(user, id);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), CONTENT_TYPE);
    const { content } = await readWordFile(Buffer.from(await res.arrayBuffer()));
    return content.content[0].content.map(({ text }) => text).join('');
  };
  const suggested = async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.tara, id, (tr) => tr.insertText(' big', 6));
    await ctx.suggest(ctx.alex, id, (tr) => tr.delete(10, 16));
    await ctx.suggest(ctx.ada, id, (tr) => tr.insertText('Oh. ', 1));
    return id;
  };

  test('undecided suggestions are in it for the teacher and admin, not for the student', async () => {
    const id = await suggested();
    assert.equal(await textFor(ctx.ada, id), 'Hello world');
    for (const user of [ctx.tara, ctx.alex]) assert.equal(await textFor(user, id), 'Oh. Hello big');
  });

  for (const [label, accept, text] of [
    ['accepted suggestions are in it for everyone', true, 'Oh. Hello big'],
    ['rejected suggestions are in it for nobody', false, 'Hello world'],
  ]) {
    test(label, async () => {
      const id = await suggested();
      assert.equal((await ctx.resolve(ctx.ada, id, 'all', accept)).status, 200);
      for (const user of [ctx.ada, ctx.tara, ctx.alex]) assert.equal(await textFor(user, id), text);
    });
  }

  test("is logged, and another student gets 404 for someone else's document", async () => {
    const id = await ctx.makeDoc('Hello world');
    assert.equal((await exportAs(ctx.ben, id)).status, 404);
    await textFor(ctx.tara, id);
    assert.deepEqual(
      await ctx.rows("SELECT user_id AS user, about_id AS about, document_id AS document FROM activity_log WHERE action = 'document.exported'"),
      [{ user: ctx.tara, about: ctx.ada, document: id }],
    );
  });
});
