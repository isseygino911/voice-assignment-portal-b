import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { EditorState } from 'prosemirror-state';
import { Transform } from 'prosemirror-transform';
import { cleanCopy, onlySuggests, reviewRounds } from '../review.js';
import { schema } from '../schema.js';
import { interceptEdit, resolveSuggestions } from '../suggestions.js';

const A = 1;
const B = 2;
const STUDENT = 3;

const paragraph = (text, attrs) => schema.node('paragraph', attrs, schema.text(text));
const start = schema.node('doc', null, [paragraph('Hello world')]);
const change = (doc, userId, build, suggesting = true) => {
  const state = EditorState.create({ doc });
  return interceptEdit(build(state.tr), state, { userId, suggesting });
};
const edit = (...args) => change(...args).doc;
const passes = (tr, userId) => onlySuggests(tr.before, tr.doc, tr.steps, userId);
const withdraw = (doc) => resolveSuggestions(new Transform(doc), () => true, false);

const changes = [
  ['an insertion', (tr) => tr.insertText(' big', 6), [paragraph('Hello big world')]],
  ['a replacement', (tr) => tr.insertText('there', 7, 12), [paragraph('Hello there')]],
  ['a heading change', (tr) => tr.setNodeAttribute(0, 'style', 'h2'), [paragraph('Hello world', { style: 'h2' })]],
  ['a paragraph split', (tr) => tr.split(6), [paragraph('Hello'), paragraph(' world')]],
  ['bold', (tr) => tr.addMark(1, 12, schema.mark('bold')), [schema.node('paragraph', null, schema.text('Hello world', [schema.mark('bold')]))]],
];

describe('onlySuggests', () => {
  for (const [label, build] of changes) {
    test(`${label} passes as a suggestion, not as a direct edit`, () => {
      const suggested = change(start, A, build);
      assert.equal(passes(suggested, A), true);
      assert.equal(passes(withdraw(suggested.doc), A), true, 'withdrawing it');
      assert.equal(passes(change(start, A, build, false), A), false);
    });
  }

  test("adding or removing someone else's suggestion fails", () => {
    const theirs = change(start, B, (tr) => tr.insertText(' big', 6));
    assert.equal(passes(theirs, A), false);
    assert.equal(passes(withdraw(theirs.doc), A), false);
  });
});

describe('cleanCopy', () => {
  for (const [label, build, expected] of changes) {
    test(`applies the author's ${label} and leaves it out for anyone else`, () => {
      const doc = edit(start, A, build);
      assert.deepEqual(cleanCopy(doc, A).toJSON(), schema.node('doc', null, expected).toJSON());
      assert.deepEqual(cleanCopy(doc, B).toJSON(), start.toJSON());
      assert.deepEqual(cleanCopy(doc).toJSON(), start.toJSON());
    });
  }
});

describe('reviewRounds', () => {
  const row = (version, userId, type, ...authors) => ({
    version,
    userId,
    createdAt: new Date(version),
    action: type ? { type, ids: authors.map((author) => `${author}-abcdefgh`) } : null,
  });
  const rounds = (rows) => reviewRounds(rows, (userId) => userId !== STUDENT).map(({ kind, version, userId }) => [kind, version, userId]);

  test('a round grows until someone else settles it, and decisions share a copy until a reviewer suggests', () => {
    const rows = [
      row(1, A),
      row(2, A),
      row(3, B),
      row(4, STUDENT, 'accept', A),
      row(5, STUDENT, 'accept', B),
      row(6, A),
      row(7, STUDENT, 'reject', A),
      row(8, A),
    ];
    assert.deepEqual(rounds(rows), [
      ['suggested', 2, A],
      ['suggested', 3, B],
      ['accepted', 5, STUDENT],
      ['suggested', 6, A],
      ['accepted', 7, STUDENT],
      ['suggested', 8, A],
    ]);
    assert.deepEqual(reviewRounds(rows.slice(0, 1), () => true)[0].at, rows[0].createdAt);
  });

  test("withdrawing extends the reviewer's own round", () => {
    assert.deepEqual(rounds([row(1, A), row(2, A, 'reject', A)]), [['suggested', 2, A]]);
  });

  test("a reviewer's decision on a student's suggestion makes a round", () => {
    for (const type of ['accept', 'reject']) assert.deepEqual(rounds([row(1, STUDENT), row(2, A, type, STUDENT)]), [['accepted', 2, A]]);
  });

  test("a student's suggestions and accepting them make no rounds", () => {
    assert.deepEqual(rounds([row(1, STUDENT), row(2, STUDENT, 'accept', STUDENT)]), []);
  });
});
