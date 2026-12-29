import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setupSuite } from './helpers.js';

process.env.APP_URL = 'http://app.test';

const ctx = setupSuite();

const logged = () => ctx.rows('SELECT user_id AS user, action, about_id AS about FROM activity_log ORDER BY id');
const entry = (user, action, about) => ({ user, action, about });

const send = async (user, method, path, body, status) => {
  const res = await ctx.api(user, method, `/api${path}`, body);
  assert.equal(res.status, status, `${method} ${path}: ${JSON.stringify(res.body)}`);
  return res;
};

const approve = () => send(ctx.alex, 'POST', `/people/${ctx.pending}/approve`, undefined, 204);

describe('what gets logged', () => {
  test('each account action writes one entry', async () => {
    const email = 'zoe@example.test';
    const password = 'correct horse battery';
    const linkToken = () => ctx.outbox.at(-1).text.match(/token=([\w-]+)/)[1];

    await send(null, 'POST', '/auth/signup', { email, password, name: 'Zoe' }, 201);
    const [{ id }] = await ctx.rows('SELECT id FROM users WHERE email = ?', [email]);
    await send(null, 'POST', '/auth/verify-email', { token: linkToken() }, 200);
    await send(null, 'POST', '/auth/login', { email, password: 'wrong password' }, 401);
    const login = await send(null, 'POST', '/auth/login', { email, password }, 200);
    await send(login.headers.getSetCookie()[0].split(';')[0], 'POST', '/auth/logout', undefined, 204);
    await send(null, 'POST', '/auth/forgot-password', { email }, 200);
    await send(null, 'POST', '/auth/reset-password', { token: linkToken(), password: 'a new password' }, 200);

    assert.deepEqual(await logged(), [
      entry(id, 'account.created', id),
      entry(id, 'account.verified', id),
      entry(null, 'account.login_failed', id),
      entry(id, 'account.login', id),
      entry(id, 'account.logout', id),
      entry(id, 'account.password_reset', id),
    ]);
  });

  test('approval and teacher changes name the admin and the person', async () => {
    await approve();
    for (const teacherIds of [[ctx.tara], [ctx.tara], []]) {
      await send(ctx.alex, 'PUT', `/people/${ctx.pending}/teachers`, { teacherIds }, 204);
    }
    assert.deepEqual(await logged(), [
      entry(ctx.alex, 'account.status', ctx.pending),
      entry(ctx.alex, 'teacher.assigned', ctx.pending),
      entry(ctx.alex, 'teacher.removed', ctx.pending),
    ]);
  });

  test('each document action writes one entry', async () => {
    const { body } = await send(ctx.ada, 'POST', '/documents', { title: 'Essay' }, 201);
    const path = `/documents/${body.id}`;
    await send(ctx.tara, 'GET', path, undefined, 200);
    await send(ctx.tara, 'GET', `${path}/history`, undefined, 200);
    await send(ctx.tara, 'GET', `${path}/clean-copies`, undefined, 200);
    await send(ctx.tara, 'PUT', `${path}/history/0/name`, { name: 'Draft' }, 204);
    await send(ctx.tara, 'POST', `${path}/history/0/copy`, undefined, 201);
    assert.deepEqual(await logged(), [
      entry(ctx.ada, 'document.created', ctx.ada),
      entry(ctx.tara, 'document.opened', ctx.ada),
      entry(ctx.tara, 'document.history_viewed', ctx.ada),
      entry(ctx.tara, 'document.copies_viewed', ctx.ada),
      entry(ctx.tara, 'document.version_named', ctx.ada),
      entry(ctx.tara, 'document.copied', ctx.ada),
    ]);
  });

  test('role and status changed by plain SQL are logged with no actor, also after a portal approval', async () => {
    await approve();
    // Enough changes to come round to every pooled connection, including the one that approved.
    for (let i = 0; i < 12; i += 1) await ctx.rows('UPDATE users SET status = ? WHERE id = ?', [i % 2 ? 'approved' : 'pending', ctx.ben]);
    await ctx.rows("UPDATE users SET role = 'teacher' WHERE id = ?", [ctx.ben]);

    const [first, ...direct] = await logged();
    assert.deepEqual(first, entry(ctx.alex, 'account.status', ctx.pending));
    assert.deepEqual(direct, [
      ...Array.from({ length: 12 }, () => entry(null, 'account.status', ctx.ben)),
      entry(null, 'account.role', ctx.ben),
    ]);
  });

  for (const sql of ["UPDATE activity_log SET action = 'x'", 'DELETE FROM activity_log']) {
    test(`${sql.split(' ')[0]} on activity_log fails`, async () => {
      await approve();
      await assert.rejects(ctx.rows(sql), /cannot be changed/);
      assert.deepEqual(await logged(), [entry(ctx.alex, 'account.status', ctx.pending)]);
    });
  }
});

describe('GET /api/activity', () => {
  const insert = (rows) => ctx.rows('INSERT INTO activity_log (user_id, action, about_id, document_id, file_id, created_at) VALUES ?', [rows]);
  const seed = () =>
    insert([
      [ctx.ada, 'document.opened', ctx.ada, 1, null, '2020-01-15 12:00:00'],
      [ctx.tara, 'file.downloaded', ctx.ada, null, 1, '2020-02-15 12:00:00'],
      [ctx.ben, 'document.created', ctx.ben, 2, null, '2020-03-15 12:00:00'],
      [ctx.ada, 'account.login', ctx.ada, null, null, '2020-04-15 12:00:00'],
    ]);
  const get = async (user, query = '') => (await send(user, 'GET', `/activity${query}`, undefined, 200)).body;
  const actions = async (user, query) => (await get(user, query)).items.map((item) => item.action);

  test('an admin sees everything newest first, with who and about whom', async () => {
    await seed();
    const { items, next } = await get(ctx.alex);
    assert.deepEqual(items.map((item) => item.action), ['account.login', 'document.created', 'file.downloaded', 'document.opened']);
    assert.deepEqual([items[2].person, items[2].about], ['tara', 'ada']);
    assert.equal(next, null);
  });

  test("a teacher sees only document and file entries about current students", async () => {
    await seed();
    assert.deepEqual(await actions(ctx.tara), ['file.downloaded', 'document.opened']);
    assert.deepEqual(await actions(ctx.tara, `?person=${ctx.ben}`), []);
    await send(ctx.alex, 'PUT', `/people/${ctx.ada}/teachers`, { teacherIds: [] }, 204);
    assert.deepEqual(await actions(ctx.tara), []);
  });

  test('a student gets 403', async () => {
    await send(ctx.ada, 'GET', '/activity', undefined, 403);
  });

  test('filters by person, action and dates', async () => {
    await seed();
    for (const [query, expected] of [
      [`?person=${ctx.ada}`, ['account.login', 'file.downloaded', 'document.opened']],
      ['?action=file.downloaded', ['file.downloaded']],
      ['?from=2020-03-01', ['account.login', 'document.created']],
      ['?to=2020-03-01', ['file.downloaded', 'document.opened']],
      [`?from=2020-02-01&to=2020-04-01&person=${ctx.ben}`, ['document.created']],
    ]) {
      assert.deepEqual(await actions(ctx.alex, query), expected, query);
    }
  });

  test('pages of 50, continued with ?before=next', async () => {
    await insert(Array.from({ length: 120 }, () => [ctx.ada, 'document.opened', ctx.ada, 1, null, '2020-01-15 12:00:00']));
    const sizes = [];
    const ids = [];
    let next = null;
    do {
      const page = await get(ctx.alex, next ? `?before=${next}` : '');
      sizes.push(page.items.length);
      ids.push(...page.items.map((item) => item.id));
      next = page.next;
    } while (next && sizes.length < 4);
    assert.deepEqual(sizes, [50, 50, 20]);
    assert.deepEqual(ids, Array.from({ length: 120 }, (_, i) => 120 - i));
  });
});
