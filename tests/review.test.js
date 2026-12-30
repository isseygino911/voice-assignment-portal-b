import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { schema } from 'shared/schema.js';
import { listSuggestions } from 'shared/suggestions.js';
import { p, setupSuite } from './helpers.js';

const ctx = setupSuite();

const atEnd = (text) => (tr) => tr.insertText(text, tr.doc.content.size - 1);
const big = (tr) => tr.insertText(' big', 6);
const bold = (tr) => tr.addMark(1, 6, schema.mark('bold'));
const heading = (tr) => tr.setNodeAttribute(0, 'style', 'h2');
const reviewers = () => [ctx.tara, ctx.alex];

const snapshot = async (id) => {
  const { version, doc } = await ctx.load(id);
  return {
    version,
    content: doc.toJSON(),
    steps: await ctx.rows('SELECT version FROM document_steps WHERE document_id = ?', [id]),
    resolved: (await ctx.call(ctx.ada, 'GET', `/${id}/suggestions`)).body.suggestions,
  };
};

const assertForbidden = async (id, send) => {
  const before = await snapshot(id);
  const res = await send();
  assert.equal(res.status, 403, JSON.stringify(res.body));
  assert.deepEqual(await snapshot(id), before);
};

const sendStep = async (user, id, step) => ctx.append(user, id, (await ctx.load(id)).version, [step]);

describe('teachers and admins suggest, and decide on what the student suggests', () => {
  for (const [label, build] of [
    ['typing', atEnd('!')],
    ['deleting', (tr) => tr.delete(6, 12)],
    ['bold', bold],
    ['a heading change', heading],
  ]) {
    test(`a direct edit (${label}) gets 403 and changes nothing`, async () => {
      const id = await ctx.makeDoc('Hello world');
      for (const user of reviewers()) await assertForbidden(id, () => ctx.tryEdit(user, id, build));
    });
  }

  test("accepting a teacher's suggestion gets 403, their own included", async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.tara, id, big);
    const ids = await ctx.suggestionIds(id);
    for (const user of reviewers()) await assertForbidden(id, () => ctx.resolve(user, id, ids, true));
  });

  test("rejecting another reviewer's suggestion gets 403", async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.alex, id, atEnd('!'));
    await assertForbidden(id, async () => ctx.resolve(ctx.tara, id, await ctx.suggestionIds(id), false));
  });

  test("they can accept and reject the student's suggestions, and the record says who did", async () => {
    for (const user of reviewers()) {
      const id = await ctx.makeDoc('Hello world. Bye');
      await ctx.suggest(ctx.ada, id, big);
      await ctx.suggest(ctx.ada, id, atEnd('!'));
      const [first, second] = await ctx.suggestionIds(id);
      assert.equal((await ctx.resolve(user, id, [first], true)).status, 200);
      assert.equal((await ctx.resolve(user, id, [second], false)).status, 200);
      await ctx.assertDoc(id, 'Hello big world. Bye');
      const { suggestions } = (await ctx.call(ctx.ada, 'GET', `/${id}/suggestions`)).body;
      assert.deepEqual(new Map(suggestions.map((item) => [item.id, [item.accepted, item.resolvedBy]])), new Map([[first, [true, user]], [second, [false, user]]]));
    }
  });

  test("accepting a student's suggestion written on top of a teacher's gets 403, and so does picking the sentence", async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.tara, id, big);
    await ctx.suggest(ctx.ada, id, atEnd('!'));
    const ids = await ctx.suggestionIds(id);
    const adas = ids.filter((suggestion) => suggestion.startsWith(`${ctx.ada}-`));
    for (const user of reviewers()) {
      await assertForbidden(id, () => ctx.resolve(user, id, adas, true));
      for (const pick of [0, 2]) await assertForbidden(id, () => ctx.call(user, 'POST', `/${id}/resolve`, { clientId: `${user}-client`, ids, pick }));
    }
  });

  test("deciding on the student's part of a sentence a teacher also changed gets 403, whoever built on whom", async () => {
    for (const authors of [[ctx.ada, ctx.tara], [ctx.tara, ctx.ada]]) {
      const id = await ctx.makeDoc('Hello world');
      await ctx.suggest(authors[0], id, big);
      await ctx.suggest(authors[1], id, atEnd('!'));
      const adas = (await ctx.suggestionIds(id)).filter((suggestion) => suggestion.startsWith(`${ctx.ada}-`));
      for (const user of reviewers()) for (const accept of [true, false]) await assertForbidden(id, () => ctx.resolve(user, id, adas, accept));
      await assertForbidden(id, () => ctx.resolve(ctx.tara, id, 'all', false));
    }
  });

  test('a teacher cannot approve their own words by withdrawing them into what the student built on them', async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.tara, id, big);
    await ctx.suggest(ctx.ada, id, atEnd('!'));
    const [taras] = (await ctx.suggestionIds(id)).filter((suggestion) => suggestion.startsWith(`${ctx.tara}-`));
    assert.equal((await ctx.resolve(ctx.tara, id, [taras], false)).status, 200);
    const [adas, ...others] = await ctx.suggestionIds(id);
    assert.deepEqual(others, []);
    const { suggestions } = (await ctx.call(ctx.tara, 'GET', `/${id}/suggestions`)).body;
    assert.equal(suggestions.find((item) => item.id === adas).isMixed, true);
    for (const user of reviewers()) for (const accept of [true, false]) await assertForbidden(id, () => ctx.resolve(user, id, [adas], accept));
    assert.equal((await ctx.resolve(ctx.ada, id, [adas], true)).status, 200);
    await ctx.assertDoc(id, 'Hello big world!');
  });

  test("another student gets 404 for deciding", async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.ada, id, big);
    assert.equal((await ctx.resolve(ctx.ben, id, 'all', true)).status, 404);
  });

  test("resolving 'all' with another reviewer's suggestions pending gets 403", async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.alex, id, big);
    await ctx.suggest(ctx.ada, id, atEnd('!'));
    for (const accept of [true, false]) await assertForbidden(id, () => ctx.resolve(ctx.tara, id, 'all', accept));
  });

  test('restoring a version gets 403', async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.edit(ctx.ada, id, atEnd('!'));
    for (const user of reviewers()) await assertForbidden(id, () => ctx.call(user, 'POST', `/${id}/history/0/restore`));
  });

  test("deleting a student's pending suggestion outright gets 403", async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.ada, id, big);
    await assertForbidden(id, () => ctx.tryEdit(ctx.tara, id, (tr) => tr.delete(6, 10)));
  });

  test("text forged under a student's suggestion id gets 403", async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.ada, id, big);
    const [adas] = await ctx.suggestionIds(id);
    const text = { type: 'text', text: 'FORGED', marks: [{ type: 'insertion', attrs: { id: adas } }] };
    await assertForbidden(id, () => sendStep(ctx.tara, id, { stepType: 'replace', from: 1, to: 1, slice: { content: [text] } }));
  });

  test("swapping a student's words for the same words gets 403, however it is dressed up", async () => {
    const id = await ctx.makeDoc('Hello world');
    const swap = (from, to, ...content) => ({ stepType: 'replace', from, to, slice: { content } });
    const own = [{ type: 'insertion', attrs: { id: `${ctx.tara}-abcdefgh` } }];
    await assertForbidden(id, () => sendStep(ctx.tara, id, swap(1, 6, { type: 'text', text: 'Hello' })));
    await assertForbidden(id, () => sendStep(ctx.tara, id, swap(0, 13, p('Hello world').toJSON())));
    const { version } = await ctx.load(id);
    const claim = { stepType: 'addMark', from: 1, to: 6, mark: own[0] };
    await assertForbidden(id, () => ctx.append(ctx.tara, id, version, [claim, swap(6, 6, { type: 'text', text: 'Hello' })]));
  });

  test("a teacher cannot change the order of other people's suggestions", async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.alex, id, bold);
    await ctx.suggest(ctx.ada, id, bold);
    const { version, doc } = await ctx.load(id);
    const mark = doc.nodeAt(1).marks[0].toJSON();
    const move = ['removeMark', 'addMark'].map((stepType) => ({ stepType, from: 1, to: 6, mark }));
    await assertForbidden(id, () => ctx.append(ctx.tara, id, version, move));
  });

  test('a paragraph format wrongly put on text breaks neither accepting nor clean copies', async () => {
    const id = await ctx.makeDoc('Hello world');
    const mark = { type: 'format', attrs: { id: `${ctx.tara}-abcdefgh`, change: { attrs: { style: 'h1' } } } };
    assert.equal((await sendStep(ctx.tara, id, { stepType: 'addMark', from: 1, to: 6, mark })).status, 200);
    assert.equal((await ctx.call(ctx.ada, 'GET', `/${id}/clean-copies`)).status, 200);
    assert.equal((await ctx.resolve(ctx.ada, id, 'all', true)).status, 200);
    await ctx.assertDoc(id, 'Hello world');
  });

  test('deleting their own suggestion gets 403 once the student has typed inside it, unless those words stay', async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.tara, id, (tr) => tr.insertText(' big brave', 6));
    await ctx.edit(ctx.ada, id, (tr) => tr.insertText('X', 10));
    await assertForbidden(id, () => sendStep(ctx.tara, id, { stepType: 'replace', from: 6, to: 17 }));
    await ctx.suggest(ctx.tara, id, (tr) => tr.delete(6, 17));
    assert.equal((await ctx.load(id)).doc.textContent, 'HelloX world');
  });

  for (const [label, build] of [
    ['an insertion', big],
    ['a deletion', (tr) => tr.delete(6, 12)],
    ['a replacement', (tr) => tr.insertText('there', 7, 12)],
    ['bold', bold],
    ['a heading change', heading],
    ['a paragraph split', (tr) => tr.split(6)],
  ]) {
    test(`they can suggest ${label}, then withdraw it`, async () => {
      const id = await ctx.makeDoc('Hello world');
      for (const user of reviewers()) {
        await ctx.suggest(user, id, build);
        const ids = await ctx.suggestionIds(id);
        assert.equal(ids.length, 1);
        const res = await ctx.resolve(user, id, ids, false);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        await ctx.assertDoc(id, 'Hello world');
      }
    });
  }

  test("they can suggest a deletion of the student's words and suggestions", async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.ada, id, big);
    await ctx.suggest(ctx.tara, id, (tr) => tr.delete(1, 10));
    const [adas, taras] = [ctx.ada, ctx.tara].map(async (author) =>
      listSuggestions((await ctx.load(id)).doc).find((item) => item.author === author),
    );
    assert.equal((await adas).inserted, ' big');
    assert.equal((await taras).deleted, 'Hello big');
  });

  test('they can name a version', async () => {
    const id = await ctx.makeDoc('Hello world');
    assert.equal((await ctx.call(ctx.tara, 'PUT', `/${id}/history/0/name`, { name: 'Draft' })).status, 204);
  });

  test('a copy they make is theirs to edit', async () => {
    const id = await ctx.makeDoc('Hello world');
    for (const user of reviewers()) {
      const res = await ctx.call(user, 'POST', `/${id}/history/0/copy`);
      assert.equal(res.status, 201);
      assert.equal((await ctx.call(user, 'GET', `/${res.body.id}`)).body.canEdit, true);
      await ctx.edit(user, res.body.id, atEnd('!'));
      await ctx.assertDoc(res.body.id, 'Hello world!');
    }
    await ctx.assertDoc(id, 'Hello world');
  });

  test('canEdit is true for the student whose work it is and false for teachers and admins', async () => {
    const id = await ctx.makeDoc('Hello world');
    for (const [user, canEdit] of [
      [ctx.ada, true],
      [ctx.tara, false],
      [ctx.alex, false],
    ]) {
      assert.equal((await ctx.call(user, 'GET', `/${id}`)).body.canEdit, canEdit, `user ${user}`);
    }
  });
});

describe('clean copies', () => {
  const open = async (id, viewer) => {
    const res = await ctx.call(viewer, 'GET', `/${id}/clean-copies`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  const copies = async (id) => (await open(id, ctx.alex)).copies;
  const lines = (copy) => copy.paragraphs.map((paragraph) => paragraph.runs.map((run) => run.text).join(''));
  const summary = async (id) => (await copies(id)).map((copy) => [copy.kind, copy.userId, copy.version, lines(copy)]);
  const accept = async (id, ids) => {
    const res = await ctx.resolve(ctx.ada, id, ids, true);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.version;
  };

  test('an unknown document is 404', async () => {
    assert.equal((await ctx.call(ctx.ada, 'GET', '/999999/clean-copies')).status, 404);
  });

  test("each reviewer's copy applies their suggestions and leaves everyone else's out, newest first", async () => {
    const id = await ctx.makeDoc('Hello world. Bye');
    const first = await ctx.suggest(ctx.tara, id, big);
    const second = await ctx.suggest(ctx.alex, id, atEnd('!'));
    await ctx.suggest(ctx.ada, id, (tr) => tr.insertText('Oh ', 1));
    assert.deepEqual(await summary(id), [
      ['suggested', ctx.alex, second, ['Hello world. Bye!']],
      ['suggested', ctx.tara, first, ['Hello big world. Bye']],
    ]);
    assert.ok((await copies(id)).every((copy) => copy.at));
  });

  test('paragraphs carry their look as plain runs with no change marks', async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.tara, id, bold);
    await ctx.suggest(ctx.tara, id, heading);
    const [copy] = await copies(id);
    assert.deepEqual(copy.paragraphs, [
      {
        attrs: { ...p('', { style: 'h2' }).attrs },
        runs: [
          { formats: ['bold'], text: 'Hello' },
          { formats: [], text: ' world' },
        ],
      },
    ]);
  });

  test("a reviewer's suggestions share one copy until someone else settles one of them", async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.tara, id, big);
    const second = await ctx.suggest(ctx.tara, id, atEnd('!'));
    assert.deepEqual(await summary(id), [['suggested', ctx.tara, second, ['Hello big world!']]]);
  });

  test('consecutive accepts share one accepted copy until a reviewer suggests again', async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.tara, id, big);
    const round = await ctx.suggest(ctx.tara, id, atEnd('!'));
    await ctx.suggest(ctx.alex, id, atEnd('?'));
    const [first, second] = await ctx.suggestionIds(id);
    await accept(id, [first]);
    const accepted = await accept(id, [second]);

    let list = await summary(id);
    assert.deepEqual(
      list.filter(([kind]) => kind === 'accepted'),
      [['accepted', ctx.ada, accepted, ['Hello big world!']]],
    );
    assert.deepEqual(list.find(([, userId]) => userId === ctx.tara), ['suggested', ctx.tara, round, ['Hello big world!']]);

    const again = await ctx.suggest(ctx.tara, id, (tr) => tr.insertText('Oh ', 1));
    const all = await ctx.suggestionIds(id);
    const last = await accept(id, all.filter((suggestion) => suggestion.startsWith(`${ctx.tara}-`)));
    list = await summary(id);
    assert.deepEqual(list.slice(0, 2), [
      ['accepted', ctx.ada, last, ['Oh Hello big world!?']], // written on top of Alex's question mark
      ['suggested', ctx.tara, again, ['Oh Hello big world!?']],
    ]);
    assert.equal(list.length, 5);
  });

  test('old copies stay as they were after later edits', async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.tara, id, big);
    await accept(id, 'all');
    const before = await copies(id);
    assert.equal(before.length, 2);
    await ctx.edit(ctx.ada, id, (tr) => tr.delete(1, 7));
    assert.deepEqual(await copies(id), before);
  });

  test('a reviewer who withdrew everything is not listed', async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.tara, id, big);
    assert.equal((await ctx.resolve(ctx.tara, id, 'all', false)).status, 200);
    assert.deepEqual(await copies(id), []);
  });

  test("a teacher's decision on a student's suggestion gets a copy", async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.ada, id, big);
    const { body } = await ctx.resolve(ctx.tara, id, 'all', true);
    assert.deepEqual(await summary(id), [['accepted', ctx.tara, body.version, ['Hello big world']]]);
  });

  test("a student's suggestions, and accepting them, are not listed", async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.ada, id, big);
    assert.deepEqual(await copies(id), []);
    await accept(id, 'all');
    assert.deepEqual(await copies(id), []);
  });

  test('the document now has accepted changes only, before and after each decision', async () => {
    const now = async (id) => lines({ paragraphs: (await ctx.call(ctx.ada, 'GET', `/${id}/clean-copies`)).body.current });
    const id = await ctx.makeDoc('Hello world');
    assert.deepEqual(await now(id), ['Hello world']);
    await ctx.suggest(ctx.tara, id, big);
    await ctx.suggest(ctx.tara, id, (tr) => tr.insertText('there', 11, 16));
    assert.deepEqual(await now(id), ['Hello world']);
    const [first, second] = await ctx.suggestionIds(id);
    await accept(id, [first]);
    assert.deepEqual(await now(id), ['Hello big world']);
    await ctx.resolve(ctx.ada, id, [second], false);
    assert.deepEqual(await now(id), ['Hello big world']);
  });

  test('teachers and admins read every undecided suggestion applied, the student only what was accepted', async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.tara, id, big);
    await ctx.suggest(ctx.alex, id, atEnd('!'));
    const read = async (viewer) => {
      const { suggested, current, copies: list } = await open(id, viewer);
      return [suggested && lines({ paragraphs: suggested }), lines({ paragraphs: current }), list.some((copy) => copy.kind === 'suggested')];
    };
    for (const user of reviewers()) assert.deepEqual(await read(user), [['Hello big world!'], ['Hello world'], true]);
    assert.deepEqual(await read(ctx.ada), [null, ['Hello world'], false]);

    const [first, second] = await ctx.suggestionIds(id);
    await accept(id, [first]);
    assert.deepEqual(await read(ctx.alex), [['Hello big world!'], ['Hello big world'], true]);
    assert.deepEqual(await read(ctx.ada), [null, ['Hello big world'], false]);
    await ctx.resolve(ctx.ada, id, [second], false);
    assert.deepEqual(await read(ctx.alex), [null, ['Hello big world'], true]);
    assert.deepEqual(await read(ctx.ada), [null, ['Hello big world'], false]);
  });

  test("an admin's own document shows them their suggestions applied", async () => {
    const { body } = await ctx.call(ctx.alex, 'POST', '', { title: 'Mine' });
    await ctx.suggest(ctx.alex, body.id, (tr) => tr.insertText('Hi', 1));
    const { suggested, current } = await open(body.id, ctx.alex);
    assert.deepEqual([lines({ paragraphs: suggested }), lines({ paragraphs: current })], [['Hi'], ['']]);
  });

  test('rejecting everything gives a copy of the original', async () => {
    const id = await ctx.makeDoc('Hello world');
    const round = await ctx.suggest(ctx.tara, id, big);
    const { body } = await ctx.resolve(ctx.ada, id, 'all', false);
    assert.deepEqual(await summary(id), [
      ['accepted', ctx.ada, body.version, ['Hello world']],
      ['suggested', ctx.tara, round, ['Hello big world']],
    ]);
  });

  test('a copy has the accepted change and the original where one was rejected, in either order', async () => {
    for (const acceptFirst of [true, false]) {
      const id = await ctx.makeDoc('Hello world');
      await ctx.suggest(ctx.tara, id, big);
      await ctx.suggest(ctx.tara, id, atEnd('!'));
      const [kept, dropped] = await ctx.suggestionIds(id);
      const decisions = [[kept, true], [dropped, false]];
      for (const [suggestion, yes] of acceptFirst ? decisions : decisions.reverse()) await ctx.resolve(ctx.ada, id, [suggestion], yes);
      const accepted = (await summary(id)).filter(([kind]) => kind === 'accepted');
      assert.deepEqual(accepted.map((copy) => copy[3]), [['Hello big world']]);
    }
  });
});

describe('a sentence two people changed', () => {
  const ORIGINAL = 'The team visited the museum.';
  const ALEXS = 'The team visited the old science museum.';
  const TARAS = 'The team toured the old history museum.';
  // Tara's version is written on top of Alex's. Returns the document and both versions' suggestion ids.
  const makeShared = async () => {
    const id = await ctx.makeDoc(ORIGINAL);
    await ctx.suggest(ctx.alex, id, (tr) => tr.insertText('old science ', 22));
    await ctx.suggest(ctx.tara, id, (tr) => tr.insertText('history', 26, 33));
    await ctx.suggest(ctx.tara, id, (tr) => tr.insertText('toured', 10, 17));
    const ids = await ctx.suggestionIds(id);
    const [alexs, taras] = reviewers().toReversed().map((author) => ids.filter((suggestion) => suggestion.startsWith(`${author}-`)));
    return { id, ids, alexs, taras };
  };
  const pick = (user, id, ids, version, extra) => ctx.call(user, 'POST', `/${id}/resolve`, { clientId: `${user}-client`, ids, pick: version, ...extra });
  const records = async (id) => new Map((await ctx.call(ctx.ada, 'GET', `/${id}/suggestions`)).body.suggestions.map((item) => [item.id, item]));
  const ok = async (request) => {
    const res = await request;
    assert.equal(res.status, 200, JSON.stringify(res.body));
  };

  for (const [label, version, text] of [['the original', 0, ORIGINAL], ["Alex's", 1, ALEXS], ["Tara's", 3, TARAS]]) {
    test(`the student picks ${label}`, async () => {
      const { id, ids, alexs, taras } = await makeShared();
      await ok(pick(ctx.ada, id, ids, version));
      await ctx.assertDoc(id, text);
      const found = await records(id);
      assert.deepEqual([...alexs, ...taras].map((item) => found.get(item).accepted), [...alexs.map(() => version >= 1), ...taras.map(() => version === 3)]);
      assert.equal((await ctx.call(ctx.ada, 'GET', `/${id}/history`)).status, 200);
    });
  }

  test('only the student picks, and only a sentence that is still the same', async () => {
    const { id, ids, alexs } = await makeShared();
    for (const user of reviewers()) await assertForbidden(id, () => pick(user, id, ids, 0));
    assert.equal((await pick(ctx.ada, id, alexs, 1)).status, 409);
    assert.equal((await pick(ctx.ada, id, ids, 7)).status, 409);
    await ok(pick(ctx.ada, id, ids, 1));
    assert.equal((await pick(ctx.ada, id, ids, 1)).status, 409);
  });

  test('refuses an odd request', async () => {
    const { id, ids } = await makeShared();
    for (const [version, extra] of [[-1], [1.5], ['1'], [null], [1, { accept: true }], [1, { ids: 'all' }]]) {
      assert.equal((await pick(ctx.ada, id, ids, version, extra)).status, 400, JSON.stringify([version, extra]));
    }
  });

  test("rejecting Alex's, or Alex withdrawing it, keeps Tara's sentence whole", async () => {
    for (const user of [ctx.ada, ctx.alex]) {
      const { id, alexs, taras } = await makeShared();
      await ok(ctx.resolve(user, id, alexs, false));
      const left = await ctx.suggestionIds(id);
      assert.equal(left.length, 1);
      assert.ok(taras.includes(left[0]));
      assert.equal((await records(id)).get(alexs[0]).accepted, false);
      await ok(ctx.resolve(ctx.ada, id, left, true));
      await ctx.assertDoc(id, TARAS);
    }
  });

  test("Tara cannot use withdrawing to remove Alex's", async () => {
    const { id, ids, alexs } = await makeShared();
    for (const wanted of [ids, alexs]) await assertForbidden(id, () => ctx.resolve(ctx.tara, id, wanted, false));
  });

  test('version history and older clean copies survive every way of settling it', async () => {
    for (const settle of [(id, { alexs }) => ctx.resolve(ctx.ada, id, alexs, true), (id, { alexs }) => ctx.resolve(ctx.ada, id, alexs, false), (id, { ids }) => pick(ctx.ada, id, ids, 1)]) {
      const { id, ...groups } = await makeShared();
      const { version: undecided } = await ctx.load(id);
      await ok(settle(id, groups));
      const { version } = await ctx.load(id);
      assert.equal((await ctx.call(ctx.ada, 'GET', `/${id}/history/diff?from=0&to=${version}`)).status, 200);
      const { copies } = (await ctx.call(ctx.alex, 'GET', `/${id}/clean-copies`)).body;
      const taras = copies.find((copy) => copy.kind === 'suggested' && copy.userId === ctx.tara);
      assert.equal(taras.paragraphs[0].runs.map((run) => run.text).join(''), TARAS);
      await ok(ctx.call(ctx.ada, 'POST', `/${id}/history/${undecided}/restore`));
      assert.equal((await ctx.suggestionIds(id)).length, 3);
    }
  });
});
