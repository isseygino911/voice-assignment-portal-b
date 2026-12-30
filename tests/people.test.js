import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setupSuite } from './helpers.js';

const ctx = setupSuite();

const approve = (user, id) => ctx.api(user, 'POST', `/api/people/${id}/approve`);
const setTeachers = (user, id, teacherIds) => ctx.api(user, 'PUT', `/api/people/${id}/teachers`, { teacherIds });
const teachersOf = async (id) =>
  (await ctx.rows('SELECT teacher_id AS t FROM teacher_students WHERE student_id = ? ORDER BY teacher_id', [id])).map((row) => row.t);
const newTeacher = (status = 'approved') => ctx.addUser('tom', status, 'teacher');

const createDoc = async (user) => {
  const res = await ctx.call(user, 'POST', '', { title: 'Essay' });
  assert.equal(res.status, 201);
  return res.body.id;
};

const listedIds = async (user) => (await ctx.call(user, 'GET', '')).body.map((doc) => doc.id).sort((a, b) => a - b);

// Status only: the live route would otherwise never finish.
const statusOf = async (user, method, path, body) => {
  const controller = new AbortController();
  const res = await ctx.request(user, method, `/api/documents${path}`, { body, signal: controller.signal });
  controller.abort();
  return res.status;
};

const documentRoutes = (user) => [
  ['GET', ''],
  ['GET', '/live'],
  ['POST', '/cursor', { clientId: `${user}-client`, anchor: 1, head: 1 }],
  ['GET', '/steps?since=0'],
  ['POST', '/steps', { clientId: `${user}-client`, version: 0, steps: [{ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'text', text: 'x' }] } }] }],
  ['POST', '/resolve', { clientId: `${user}-client`, ids: 'all', accept: false }],
  ['GET', '/suggestions'],
  ['GET', '/clean-copies'],
  ['GET', '/history'],
  ['GET', '/history/diff?from=0&to=0'],
  ['PUT', '/history/0/name', { name: 'Draft' }],
  ['POST', '/history/0/restore'],
  ['POST', '/history/0/copy'],
];

const assertShut = async (user, id) => {
  for (const [method, path, body] of documentRoutes(user)) {
    assert.equal(await statusOf(user, method, `/${id}${path}`, body), 404, `${method} ${path}`);
  }
};

describe('managing people', () => {
  test('only admins can list, approve or assign', async () => {
    for (const user of [ctx.ada, ctx.tara]) {
      assert.equal((await ctx.api(user, 'GET', '/api/people')).status, 403);
      assert.equal((await approve(user, ctx.pending)).status, 403);
      assert.equal((await setTeachers(user, ctx.ben, [ctx.tara])).status, 403);
    }
    assert.equal((await ctx.api(ctx.pending, 'GET', '/api/documents')).status, 403);
    assert.deepEqual(await teachersOf(ctx.ben), []);
  });

  test('approving lets the person in', async () => {
    assert.equal((await approve(ctx.alex, ctx.pending)).status, 204);
    assert.equal((await ctx.api(ctx.pending, 'GET', '/api/documents')).status, 200);
  });

  test('PUT teachers replaces the whole list', async () => {
    const tom = await newTeacher();
    for (const wanted of [[tom], [ctx.tara, tom], []]) {
      assert.equal((await setTeachers(ctx.alex, ctx.ada, wanted)).status, 204);
      assert.deepEqual(await teachersOf(ctx.ada), [...wanted].sort((a, b) => a - b));
    }
  });

  for (const [label, student, teacher] of [
    ['a teacher getting a teacher', () => ctx.tara, () => newTeacher()],
    ['an admin getting a teacher', () => ctx.alex, () => ctx.tara],
    ['a student chosen as teacher', () => ctx.ada, () => ctx.ben],
    ['an admin chosen as teacher', () => ctx.ada, () => ctx.alex],
    ['a pending teacher chosen', () => ctx.ada, () => newTeacher('pending')],
  ]) {
    test(`refuses ${label}`, async () => {
      const id = student();
      const before = await teachersOf(id);
      assert.equal((await setTeachers(ctx.alex, id, [await teacher()])).status, 400);
      assert.deepEqual(await teachersOf(id), before);
    });
  }

  test('changing a role in the database ends the links that person had', async () => {
    await ctx.rows("UPDATE users SET role = 'student' WHERE id = ?", [ctx.tara]);
    assert.deepEqual(await teachersOf(ctx.ada), []);
    const tom = await newTeacher();
    assert.equal((await setTeachers(ctx.alex, ctx.ada, [tom])).status, 204);
    await ctx.rows("UPDATE users SET role = 'teacher' WHERE id = ?", [ctx.ada]);
    assert.deepEqual(await teachersOf(ctx.ada), []);
  });

  test('an unknown person gets 404', async () => {
    assert.equal((await approve(ctx.alex, 9999)).status, 404);
    assert.equal((await setTeachers(ctx.alex, 9999, [ctx.tara])).status, 404);
  });
});

describe('who can open a document', () => {
  test("a student gets 404 on every route of someone else's document", async () => {
    const id = await ctx.makeDoc('Hello world');
    await assertShut(ctx.ben, id);
  });

  test("a teacher gets 404 on every route of a non-student's document", async () => {
    await assertShut(ctx.tara, await createDoc(ctx.ben));
  });

  test('owner, current teacher and admin can open it, and lists match', async () => {
    const adas = await ctx.makeDoc('Hello world');
    const bens = await createDoc(ctx.ben);
    const taras = await createDoc(ctx.tara);
    for (const user of [ctx.ada, ctx.tara, ctx.alex]) assert.equal(await statusOf(user, 'GET', `/${adas}`), 200);
    for (const [user, ids] of [
      [ctx.ada, [adas]],
      [ctx.ben, [bens]],
      [ctx.tara, [adas, taras]],
      [ctx.alex, [adas, bens, taras]],
    ]) {
      assert.deepEqual(await listedIds(user), ids);
    }
  });

  test('the list counts pending suggestions and puts the newest change first', async () => {
    const first = await ctx.makeDoc('Hello world');
    const second = await ctx.makeDoc('Hello world');
    await ctx.suggest(ctx.tara, first, (tr) => tr.insertText(' big', 6));
    const { body } = await ctx.call(ctx.ada, 'GET', '');
    assert.deepEqual(body.map(({ id, owner, suggestions }) => [id, owner, suggestions]), [[first, 'ada', 1], [second, 'ada', 0]]);
    assert.ok(body.every((item) => item.updatedAt && !('content' in item)));
  });

  test('the list names the owner, and once each everyone else who changed the document', async () => {
    const id = await ctx.makeDoc('Hello world');
    await ctx.edit(ctx.ada, id, (tr) => tr.insertText('Oh. ', 1));
    for (const user of [ctx.tara, ctx.alex, ctx.tara]) await ctx.suggest(user, id, (tr) => tr.insertText('!', 1));
    const [listed] = (await ctx.call(ctx.ada, 'GET', '')).body;
    assert.equal(listed.ownerId, ctx.ada);
    assert.deepEqual(listed.editors, [{ id: ctx.alex, name: 'alex' }, { id: ctx.tara, name: 'tara' }]);
  });

  test('a teacher loses access as soon as they are unassigned', async () => {
    const id = await ctx.makeDoc('Hello world');
    assert.equal(await statusOf(ctx.tara, 'GET', `/${id}`), 200);
    assert.equal((await setTeachers(ctx.alex, ctx.ada, [])).status, 204);
    await assertShut(ctx.tara, id);
    assert.deepEqual(await listedIds(ctx.tara), []);
  });

  test('an open live stream stops reporting to a teacher who is unassigned', async () => {
    const id = await ctx.makeDoc('Hello world');
    const controller = new AbortController();
    const res = await ctx.request(ctx.tara, 'GET', `/api/documents/${id}/live`, { signal: controller.signal });
    const reader = res.body.getReader();
    await reader.read(); // the opening ping: the stream is joined

    await setTeachers(ctx.alex, ctx.ada, []);
    await ctx.call(ctx.ada, 'POST', `/${id}/cursor`, { clientId: `${ctx.ada}-client`, anchor: 1, head: 1 });

    let received = '';
    const timer = setTimeout(() => controller.abort(), 500);
    try {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) received += Buffer.from(chunk.value).toString();
    } catch (err) {
      if (err.name !== 'AbortError') throw err;
    } finally {
      clearTimeout(timer);
    }
    assert.doesNotMatch(received, /event: cursor/);
  });

  test('the document response names only people related to it', async () => {
    await newTeacher();
    const id = await ctx.makeDoc('Hello world');
    const { body } = await ctx.call(ctx.ada, 'GET', `/${id}`);
    assert.deepEqual(body.people.map((person) => person.id).sort((a, b) => a - b), [ctx.ada, ctx.tara, ctx.alex]);
  });
});

describe('people to search for', () => {
  const visible = (user) => ctx.api(user, 'GET', '/api/people/visible');

  test('admins get everyone and teachers themselves and their students, without emails', async () => {
    const ada = { id: ctx.ada, name: 'ada', role: 'student' };
    const tara = { id: ctx.tara, name: 'tara', role: 'teacher' };
    assert.deepEqual((await visible(ctx.alex)).body, {
      people: [ada, { id: ctx.alex, name: 'alex', role: 'admin' }, { id: ctx.ben, name: 'ben', role: 'student' }, { id: ctx.pending, name: 'pat', role: 'student' }, tara],
    });
    assert.deepEqual((await visible(ctx.tara)).body, { people: [ada, tara] });
  });

  test('students get 403', async () => {
    assert.equal((await visible(ctx.ada)).status, 403);
  });
});
