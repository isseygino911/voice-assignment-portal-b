import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setupSuite } from './helpers.js';

process.env.APP_URL = 'http://app.test';
process.env.GOOGLE_CLIENT_ID = 'test-client';
process.env.GOOGLE_CLIENT_SECRET = 'test-secret';
process.env.GOOGLE_REDIRECT_URI = 'http://app.test/api/auth/google/callback';
delete process.env.RATE_LIMIT_MAX;

const ctx = setupSuite();

const PASSWORD = 'correct horse battery';
const EMAIL = 'zoe@example.test';

const auth = (path, body, user = null) => ctx.api(user, 'POST', `/api/auth/${path}`, body);
const signup = (extra) => auth('signup', { email: EMAIL, password: PASSWORD, name: 'Zoe', ...extra });
const login = (password = PASSWORD, email = EMAIL) => auth('login', { email, password });
const linkToken = () => ctx.outbox.at(-1).text.match(/token=([\w-]+)/)[1];
const zoe = async () => (await ctx.rows('SELECT * FROM users WHERE email = ?', [EMAIL]))[0];
const setCookieFor = (res, name) => res.headers.getSetCookie().find((cookie) => cookie.startsWith(`${name}=`) && !cookie.startsWith(`${name}=;`));
const sessionOf = (res) => setCookieFor(res, 'session').split(';')[0];
const me = (cookie) => ctx.api(cookie, 'GET', '/api/auth/me');

const register = async () => {
  assert.equal((await signup()).status, 201);
  assert.equal((await auth('verify-email', { token: linkToken() })).status, 200);
};

const signIn = async (password) => {
  const res = await login(password);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return sessionOf(res);
};

const GATED = [
  ['GET', '/api/documents'],
  ['POST', '/api/documents'],
  ['GET', '/api/files'],
  ['POST', '/api/files'],
  ['GET', '/api/people'],
  ['GET', '/api/activity'],
];

describe('signup and login', () => {
  test('signup is open, ignores role and status in the body, and mails a confirmation link', async () => {
    assert.equal((await signup({ role: 'admin', status: 'approved', email_verified: 1 })).status, 201);
    const user = await zoe();
    assert.deepEqual([user.role, user.status, Boolean(user.email_verified)], ['student', 'pending', false]);
    assert.equal(ctx.outbox.length, 1);
    assert.equal(ctx.outbox[0].to, EMAIL);
    assert.ok(linkToken());
  });

  test('a duplicate email gets 409', async () => {
    await signup();
    assert.equal((await signup({ email: EMAIL.toUpperCase() })).status, 409);
  });

  test('login needs a confirmed email', async () => {
    await signup();
    const res = await login();
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'email_not_verified');
    assert.deepEqual(res.headers.getSetCookie(), []);
  });

  test('a wrong password and an unknown email look the same', async () => {
    await register();
    const wrong = await login('not the password');
    const unknown = await login(PASSWORD, 'nobody@example.test');
    assert.equal(wrong.status, 401);
    assert.equal(unknown.status, 401);
    assert.deepEqual(wrong.body, unknown.body);
  });

  test('a new account signs in while pending, with an httpOnly SameSite=Lax cookie, and reaches only itself', async () => {
    await register();
    const res = await login();
    assert.match(setCookieFor(res, 'session'), /;\s*HttpOnly/i);
    assert.match(setCookieFor(res, 'session'), /;\s*SameSite=Lax/i);
    const mine = await me(sessionOf(res));
    assert.equal(mine.status, 200);
    assert.equal(mine.body.user.status, 'pending');
  });

  for (const [method, path] of GATED) {
    test(`${method} ${path}: 403 pending for a pending person, 401 signed out`, async () => {
      const pending = await ctx.api(ctx.pending, method, path);
      assert.equal(pending.status, 403);
      assert.equal(pending.body.code, 'pending');
      assert.equal((await ctx.api(null, method, path)).status, 401);
    });
  }

  test('GET /api/auth/me signed out gets 401', async () => {
    assert.equal((await me(null)).status, 401);
  });
});

describe('links', () => {
  const links = {
    verify: { request: () => signup(), use: (token) => auth('verify-email', { token }) },
    reset: {
      request: () => auth('forgot-password', { email: 'ada@example.test' }),
      use: (token) => auth('reset-password', { token, password: 'a new password' }),
    },
  };

  for (const [type, { request, use }] of Object.entries(links)) {
    test(`a ${type} link works once`, async () => {
      await request();
      const token = linkToken();
      assert.equal((await use(token)).status, 200);
      assert.equal((await use(token)).status, 400);
    });

    test(`an expired ${type} link is refused`, async () => {
      await request();
      await ctx.rows('UPDATE auth_tokens SET expires_at = NOW() - INTERVAL 1 MINUTE');
      assert.equal((await use(linkToken())).status, 400);
    });
  }

  test("an address that only looks like someone else's gets none of their links", async () => {
    await register();
    const lookalike = EMAIL.replace('example', 'éxample');
    ctx.outbox.length = 0;
    for (const action of ['forgot-password', 'resend-verification']) assert.equal((await auth(action, { email: lookalike })).status, 200);
    assert.equal((await auth('login', { email: lookalike, password: PASSWORD })).status, 401);
    assert.equal(ctx.outbox.length, 0);
  });

  test('a password reset signs out every session and replaces the password', async () => {
    await register();
    const sessions = [await signIn(), await signIn()];
    await auth('forgot-password', { email: EMAIL });
    assert.equal((await auth('reset-password', { token: linkToken(), password: 'a new password' })).status, 200);
    for (const cookie of sessions) assert.equal((await me(cookie)).status, 401);
    assert.equal((await login()).status, 401);
    await signIn('a new password');
  });
});

describe('sessions', () => {
  const secondsLeft = async () =>
    (await ctx.rows('SELECT TIMESTAMPDIFF(SECOND, NOW(), expires_at) AS s FROM sessions WHERE user_id = ?', [ctx.ada]))[0].s;
  const expireIn = (hours) => ctx.rows('UPDATE sessions SET expires_at = NOW() + INTERVAL ? HOUR WHERE user_id = ?', [hours, ctx.ada]);

  test('logout ends the session on the server', async () => {
    await register();
    const cookie = await signIn();
    assert.equal((await auth('logout', undefined, cookie)).status, 204);
    assert.equal((await me(cookie)).status, 401);
  });

  test('a session with under 23 hours left is renewed on use', async () => {
    await expireIn(22);
    const res = await me(ctx.ada);
    assert.equal(res.status, 200);
    assert.ok(setCookieFor(res, 'session'));
    assert.ok((await secondsLeft()) > 23 * 60 * 60);
  });

  test('a fresh session is not renewed', async () => {
    const before = await secondsLeft();
    const res = await me(ctx.ada);
    assert.equal(res.status, 200);
    assert.deepEqual(res.headers.getSetCookie(), []);
    assert.ok((await secondsLeft()) <= before);
  });

  test('an expired session gets 401', async () => {
    await expireIn(-1);
    assert.equal((await me(ctx.ada)).status, 401);
  });
});

describe('cross-site requests and rate limit', () => {
  for (const site of ['cross-site', 'same-site', 'none']) {
    test(`a change sent with sec-fetch-site ${site} gets 403 and does nothing`, async () => {
      const headers = { 'sec-fetch-site': site };
      const created = await ctx.api(null, 'POST', '/api/auth/signup', { email: EMAIL, password: PASSWORD, name: 'Zoe' }, headers);
      assert.equal(created.status, 403);
      assert.equal(await zoe(), undefined);
      assert.equal((await ctx.api(ctx.ada, 'POST', '/api/documents', { title: 'Essay' }, headers)).status, 403);
      assert.equal((await ctx.api(ctx.alex, 'PUT', `/api/people/${ctx.ada}/teachers`, { teacherIds: [] }, headers)).status, 403);
    });
  }

  test('same-origin changes and cross-site reads are allowed', async () => {
    const created = await ctx.api(ctx.ada, 'POST', '/api/documents', { title: 'Essay' }, { 'sec-fetch-site': 'same-origin' });
    assert.equal(created.status, 201);
    assert.equal((await ctx.api(ctx.ada, 'GET', '/api/documents', undefined, { 'sec-fetch-site': 'cross-site' })).status, 200);
  });

  test('the 11th login for one email gets 429, other emails are unaffected', async () => {
    for (let i = 0; i < 10; i += 1) assert.equal((await login(PASSWORD, i % 2 ? EMAIL : EMAIL.toUpperCase())).status, 401);
    assert.equal((await login()).status, 429);
    assert.equal((await login(PASSWORD, 'other@example.test')).status, 401);
  });
});

describe('Google sign-in', () => {
  const realFetch = globalThis.fetch;

  // Only Google's token endpoint is faked; the test's own requests still go through.
  const stubGoogle = (t, claims = {}) =>
    t.mock.method(globalThis, 'fetch', (url, options) => {
      if (String(url) !== 'https://oauth2.googleapis.com/token') return realFetch(url, options);
      const payload = {
        iss: 'https://accounts.google.com',
        aud: 'test-client',
        exp: Math.floor(Date.now() / 1000) + 600,
        sub: 'google-sub-1',
        email: EMAIL,
        email_verified: true,
        name: 'Zoe Google',
        ...claims,
      };
      return Response.json({ id_token: `header.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.signature` });
    });

  const googleSignIn = async ({ state: forged } = {}) => {
    const start = await ctx.api(null, 'GET', '/api/auth/google');
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const cookie = setCookieFor(start, 'g_oauth').split(';')[0];
    return ctx.api(cookie, 'GET', `/api/auth/google/callback?code=auth-code&state=${forged ?? state}`);
  };

  const assertSignedIn = async (res) => {
    assert.equal(res.status, 302);
    assert.doesNotMatch(res.headers.get('location'), /error=/);
    const mine = await me(sessionOf(res));
    assert.equal(mine.status, 200);
    return mine.body.user;
  };

  test('a new person becomes a pending student', async (t) => {
    stubGoogle(t);
    const user = await assertSignedIn(await googleSignIn());
    assert.deepEqual([user.email, user.role, user.status], [EMAIL, 'student', 'pending']);
  });

  test('links to a confirmed account with the same email, keeping its password', async (t) => {
    await register();
    const { id } = await zoe();
    stubGoogle(t);
    assert.equal((await assertSignedIn(await googleSignIn())).id, id);
    await signIn();
  });

  test('linking an unconfirmed password account removes its password', async (t) => {
    await signup();
    const { id } = await zoe();
    stubGoogle(t);
    assert.equal((await assertSignedIn(await googleSignIn())).id, id);
    assert.equal((await login()).status, 401);
  });

  for (const [label, claims, options] of [
    ['the state is wrong', {}, { state: 'forged' }],
    ['the email is unverified', { email_verified: false }, {}],
  ]) {
    test(`redirects with ?error= and no session when ${label}`, async (t) => {
      stubGoogle(t, claims);
      const res = await googleSignIn(options);
      assert.equal(res.status, 302);
      assert.match(res.headers.get('location'), /\?error=/);
      assert.equal(setCookieFor(res, 'session'), undefined);
      assert.equal(await zoe(), undefined);
    });
  }

  test('without GOOGLE_CLIENT_ID, redirects to ?error=google_off', async (t) => {
    const id = process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_ID;
    t.after(() => {
      process.env.GOOGLE_CLIENT_ID = id;
    });
    const res = await ctx.api(null, 'GET', '/api/auth/google');
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /\?error=google_off$/);
  });
});
