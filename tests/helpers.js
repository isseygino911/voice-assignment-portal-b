import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, afterEach, beforeEach } from 'node:test';
import { EditorState } from 'prosemirror-state';
import { schema } from 'shared/schema.js';
import { interceptEdit, listSuggestions } from 'shared/suggestions.js';
import { createApp } from '../src/app.js';
import { closePool, pool } from '../src/db.js';
import { hashToken, randomToken } from '../src/lib/tokens.js';
import { createDocument } from '../src/services/documents.js';
import { outbox } from '../src/services/mailer.js';

const TABLES = ['activity_log', 'files', 'teacher_students', 'auth_tokens', 'sessions', 'suggestions', 'document_versions', 'document_steps', 'documents', 'users'];

const p = (text, attrs, marks) => schema.node('paragraph', attrs, text ? schema.text(text, marks) : null);
const docOf = (...paragraphs) => schema.node('doc', null, paragraphs.map((item) => (typeof item === 'string' ? p(item) : item)));

// Registers hooks in the calling file: fresh tables, people and server per test.
const setupSuite = () => {
  const ctx = { outbox };
  const cookies = new Map();

  ctx.rows = async (sql, params = []) => (await pool.query(sql, params))[0];

  // A signed-in person with no password. Returns their id.
  ctx.addUser = async (name, status = 'approved', role = 'student') => {
    const { insertId } = await ctx.rows('INSERT INTO users (email, name, status, role, email_verified) VALUES (?, ?, ?, ?, 1)', [`${name}@example.test`, name, status, role]);
    const token = randomToken();
    await ctx.rows('INSERT INTO sessions (user_id, token_hash, expires_at) VALUES (?, ?, NOW() + INTERVAL 1 DAY)', [insertId, hashToken(token)]);
    cookies.set(insertId, `session=${token}`);
    return insertId;
  };

  ctx.assign = (teacher, student) => ctx.rows('INSERT INTO teacher_students (teacher_id, student_id) VALUES (?, ?)', [teacher, student]);

  beforeEach(async () => {
    const [{ name }] = await ctx.rows('SELECT DATABASE() AS name');
    if (!name?.endsWith('_test')) throw new Error(`Refusing to truncate "${name}": not a *_test database. Run tests with npm test.`);
    // One connection, because the foreign key switch only applies to the session that sets it.
    const connection = await pool.getConnection();
    try {
      await connection.query('SET FOREIGN_KEY_CHECKS = 0');
      for (const table of TABLES) await connection.query(`TRUNCATE TABLE ${table}`);
      await connection.query('SET FOREIGN_KEY_CHECKS = 1');
    } finally {
      connection.release();
    }
    outbox.length = 0;
    ctx.ada = await ctx.addUser('ada');
    ctx.ben = await ctx.addUser('ben');
    ctx.pending = await ctx.addUser('pat', 'pending');
    ctx.tara = await ctx.addUser('tara', 'approved', 'teacher');
    ctx.alex = await ctx.addUser('alex', 'approved', 'admin');
    await ctx.assign(ctx.tara, ctx.ada);
    // Named, because on all addresses it can land on a port another program already answers on here.
    ctx.server = createApp().listen(0, '127.0.0.1');
    await once(ctx.server, 'listening');
    ctx.base = `http://127.0.0.1:${ctx.server.address().port}`;
  });

  afterEach(() => {
    ctx.server.closeAllConnections();
    return new Promise((resolve) => ctx.server.close(resolve));
  });

  after(closePool);

  // Any request, as `user` (an id from addUser), as a raw cookie string, or signed out. Never follows redirects.
  ctx.request = (user, method, path, { body, headers, signal } = {}) =>
    fetch(`${ctx.base}${path}`, {
      method,
      signal,
      redirect: 'manual',
      headers: { ...(body && { 'content-type': 'application/json' }), ...(user && { cookie: cookies.get(user) ?? String(user) }), ...headers },
      body: body && JSON.stringify(body),
    });

  // The same, read to the end: { status, body, headers }.
  ctx.api = async (user, method, path, body, headers) => {
    const res = await ctx.request(user, method, path, { body, headers });
    const text = await res.text();
    return { status: res.status, body: res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text, headers: res.headers };
  };

  ctx.call = (user, method, path, body) => ctx.api(user, method, `/api/documents${path}`, body);

  ctx.makeDoc = async (...paragraphs) =>
    (await createDocument({ title: 'Essay', userId: ctx.ada, content: docOf(...paragraphs).toJSON() })).id;

  ctx.load = async (id) => {
    const { status, body } = await ctx.call(ctx.alex, 'GET', `/${id}`); // an admin can open anyone's
    assert.equal(status, 200);
    return { version: body.version, doc: schema.nodeFromJSON(body.content) };
  };

  ctx.assertDoc = async (id, ...paragraphs) => assert.deepEqual((await ctx.load(id)).doc.toJSON(), docOf(...paragraphs).toJSON());

  ctx.append = (user, id, version, steps, extra = {}) =>
    ctx.call(user, 'POST', `/${id}/steps`, { clientId: `${user}-client`, version, steps, ...extra });

  // Makes an edit the way the editor does, on the current document, and sends it. Returns the response.
  ctx.tryEdit = async (user, id, build, { suggesting = false } = {}) => {
    const { version, doc } = await ctx.load(id);
    const state = EditorState.create({ doc });
    const tr = interceptEdit(build(state.tr), state, { userId: user, suggesting });
    return ctx.append(user, id, version, tr.steps.map((step) => step.toJSON()));
  };

  // The same, for an edit that must be accepted. Returns the new version.
  ctx.edit = async (user, id, build, options) => {
    const res = await ctx.tryEdit(user, id, build, options);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.version;
  };

  ctx.suggest = (user, id, build) => ctx.edit(user, id, build, { suggesting: true });

  ctx.suggestionIds = async (id) => listSuggestions((await ctx.load(id)).doc).map((item) => item.id);

  ctx.resolve = (user, id, ids, accept) => ctx.call(user, 'POST', `/${id}/resolve`, { clientId: `${user}-client`, ids, accept });

  return ctx;
};

export { setupSuite, p, docOf };
