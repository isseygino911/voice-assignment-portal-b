import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { schema } from 'shared/schema.js';
import { EditorState } from 'prosemirror-state';
import { interceptEdit, listSuggestions } from 'shared/suggestions.js';
import { p, setupSuite } from './helpers.js';

const ctx = setupSuite();

const bold = [schema.mark('bold')];
const atEnd = (text) => (tr) => tr.insertText(text, tr.doc.content.size - 1);
const textStep = (pos, text) => ({ stepType: 'replace', from: pos, to: pos, slice: { content: [{ type: 'text', text }] } });
const stepCount = async (id) => (await ctx.rows('SELECT COUNT(*) AS total FROM document_steps WHERE document_id = ?', [id]))[0].total;
const history = async (id) => (await ctx.call(ctx.ada, 'GET', `/${id}/history`)).body.versions;
const diff = async (id, from, to) => {
  const res = await ctx.call(ctx.ada, 'GET', `/${id}/history/diff?from=${from}&to=${to}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.paragraphs;
};
const restore = (id, version, user = ctx.ada) => ctx.call(user, 'POST', `/${id}/history/${version}/restore`);

describe('edit log', () => {
  test('an append returns the new version and stores the edit', async () => {
    const id = await ctx.makeDoc('Hello world');
    const res = await ctx.append(ctx.ada, id, 0, [textStep(12, '!')]);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { version: 1 });
    await ctx.assertDoc(id, 'Hello world!');
    const log = await ctx.call(ctx.tara, 'GET', `/${id}/steps?since=0`);
    assert.equal(log.body.steps.length, 1);
  });

  test('a stale version gets 409 and changes nothing', async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.append(ctx.ada, id, 0, [textStep(12, '!')]);
    const res = await ctx.append(ctx.tara, id, 0, [textStep(1, 'X')]);
    assert.equal(res.status, 409);
    assert.equal(res.body.version, 1);
    await ctx.assertDoc(id, 'Hello world!');
    assert.equal(await stepCount(id), 1);
  });

  for (const [label, step] of [
    ['a malformed step', { stepType: 'nonsense' }],
    ['a step that does not apply', textStep(500, 'X')],
    ['an invalid attribute', { stepType: 'attr', pos: 0, attr: 'style', value: 'h9' }],
    ['an invalid suggestion id', { stepType: 'addMark', from: 1, to: 3, mark: { type: 'insertion', attrs: { id: 'nope' } } }],
    ['a suggestion id too long to store', { stepType: 'addMark', from: 1, to: 3, mark: { type: 'insertion', attrs: { id: `${'0'.repeat(40)}1-abcdefgh` } } }],
  ]) {
    test(`${label} gets 422 and changes nothing, even after a good step`, async () => {
      const id = await ctx.makeDoc('Hello world');
      const res = await ctx.append(ctx.ada, id, 0, [textStep(12, '!'), step]);
      assert.equal(res.status, 422, JSON.stringify(res.body));
      await ctx.assertDoc(id, 'Hello world');
      assert.equal((await ctx.load(id)).version, 0);
      assert.equal(await stepCount(id), 0);
    });
  }

  test('of two appends at the same version exactly one succeeds', async () => {
    const id = await ctx.makeDoc('Hello world');
    const results = await Promise.all([ctx.append(ctx.ada, id, 0, [textStep(1, 'A')]), ctx.append(ctx.ada, id, 0, [textStep(1, 'B')])]);
    assert.deepEqual(results.map((res) => res.status).sort(), [200, 409]);
    assert.equal((await ctx.load(id)).version, 1);
    assert.equal(await stepCount(id), 1);
  });

  test('the stored author is the requesting user, whatever the body claims', async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.append(ctx.ada, id, 0, [textStep(1, 'A')], { userId: ctx.tara, user_id: ctx.tara });
    const [row] = await ctx.rows('SELECT user_id FROM document_steps WHERE document_id = ?', [id]);
    assert.equal(row.user_id, ctx.ada);
  });

  test("a new suggestion id carrying another user's number is refused", async () => {
    const id = await ctx.makeDoc('Hello world');
    const step = { stepType: 'addMark', from: 1, to: 6, mark: { type: 'deletion', attrs: { id: `${ctx.tara}-abcdefgh` } } };
    const res = await ctx.append(ctx.ada, id, 0, [step]);
    assert.equal(res.status, 422);
    await ctx.assertDoc(id, 'Hello world');
    assert.deepEqual(await ctx.rows('SELECT id FROM suggestions'), []);
  });

  test("another user's suggestion id is taken off words that user never suggested", async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.tara, id, (tr) => tr.insertText(' big', 6));
    const [taras] = await ctx.suggestionIds(id);
    const mark = { type: 'insertion', attrs: { id: taras } };
    const forged = { stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'text', text: 'FORGED', marks: [mark] }] } };
    const spread = { stepType: 'addMark', from: 1, to: 7, mark };
    // The second step must not count the first as proof, nor may a later request.
    for (const steps of [[forged, spread], [spread]]) {
      const { version } = await ctx.load(id);
      assert.equal((await ctx.append(ctx.ada, id, version, steps)).status, 200);
      const { doc } = await ctx.load(id);
      assert.deepEqual(listSuggestions(doc).map(({ inserted }) => inserted), [' big']);
      assert.ok(doc.textContent.startsWith('FORGED'));
    }
  });

  test("undoing the removal of someone's suggested text brings their suggestion back", async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.tara, id, (tr) => tr.insertText(' big', 6));
    const before = (await ctx.load(id)).doc;
    await ctx.edit(ctx.ada, id, (tr) => tr.delete(6, 10));
    const { version } = await ctx.load(id);
    const undo = { stepType: 'replace', from: 6, to: 6, slice: before.slice(6, 10).toJSON() };
    assert.equal((await ctx.append(ctx.ada, id, version, [undo])).status, 200);
    assert.deepEqual((await ctx.load(id)).doc.toJSON(), before.toJSON());
  });

  test('positions that are not whole numbers are refused', async () => {
    const id = await ctx.makeDoc('Hello world');
    const bad = { stepType: 'addMark', from: 1.5, to: 4, mark: { type: 'bold' } };
    for (const step of [bad, { stepType: 'markSet', steps: [bad] }]) assert.equal((await ctx.append(ctx.ada, id, 0, [step])).status, 422);
    await ctx.assertDoc(id, 'Hello world');
  });

  test("an edit sent under another user's client id is refused", async () => {
    const id = await ctx.makeDoc('Hello world');
    for (const clientId of [`${ctx.tara}-client`, 'client', `${ctx.ada}`]) {
      assert.equal((await ctx.append(ctx.ada, id, 0, [textStep(1, 'X')], { clientId })).status, 400);
    }
    await ctx.assertDoc(id, 'Hello world');
  });

  test('people who are not signed in or not approved get nothing', async () => {
    const id = await ctx.makeDoc('Hello world');
    for (const [user, status] of [['session=made-up', 401], [undefined, 401], [ctx.pending, 403]]) {
      assert.equal((await ctx.call(user, 'GET', `/${id}`)).status, status);
      assert.equal((await ctx.append(user, id, 0, [textStep(1, 'X')])).status, status);
    }
    await ctx.assertDoc(id, 'Hello world');
  });

  test('an unknown document or version is 404, and a backwards diff is 400', async () => {
    assert.equal((await ctx.call(ctx.ada, 'GET', '/999999')).status, 404);
    assert.equal((await ctx.append(ctx.ada, 999999, 0, [textStep(1, 'X')])).status, 404);
    assert.equal((await ctx.resolve(ctx.ada, 999999, 'all', true)).status, 404);
    assert.equal((await ctx.call(ctx.ada, 'GET', '/999999/history')).status, 404);
    const id = await ctx.makeDoc('Hello world');
    assert.equal((await restore(id, 5)).status, 404);
    assert.equal((await ctx.call(ctx.ada, 'GET', `/${id}/history/diff?from=1&to=0`)).status, 400);
  });
});

describe('resolve', () => {
  const start = ['Hello world'];
  const cases = [
    { label: 'insertion', build: (tr) => tr.insertText(' big', 6), accepted: ['Hello big world'] },
    { label: 'deletion', build: (tr) => tr.delete(6, 12), accepted: ['Hello'] },
    { label: 'replacement', build: (tr) => tr.insertText('there', 7, 12), accepted: ['Hello there'] },
    {
      label: 'bold',
      build: (tr) => tr.addMark(1, 6, schema.mark('bold')),
      accepted: [schema.node('paragraph', null, [schema.text('Hello', bold), schema.text(' world')])],
    },
    { label: 'heading change', build: (tr) => tr.setNodeAttribute(0, 'style', 'h2'), accepted: [p('Hello world', { style: 'h2' })] },
    { label: 'paragraph split', build: (tr) => tr.split(6), accepted: ['Hello', ' world'] },
  ];

  test('a resolved suggestion stays listed with who made it and who settled it', async () => {
    const id = await ctx.makeDoc(...start);
    await ctx.suggest(ctx.tara, id, (tr) => tr.insertText('there', 7, 12));
    const [suggestion] = await ctx.suggestionIds(id);
    assert.equal((await ctx.call(ctx.ada, 'GET', `/${id}/suggestions`)).body.suggestions[0].accepted, null);
    await ctx.resolve(ctx.ada, id, [suggestion], true);
    const [{ resolvedAt, sharedAt, ...item }] = (await ctx.call(ctx.ada, 'GET', `/${id}/suggestions`)).body.suggestions;
    assert.ok(resolvedAt && sharedAt);
    assert.deepEqual(item, { id: suggestion, author: ctx.tara, version: 1, accepted: true, isMixed: false, resolvedBy: ctx.ada, inserted: 'there', deleted: 'world', formats: [] });
  });

  for (const { label, build, accepted } of cases) {
    for (const accept of [true, false]) {
      test(`${accept ? 'accepting' : 'rejecting'} a suggested ${label}`, async () => {
        const id = await ctx.makeDoc(...start);
        await ctx.suggest(ctx.tara, id, build);
        const ids = await ctx.suggestionIds(id);
        assert.equal(ids.length, 1);

        const res = await ctx.resolve(ctx.ada, id, ids, accept);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        await ctx.assertDoc(id, ...(accept ? accepted : start));

        const [row] = await ctx.rows('SELECT user_id, action FROM document_steps WHERE document_id = ? AND version = ?', [id, res.body.version]);
        assert.equal(row.user_id, ctx.ada);
        assert.deepEqual(row.action, { type: accept ? 'accept' : 'reject', ids });
      });
    }
  }

  test('suggestions shared together are one numbered version, settled one by one or as a whole', async () => {
    const id = await ctx.makeDoc('Hello world');
    const share = async (user, versionId, ...builds) => {
      const { version, doc } = await ctx.load(id);
      let state = EditorState.create({ doc });
      const steps = [];
      for (const build of builds) {
        const tr = interceptEdit(build(state.tr), state, { userId: user, suggesting: true, versionId });
        steps.push(...tr.steps.map((step) => step.toJSON()));
        state = state.apply(tr);
      }
      assert.equal((await ctx.append(user, id, version, steps)).status, 200);
    };
    const versions = async () => Object.fromEntries((await ctx.call(ctx.ada, 'GET', `/${id}/suggestions`)).body.suggestions.map((item) => [item.id, item.version]));
    await share(ctx.tara, `${ctx.tara}-aaaaaaaa`, (tr) => tr.insertText('Oh. ', 1), atEnd('!'));
    await share(ctx.alex, `${ctx.alex}-bbbbbbbb`, atEnd('?'));
    const pending = await ctx.suggestionIds(id);
    const numbers = await versions();
    assert.deepEqual(pending.map((item) => numbers[item]), [1, 1, 2]);

    assert.equal((await ctx.resolve(ctx.ada, id, [pending[0]], false)).status, 200);
    assert.deepEqual(await ctx.suggestionIds(id), pending.slice(1));
    assert.equal((await ctx.resolve(ctx.ada, id, pending.slice(1), true)).status, 200);
    await ctx.assertDoc(id, 'Hello world!?');
  });

  test('resolving the same suggestion twice gets 409 and adds nothing', async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.tara, id, (tr) => tr.delete(6, 12));
    const ids = await ctx.suggestionIds(id);
    const first = await ctx.resolve(ctx.ada, id, ids, true);
    assert.equal((await ctx.resolve(ctx.ada, id, ids, false)).status, 409);
    assert.equal((await ctx.load(id)).version, first.body.version);
  });

  test('"all" resolves every suggestion from everyone', async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.tara, id, (tr) => tr.insertText(' big', 6));
    await ctx.suggest(ctx.alex, id, atEnd('!'));
    assert.equal((await ctx.resolve(ctx.ada, id, 'all', true)).status, 200);
    await ctx.assertDoc(id, 'Hello big world!');
    assert.deepEqual(await ctx.suggestionIds(id), []);
  });

  test('two tabs resolving at once get one success and one 409', async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.tara, id, (tr) => tr.insertText(' big', 6));
    const ids = await ctx.suggestionIds(id);
    const results = await Promise.all([ctx.resolve(ctx.ada, id, ids, true), ctx.resolve(ctx.ada, id, ids, true)]);
    assert.deepEqual(results.map((res) => res.status).sort(), [200, 409]);
    await ctx.assertDoc(id, 'Hello big world');
  });

  test('a resolve without a true or false decision is 400', async () => {
    const id = await ctx.makeDoc('Hello world');
    assert.equal((await ctx.resolve(ctx.ada, id, 'all', 'yes')).status, 400);
    assert.equal((await ctx.resolve(ctx.ada, id, [], true)).status, 400);
  });
});

describe('history', () => {
  test('an accepted suggestion is credited to the suggester and the accepter', async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.tara, id, (tr) => tr.insertText(' big', 6));
    const { body } = await ctx.resolve(ctx.ada, id, 'all', true);
    const [paragraph] = await diff(id, 0, body.version);
    assert.deepEqual(paragraph.runs, [
      { formats: [], text: 'Hello' },
      { formats: [], change: 'add', by: ctx.tara, acceptedBy: ctx.ada, text: ' big' },
      { formats: [], text: ' world' },
    ]);
  });

  test('restore adds a version on top and keeps the earlier ones reachable', async () => {
    const id = await ctx.makeDoc('Hello world');
    const good = await ctx.edit(ctx.ada, id, atEnd('!'));
    const head = await ctx.edit(ctx.ada, id, (tr) => tr.delete(1, 7));

    const res = await restore(id, good, ctx.ada);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(res.body.version > head);
    await ctx.assertDoc(id, 'Hello world!');

    const versions = await history(id);
    assert.equal(versions[0].restoredFrom, good);
    assert.deepEqual(versions[0].editors, [ctx.ada]);
    assert.ok(versions.some((version) => version.version === head), 'the state before the restore is not listed');
    assert.equal((await restore(id, head)).status, 200);
    await ctx.assertDoc(id, 'world!');
  });

  test('restore returns exactly the old document, through text, split, list and removal changes', async () => {
    const id = await ctx.makeDoc('aa', p('Title', { style: 'h1' }));
    const saved = [{ version: 0, doc: (await ctx.load(id)).doc }];
    for (const build of [
      (tr) => tr.insertText('a', 1),
      (tr) => tr.split(2),
      (tr) => tr.setNodeAttribute(0, 'list', 'bullet'),
      (tr) => tr.delete(0, tr.doc.firstChild.nodeSize),
    ]) {
      const version = await ctx.edit(ctx.ada, id, build);
      saved.push({ version, doc: (await ctx.load(id)).doc });
    }
    for (const index of [2, 0, 3, 1, 4]) {
      const { version, doc } = saved[index];
      assert.equal((await restore(id, version)).status, 200);
      assert.deepEqual((await ctx.load(id)).doc.toJSON(), doc.toJSON(), `version ${version}`);
    }
  });

  test('restore works with a suggestion pending, and can bring a resolved one back', async () => {
    const id = await ctx.makeDoc('Hello world');
    const suggested = await ctx.suggest(ctx.tara, id, (tr) => tr.insertText(' big', 6));
    const pendingDoc = (await ctx.load(id)).doc.toJSON();
    const ids = await ctx.suggestionIds(id);
    await ctx.edit(ctx.ada, id, atEnd('!'));

    assert.equal((await restore(id, 0)).status, 200);
    await ctx.assertDoc(id, 'Hello world');

    assert.equal((await restore(id, suggested, ctx.ada)).status, 200);
    assert.deepEqual((await ctx.load(id)).doc.toJSON(), pendingDoc);
    assert.deepEqual(await ctx.suggestionIds(id), ids);

    assert.equal((await ctx.resolve(ctx.ada, id, ids, true)).status, 200);
    assert.equal((await restore(id, suggested, ctx.ada)).status, 200);
    assert.deepEqual(await ctx.suggestionIds(id), ids);
  });

  test('a version can be named and unnamed, and stays listed after more edits', async () => {
    const id = await ctx.makeDoc('Hello world');
    const draft = await ctx.edit(ctx.ada, id, atEnd('!'));
    const name = (value, version = draft) => ctx.call(ctx.ada, 'PUT', `/${id}/history/${version}/name`, { name: value });
    assert.equal((await name('Draft')).status, 204);
    const later = await ctx.edit(ctx.ada, id, atEnd('?'));
    assert.deepEqual(
      (await history(id)).map((version) => [version.version, version.name]),
      [
        [later, null],
        [draft, 'Draft'],
      ],
    );
    assert.equal((await name('   ')).status, 400);
    assert.equal((await name('Nope', 99)).status, 404);
    assert.equal((await name(null)).status, 204);
    assert.ok((await history(id)).every((version) => version.name === null));
  });

  test('a copy holds the old text and leaves the original alone', async () => {
    const id = await ctx.makeDoc('Hello world');
    const old = await ctx.edit(ctx.ada, id, atEnd('!'));
    const head = await ctx.edit(ctx.ada, id, atEnd('?'));
    const res = await ctx.call(ctx.ada, 'POST', `/${id}/history/${old}/copy`);
    assert.equal(res.status, 201);
    assert.notEqual(res.body.id, id);
    assert.equal(res.body.title, 'Copy of Essay');
    await ctx.assertDoc(res.body.id, 'Hello world!');
    await ctx.assertDoc(id, 'Hello world!?');
    assert.equal((await ctx.load(id)).version, head);
  });

  test('the student can edit a copy that has pending suggestions from several people', async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.tara, id, (tr) => tr.insertText(' big', 6));
    const head = await ctx.suggest(ctx.alex, id, (tr) => tr.insertText('!', tr.doc.content.size - 1));
    const { body } = await ctx.call(ctx.ada, 'POST', `/${id}/history/${head}/copy`);
    await ctx.edit(ctx.ada, body.id, (tr) => tr.insertText('A', 1));
    assert.equal((await ctx.suggestionIds(body.id)).length, 2);
  });

  test('diffs and restore still work past the 200-step snapshot', async () => {
    const id = await ctx.makeDoc('');
    const type = (count) =>
      ctx.edit(ctx.ada, id, (tr) => {
        for (let i = 0; i < count; i++) tr.insertText('a', tr.doc.content.size - 1);
        return tr;
      });
    await type(199);
    assert.equal(await type(6), 205);
    assert.equal(await type(3), 208);
    const snapshots = await ctx.rows('SELECT version FROM document_versions WHERE document_id = ? ORDER BY version', [id]);
    assert.deepEqual(snapshots.map((row) => row.version), [0, 205]);

    for (const from of [0, 204, 206]) {
      const [paragraph] = await diff(id, from, 208);
      const added = { formats: [], change: 'add', by: ctx.ada, text: 'a'.repeat(208 - from) };
      assert.deepEqual(paragraph.runs, from ? [{ formats: [], text: 'a'.repeat(from) }, added] : [added]);
    }
    for (const version of [207, 3]) {
      assert.equal((await restore(id, version)).status, 200);
      await ctx.assertDoc(id, 'a'.repeat(version));
    }
  });
});

describe('live stream', () => {
  test("a connected client is told the new version after another user's append", async () => {
    const id = await ctx.makeDoc('Hello world');
    const res = await ctx.request(ctx.tara, 'GET', `/api/documents/${id}/live`, { signal: AbortSignal.timeout(5000) });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/event-stream/);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();

    await ctx.edit(ctx.ada, id, atEnd('!'));

    let received = '';
    while (!received.includes('event: version')) {
      const { value, done } = await reader.read();
      assert.ok(!done, 'stream closed early');
      received += value;
    }
    assert.match(received, /event: version\ndata: {"version":1}/);
    await reader.cancel();
  });
});
