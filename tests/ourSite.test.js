import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

process.env.APP_URL = 'https://portal.app.test';
const { setupSuite } = await import('./helpers.js');

const ctx = setupSuite();

const OURS = new URL(process.env.APP_URL).origin;
const fromOurs = { origin: OURS, 'sec-fetch-site': 'same-site' };

const create = (user, headers) => ctx.api(user, 'POST', '/api/documents', { title: 'Essay' }, headers);
const documentCount = async () => (await ctx.rows('SELECT COUNT(*) AS n FROM documents'))[0].n;

const assertVaries = (headers) => assert.match(headers.get('vary') ?? '', /\bOrigin\b/i);

const assertAllowed = (headers) => {
  assert.equal(headers.get('access-control-allow-origin'), OURS);
  assert.equal(headers.get('access-control-allow-credentials'), 'true');
  assertVaries(headers);
};

const assertNotAllowed = (headers) => {
  for (const name of ['origin', 'credentials', 'methods', 'headers']) assert.equal(headers.get(`access-control-allow-${name}`), null, name);
  assertVaries(headers);
};

const OTHERS = [
  ['a sibling origin', { origin: 'http://other.app.test', 'sec-fetch-site': 'same-site' }],
  ['an https sibling origin', { origin: 'https://other.x.com', 'sec-fetch-site': 'same-site' }],
  ['a lookalike of our origin', { origin: `${OURS}.evil.test`, 'sec-fetch-site': 'cross-site' }],
  ['the "null" origin', { origin: 'null', 'sec-fetch-site': 'cross-site' }],
  ['a foreign origin without sec-fetch-site', { origin: 'https://evil.test' }],
];

describe('requests from our site', () => {
  test('a signed-in change succeeds and the page may read the reply', async () => {
    const res = await create(ctx.ada, fromOurs);
    assert.equal(res.status, 201);
    assertAllowed(res.headers);
    assert.equal(await documentCount(), 1);
  });

  for (const method of ['GET', 'POST']) {
    test(`a signed-out ${method} gets a 401 the page may read`, async () => {
      const res = await ctx.api(null, method, '/api/documents', undefined, fromOurs);
      assert.equal(res.status, 401);
      assertAllowed(res.headers);
    });
  }

  test('the live stream may be read', async (t) => {
    const id = await ctx.makeDoc('Hello');
    const abort = new AbortController();
    t.after(() => abort.abort());
    const res = await ctx.request(ctx.ada, 'GET', `/api/documents/${id}/live`, { headers: fromOurs, signal: abort.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    assertAllowed(res.headers);
  });

  test('a preflight needs no sign-in and names what may be sent', async () => {
    const res = await ctx.api(null, 'OPTIONS', '/api/documents', undefined, {
      ...fromOurs,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type',
    });
    assert.equal(res.status, 204);
    assertAllowed(res.headers);
    const methods = res.headers.get('access-control-allow-methods').split(',').map((item) => item.trim());
    assert.deepEqual(methods.sort(), ['GET', 'POST', 'PUT']);
    assert.match(res.headers.get('access-control-allow-headers'), /^content-type$/i);
  });
});

test('the development website is allowed too', async () => {
  const origin = 'http://localhost:5190';
  const res = await create(ctx.ada, { origin, 'sec-fetch-site': 'cross-site' });
  assert.equal(res.status, 201);
  assert.equal(res.headers.get('access-control-allow-origin'), origin);
});

describe('requests from another place', () => {
  for (const [label, headers] of OTHERS) {
    test(`${label}: preflight and change are refused, and nothing is created`, async () => {
      const preflight = await ctx.api(null, 'OPTIONS', '/api/documents', undefined, { ...headers, 'access-control-request-method': 'POST' });
      assert.equal(preflight.status, 403);
      assertNotAllowed(preflight.headers);

      const res = await create(ctx.ada, headers);
      assert.equal(res.status, 403);
      assertNotAllowed(res.headers);
      assert.equal(await documentCount(), 0);
    });
  }

  test('a change with neither header (not a browser) is allowed, without allow headers', async () => {
    const res = await create(ctx.ada);
    assert.equal(res.status, 201);
    assertNotAllowed(res.headers);
  });
});
