import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { EditorState } from 'prosemirror-state';
import { Transform } from 'prosemirror-transform';
import { diffVersions, groupVersions } from '../history.js';
import { schema } from '../schema.js';
import { interceptEdit, resolveSuggestions } from '../suggestions.js';

const A = 1;
const B = 2;

const start = schema.node('doc', null, [schema.node('paragraph', null, schema.text('Hello world'))]);

const createLog = () => {
  let doc = start;
  const rows = [];
  const push = (userId, tr, action = null) => {
    for (const step of tr.steps) rows.push({ version: rows.length + 1, userId, action, step: step.toJSON() });
    doc = tr.doc;
  };
  const edit = (userId, suggesting, build) => {
    const state = EditorState.create({ doc });
    push(userId, interceptEdit(build(state.tr), state, { userId, suggesting }));
  };
  return {
    rows,
    doc: () => doc,
    type: (userId, build) => edit(userId, false, build),
    suggest: (userId, build) => edit(userId, true, build),
    resolve: (userId, accept) => push(userId, resolveSuggestions(new Transform(doc), () => true, accept), { type: accept ? 'accept' : 'reject', ids: idsIn(doc) }),
  };
};

const idsIn = (doc) => {
  const ids = new Set();
  doc.descendants((node) => node.marks.forEach((mark) => mark.attrs.id && ids.add(mark.attrs.id)));
  return [...ids];
};

// Runs of the single paragraph, without the keys that are undefined (the server drops them too).
const runs = (from, rows) => JSON.parse(JSON.stringify(diffVersions(from, rows)[0].runs));
const plain = (text) => ({ formats: [], text });

describe('diffVersions', () => {
  test('accepted added text is by the suggester and accepted by the accepter', () => {
    const log = createLog();
    log.suggest(A, (tr) => tr.insertText(' big', 6));
    const suggested = log.doc();
    const before = log.rows.length;
    log.resolve(B, true);
    const expected = [plain('Hello'), { formats: [], change: 'add', by: A, acceptedBy: B, text: ' big' }, plain(' world')];
    assert.deepEqual(runs(start, log.rows), expected);
    assert.deepEqual(runs(suggested, log.rows.slice(before)), expected, 'compared with the pending version');
  });

  test('accepted removed text is by the suggester and accepted by the accepter', () => {
    const log = createLog();
    log.suggest(A, (tr) => tr.delete(6, 12));
    const suggested = log.doc();
    const before = log.rows.length;
    log.resolve(B, true);
    const expected = [plain('Hello'), { formats: [], change: 'del', by: A, acceptedBy: B, text: ' world' }];
    assert.deepEqual(runs(start, log.rows), expected);
    assert.deepEqual(runs(suggested, log.rows.slice(before)), expected, 'compared with the pending version');
  });

  test('pending suggestions are shown as pending, not as changes to the document', () => {
    const log = createLog();
    log.suggest(A, (tr) => tr.insertText('there', 7, 12));
    assert.deepEqual(runs(start, log.rows), [
      plain('Hello '),
      { formats: [], change: 'pending-del', by: A, text: 'world' },
      { formats: [], change: 'pending-add', by: A, text: 'there' },
    ]);
  });

  test('text typed directly inside someone else\'s pending suggestion is the typist\'s own', () => {
    const log = createLog();
    log.suggest(A, (tr) => tr.insertText(' bg', 6));
    log.type(B, (tr) => tr.insertText('i', 8));
    const pending = (by, text) => ({ formats: [], change: 'pending-add', by, text });
    assert.deepEqual(runs(start, log.rows), [plain('Hello'), pending(A, ' b'), { formats: [], change: 'add', by: B, text: 'i' }, pending(A, 'g'), plain(' world')]);
  });

  test('a rejected suggestion leaves no trace in the diff', () => {
    const log = createLog();
    log.suggest(A, (tr) => tr.insertText('there', 7, 12));
    log.resolve(B, false);
    assert.deepEqual(runs(start, log.rows), [plain('Hello world')]);
  });

  test('direct edits name the editor and no accepter', () => {
    const log = createLog();
    log.type(B, (tr) => tr.insertText('!', 12));
    log.type(A, (tr) => tr.delete(1, 7));
    assert.deepEqual(runs(start, log.rows), [
      { formats: [], change: 'del', by: A, text: 'Hello ' },
      plain('world'),
      { formats: [], change: 'add', by: B, text: '!' },
    ]);
  });

  test('an accepted format change is credited to both people', () => {
    const log = createLog();
    log.suggest(A, (tr) => tr.addMark(1, 6, schema.mark('bold')));
    log.resolve(B, true);
    assert.deepEqual(runs(start, log.rows), [{ formats: ['bold'], change: 'format', by: A, acceptedBy: B, text: 'Hello' }, plain(' world')]);
  });
});

describe('groupVersions', () => {
  const SECOND = 1000;
  const MINUTE = 60 * SECOND;
  const rowsOf = (...items) =>
    items.map(([userId, at, action = null], index) => ({ version: index + 1, userId, action, createdAt: new Date(at) }));
  const spans = (versions) => versions.map(({ fromVersion, version }) => [fromVersion, version]);
  const rows = rowsOf([A, 0], [A, 30 * SECOND], [A, 5 * MINUTE], [B, 5 * MINUTE + SECOND], [B, 20 * MINUTE]);

  test('versions split on a long gap, details on a short gap or a new editor, newest first', () => {
    const versions = groupVersions(rows);
    assert.deepEqual(spans(versions), [
      [4, 5],
      [0, 4],
    ]);
    assert.deepEqual(versions[1].editors, [A, B]);
    assert.deepEqual(spans(versions[1].details), [
      [3, 4],
      [2, 3],
      [0, 2],
    ]);
  });

  test('a named version ends its group', () => {
    const versions = groupVersions(rows, new Map([[2, 'Draft']]));
    assert.deepEqual(spans(versions), [
      [4, 5],
      [2, 4],
      [0, 2],
    ]);
    assert.deepEqual(
      versions.map((version) => version.name),
      [null, null, 'Draft'],
    );
  });

  test('a restore is its own version and records what it restored', () => {
    const restore = { type: 'restore', version: 7, batch: 'one' };
    const versions = groupVersions(rowsOf([A, 0], [A, 1, restore], [A, 2, restore], [A, 3]));
    assert.deepEqual(spans(versions), [
      [3, 4],
      [1, 3],
      [0, 1],
    ]);
    assert.deepEqual(
      versions.map((version) => version.restoredFrom),
      [undefined, 7, undefined],
    );
  });
});
