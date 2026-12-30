import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { after, before, beforeEach, describe, test } from 'node:test';
import { setupSuite } from './helpers.js';
import { wordFile } from './wordFile.js';

Object.assign(process.env, {
  AWS_REGION: 'us-east-1',
  AWS_ACCESS_KEY_ID: 'fake-key',
  AWS_SECRET_ACCESS_KEY: 'fake-secret',
  S3_BUCKET: 'test-bucket',
});
delete process.env.AWS_SESSION_TOKEN;

const ctx = setupSuite();

const MAX_BYTES = 20 * 1024 * 1024;
const BYTES = Buffer.from('not really a word file');
const objects = new Map();

// Just enough of S3: keeps what is PUT, answers HEAD and GET.
const s3 = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://s3');
  if (req.method === 'PUT') {
    objects.set(pathname, Buffer.concat(await req.toArray()));
    return res.end();
  }
  const stored = objects.get(pathname);
  if (!stored) return res.writeHead(404).end();
  res.writeHead(200, { 'content-length': stored.length });
  res.end(req.method === 'HEAD' ? undefined : stored);
});

before(async () => {
  s3.listen(0, '127.0.0.1');
  await once(s3, 'listening');
  process.env.AWS_ENDPOINT_URL_S3 = `http://127.0.0.1:${s3.address().port}`;
});

beforeEach(() => objects.clear());

after(() => {
  s3.closeAllConnections();
  s3.close();
});

const start = (user, name = 'essay.docx', size = BYTES.length) => ctx.api(user, 'POST', '/api/files', { name, size });
const finish = (user, id) => ctx.api(user, 'POST', `/api/files/${id}/finish`);
const download = (user, id) => ctx.api(user, 'POST', `/api/files/${id}/download`);
const listedIds = async (user) => (await ctx.api(user, 'GET', '/api/files')).body.files.map((file) => file.id).sort((a, b) => a - b);

// Also guarantees that nothing is ever sent to real AWS.
const assertShortLivedLocalLink = (link) => {
  const url = new URL(link);
  assert.equal(url.origin, process.env.AWS_ENDPOINT_URL_S3);
  assert.equal(url.searchParams.get('X-Amz-Expires'), '300');
  return url;
};

const put = async ({ uploadUrl, contentType }, bytes = BYTES) => {
  assertShortLivedLocalLink(uploadUrl);
  const res = await fetch(uploadUrl, { method: 'PUT', headers: { 'content-type': contentType }, body: bytes });
  assert.equal(res.status, 200);
};

const upload = async (user) => {
  const started = await start(user);
  assert.equal(started.status, 201, JSON.stringify(started.body));
  await put(started.body);
  assert.equal((await finish(user, started.body.id)).status, 204);
  return started.body.id;
};

const fileLog = () => ctx.rows('SELECT user_id AS user, action, about_id AS about, file_id AS file FROM activity_log ORDER BY id');

describe('uploading', () => {
  test('start, PUT, finish, list and download', async () => {
    const started = await start(ctx.ada);
    assert.equal(started.status, 201);
    const signed = assertShortLivedLocalLink(started.body.uploadUrl).searchParams.get('X-Amz-SignedHeaders').split(';');
    assert.ok(signed.includes('content-type'), signed.join());
    assert.ok(signed.includes('content-length'), signed.join());

    await put(started.body);
    assert.equal((await finish(ctx.ada, started.body.id)).status, 204);
    assert.deepEqual(await listedIds(ctx.ada), [started.body.id]);

    const res = await download(ctx.ada, started.body.id);
    assert.equal(res.status, 200);
    assertShortLivedLocalLink(res.body.url);
    assert.deepEqual(Buffer.from(await (await fetch(res.body.url)).arrayBuffer()), BYTES);
  });

  test('upload and download each write one log entry, even if finish is sent twice', async () => {
    const id = await upload(ctx.ada);
    await finish(ctx.ada, id);
    await download(ctx.tara, id);
    assert.deepEqual(await fileLog(), [
      { user: ctx.ada, action: 'file.uploaded', about: ctx.ada, file: id },
      { user: ctx.tara, action: 'file.downloaded', about: ctx.ada, file: id },
    ]);
  });

  test('accepts exactly 20 MB', async () => {
    assert.equal((await start(ctx.ada, 'Big.DOCX', MAX_BYTES)).status, 201);
  });

  for (const [label, name, size] of [
    ['a pdf', 'essay.pdf', 10],
    ['an old .doc', 'essay.doc', 10],
    ['.docx in the middle of the name', 'essay.docx.exe', 10],
    ['over 20 MB', 'essay.docx', MAX_BYTES + 1],
    ['an empty file', 'essay.docx', 0],
    ['a size that is not a number', 'essay.docx', '10'],
  ]) {
    test(`refuses ${label}`, async () => {
      assert.equal((await start(ctx.ada, name, size)).status, 400);
      assert.deepEqual(await ctx.rows('SELECT id FROM files'), []);
    });
  }

  test('an unfinished upload is not listed or downloadable', async () => {
    const { body } = await start(ctx.ada);
    await put(body);
    for (const user of [ctx.ada, ctx.alex]) {
      assert.deepEqual(await listedIds(user), []);
      assert.equal((await download(user, body.id)).status, 404);
    }
  });

  test('finish by anyone but the owner gets 404', async () => {
    const { body } = await start(ctx.ada);
    await put(body);
    for (const user of [ctx.ben, ctx.tara, ctx.alex]) assert.equal((await finish(user, body.id)).status, 404);
    assert.deepEqual(await listedIds(ctx.ada), []);
  });

  for (const [label, bytes] of [
    ['the object is missing', null],
    ['the object has the wrong size', Buffer.from('short')],
  ]) {
    test(`finish gets 409 when ${label}`, async () => {
      const { body } = await start(ctx.ada);
      if (bytes) await put(body, bytes);
      assert.equal((await finish(ctx.ada, body.id)).status, 409);
      assert.deepEqual(await listedIds(ctx.ada), []);
      assert.deepEqual(await fileLog(), []);
    });
  }

  test('without S3_BUCKET, uploads and downloads get 503', async (t) => {
    const id = await upload(ctx.ada);
    const bucket = process.env.S3_BUCKET;
    delete process.env.S3_BUCKET;
    t.after(() => {
      process.env.S3_BUCKET = bucket;
    });
    assert.equal((await start(ctx.ada)).status, 503);
    assert.equal((await download(ctx.ada, id)).status, 503);
  });
});

describe('who can see a file', () => {
  test('owner, current teacher and admin; lists and downloads agree', async () => {
    const adas = await upload(ctx.ada);
    const bens = await upload(ctx.ben);
    for (const [user, visible] of [
      [ctx.ada, [adas]],
      [ctx.ben, [bens]],
      [ctx.tara, [adas]],
      [ctx.alex, [adas, bens]],
    ]) {
      assert.deepEqual(await listedIds(user), visible);
      for (const id of [adas, bens]) assert.equal((await download(user, id)).status, visible.includes(id) ? 200 : 404);
    }
  });

  test('a teacher loses access as soon as they are unassigned', async () => {
    const id = await upload(ctx.ada);
    assert.equal((await ctx.api(ctx.alex, 'PUT', `/api/people/${ctx.ada}/teachers`, { teacherIds: [] })).status, 204);
    assert.deepEqual(await listedIds(ctx.tara), []);
    assert.equal((await download(ctx.tara, id)).status, 404);
  });
});

describe('opening a Word file in the editor', () => {
  const uploadWord = async (user, bytes) => {
    const started = await start(user, 'My essay.docx', bytes.length);
    await put(started.body, bytes);
    assert.equal((await finish(user, started.body.id)).status, 204);
    return started.body.id;
  };
  const open = (user, id) => ctx.api(user, 'POST', `/api/files/${id}/open`);
  const essay = wordFile('<w:p><w:r><w:t>Hello</w:t></w:r></w:p><w:p><w:r><w:drawing/></w:r></w:p>');

  test('makes one document that belongs to the student, whoever opens it and however often', async () => {
    const id = await uploadWord(ctx.ada, essay);
    const answers = await Promise.all([open(ctx.tara, id), open(ctx.ada, id), open(ctx.tara, id)]);
    assert.deepEqual(answers.map(({ status }) => status), [200, 200, 200]);
    const [documentId, ...others] = answers.map(({ body }) => body.documentId);
    assert.ok(others.every((other) => other === documentId));
    assert.equal((await ctx.rows('SELECT COUNT(*) AS total FROM documents'))[0].total, 1);
    const [listed] = (await ctx.api(ctx.tara, 'GET', '/api/files')).body.files;
    assert.deepEqual([listed.ownerId, listed.documentId], [ctx.ada, documentId]);

    const forStudent = (await ctx.call(ctx.ada, 'GET', `/${documentId}`)).body;
    assert.equal(forStudent.title, 'My essay');
    assert.equal(forStudent.canEdit, true);
    assert.deepEqual(forStudent.source, { id, name: 'My essay.docx', leftOut: [{ what: 'picture', count: 1 }] });
    assert.equal((await ctx.call(ctx.tara, 'GET', `/${documentId}`)).body.canEdit, false);
    await ctx.suggest(ctx.tara, documentId, (tr) => tr.insertText('Oh. ', 1));
    assert.deepEqual((await ctx.rows("SELECT about_id AS about FROM activity_log WHERE action = 'document.from_file'")).map(({ about }) => about), [ctx.ada]);
  });

  test('is for those who may open the file, and a broken file leaves nothing behind', async () => {
    const id = await uploadWord(ctx.ada, essay);
    assert.equal((await open(ctx.ben, id)).status, 404);
    const broken = await uploadWord(ctx.ada, Buffer.from('not really a word file'));
    assert.equal((await open(ctx.ada, broken)).status, 422);
    assert.equal((await ctx.rows('SELECT COUNT(*) AS total FROM documents'))[0].total, 0);
  });
});
