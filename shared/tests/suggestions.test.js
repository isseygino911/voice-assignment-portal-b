import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Fragment, Slice } from 'prosemirror-model';
import { EditorState } from 'prosemirror-state';
import { Transform } from 'prosemirror-transform';
import { authorOf, schema } from '../schema.js';
import { interceptEdit, listSuggestions, resolveSuggestions } from '../suggestions.js';

const A = 1;
const B = 2;

const docOf = (text) => schema.node('doc', null, [schema.node('paragraph', null, schema.text(text))]);
const edit = (doc, userId, build, suggesting = true) => {
  const state = EditorState.create({ doc });
  return interceptEdit(build(state.tr), state, { userId, suggesting }).doc;
};
const resolveBy = (doc, author, accept) => resolveSuggestions(new Transform(doc), (id) => authorOf(id) === author, accept).doc;
const cards = (doc) => listSuggestions(doc).map(({ author, inserted, deleted }) => ({ author, inserted, deleted }));

describe('suggesting', () => {
  test('typing on beside your own suggestion keeps one card', () => {
    let doc = edit(docOf('Hello world'), A, (tr) => tr.insertText('a', 6));
    doc = edit(doc, A, (tr) => tr.insertText('b', 7));
    assert.deepEqual(cards(doc), [{ author: A, inserted: 'ab', deleted: '' }]);
  });

  test('deleting your own suggested text removes it outright', () => {
    let doc = edit(docOf('Hello world'), A, (tr) => tr.insertText(' big', 6));
    doc = edit(doc, A, (tr) => tr.delete(6, 10));
    assert.deepEqual(doc.toJSON(), docOf('Hello world').toJSON());
  });

  test('typing directly inside struck text does not come out struck', () => {
    let doc = edit(docOf('Hello world'), A, (tr) => tr.delete(6, 12));
    doc = edit(doc, B, (tr) => tr.insertText('X', 9), false);
    assert.equal(doc.nodeAt(9).text, 'X');
    assert.deepEqual(doc.nodeAt(9).marks, []);
  });
});

describe("typing inside someone else's suggestion", () => {
  const inserted = edit(docOf('Hello world'), A, (tr) => tr.insertText(' big brave', 6));

  test('direct typing is ordinary text that survives a reject', () => {
    const doc = edit(inserted, B, (tr) => tr.insertText('X', 10), false);
    assert.deepEqual(cards(doc), [{ author: A, inserted: ' big …  brave', deleted: '' }]);
    assert.equal(resolveBy(doc, A, false).textContent, 'HelloX world');
  });

  test('suggested typing gets a card of its own', () => {
    const doc = edit(inserted, B, (tr) => tr.insertText('X', 10));
    assert.deepEqual(cards(doc), [
      { author: A, inserted: ' big brave', deleted: '' },
      { author: B, inserted: 'X', deleted: '' },
    ]);
    assert.equal(resolveBy(doc, A, false).textContent, 'HelloX world');
  });
});

describe('pasting several paragraphs in Suggesting mode', () => {
  const plain = (text) => schema.node('paragraph', null, schema.text(text));
  const pasted = new Slice(Fragment.from([plain('x'), plain('y')]), 1, 1);

  for (const [name, attrs] of [
    ['heading', { style: 'h1' }],
    ['list item', { list: 'bullet', indent: 1 }],
  ]) {
    test(`leaves the ${name} it lands in alone, and rejecting restores it`, () => {
      const start = schema.node('doc', null, [schema.node('paragraph', attrs, schema.text('Title'))]);
      for (const at of [1, 3]) {
        const doc = edit(start, A, (tr) => tr.replace(at, at, pasted));
        assert.deepEqual(doc.lastChild.attrs, start.firstChild.attrs);
        assert.deepEqual(resolveBy(doc, A, false).toJSON(), start.toJSON());
      }
    });
  }
});

describe("B suggests deleting part of A's suggested text", () => {
  const inserted = edit(docOf('Hello world'), A, (tr) => tr.insertText(' big brave', 6));
  const both = edit(inserted, B, (tr) => tr.delete(10, 16));

  test('neither suggestion erases the other before it is resolved', () => {
    assert.equal(both.textContent, 'Hello big brave world');
    assert.deepEqual(cards(both), [
      { author: A, inserted: ' big brave', deleted: '' },
      { author: B, inserted: '', deleted: ' brave' },
    ]);
  });

  const expected = (acceptA, acceptB) => {
    if (!acceptA) return 'Hello world';
    return acceptB ? 'Hello big world' : 'Hello big brave world';
  };

  for (const acceptA of [true, false]) {
    for (const acceptB of [true, false]) {
      for (const order of [
        [A, B],
        [B, A],
      ]) {
        const decisions = { [A]: acceptA, [B]: acceptB };
        const label = order.map((user) => `${decisions[user] ? 'accept' : 'reject'} ${user === A ? 'A' : 'B'}`).join(', then ');
        test(label, () => {
          const [first, second] = order;
          const half = resolveBy(both, first, decisions[first]);
          // Only rejecting A takes B's card with it, because the text B wanted gone no longer exists.
          const gone = first === A && !acceptA;
          assert.deepEqual(
            listSuggestions(half).map((item) => item.author),
            gone ? [] : [second],
          );
          const done = resolveBy(half, second, decisions[second]);
          assert.equal(done.textContent, expected(acceptA, acceptB));
          assert.deepEqual(listSuggestions(done), []);
        });
      }
    }
  }
});
