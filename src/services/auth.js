import { pool, withTransaction } from '../db.js';
import { HttpError } from '../lib/http.js';
import { hashPassword, verifyPassword } from '../lib/password.js';
import { SESSION_MAX_AGE_SECONDS } from '../lib/session.js';
import { hashToken, randomToken } from '../lib/tokens.js';
import { record } from './activity.js';
import { sendPasswordResetEmail, sendVerificationEmail } from './mailer.js';

const TOKEN_TTL_SECONDS = { verify: 24 * 60 * 60, reset: 60 * 60 };
const RENEW_AFTER_SECONDS = 60 * 60;
const INVALID_LINK = 'This link is invalid or has expired';
const BAD_CREDENTIALS = 'Incorrect email or password';

const publicUser = ({ id, email, name, role, status }) => ({ id, email, name, role, status });

const findUserByEmail = async (email) => (await pool.query('SELECT * FROM users WHERE email = ?', [email]))[0][0];

// Returns a fresh token and invalidates the user's earlier unused ones of that type.
const issueToken = (userId, type) =>
  withTransaction(async (connection) => {
    const token = randomToken();
    await connection.query('UPDATE auth_tokens SET used_at = NOW() WHERE user_id = ? AND type = ? AND used_at IS NULL', [userId, type]);
    await connection.query(
      'INSERT INTO auth_tokens (user_id, type, token_hash, expires_at) VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND))',
      [userId, type, hashToken(token), TOKEN_TTL_SECONDS[type]],
    );
    return token;
  });

// Marks a valid token used and returns its user id. Single use.
const consumeToken = async (connection, type, token) => {
  const [rows] = await connection.query(
    'SELECT id, user_id FROM auth_tokens WHERE token_hash = ? AND type = ? AND used_at IS NULL AND expires_at > NOW() FOR UPDATE',
    [hashToken(token), type],
  );
  if (!rows[0]) throw new HttpError(400, INVALID_LINK);
  await connection.query('UPDATE auth_tokens SET used_at = NOW() WHERE id = ?', [rows[0].id]);
  return rows[0].user_id;
};

const createSession = (userId, details) =>
  withTransaction(async (connection) => {
    const token = randomToken();
    await connection.query('DELETE FROM sessions WHERE expires_at <= NOW()');
    await connection.query('INSERT INTO sessions (user_id, token_hash, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND))', [
      userId,
      hashToken(token),
      SESSION_MAX_AGE_SECONDS,
    ]);
    await record(connection, { userId, action: 'account.login', aboutId: userId, details });
    return token;
  });

const logout = (token) =>
  withTransaction(async (connection) => {
    const [[session]] = await connection.query('SELECT id, user_id AS userId FROM sessions WHERE token_hash = ? FOR UPDATE', [hashToken(token)]);
    if (!session) return;
    await connection.query('DELETE FROM sessions WHERE id = ?', [session.id]);
    await record(connection, { userId: session.userId, action: 'account.logout', aboutId: session.userId });
  });

// Returns { user, renewed } for a live session token, or undefined. A session in use never runs out, so nobody is
// signed out in the middle of an essay. Whoever renews it must also renew the cookie.
const findUserBySession = async (token, { renew = true } = {}) => {
  const [[row]] = await pool.query(
    `SELECT users.*, sessions.id AS session_id, TIMESTAMPDIFF(SECOND, NOW(), sessions.expires_at) AS seconds_left
     FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.token_hash = ? AND sessions.expires_at > NOW()`,
    [hashToken(token)],
  );
  if (!row) return undefined;
  const renewed = renew && row.seconds_left < SESSION_MAX_AGE_SECONDS - RENEW_AFTER_SECONDS;
  if (renewed) await pool.query('UPDATE sessions SET expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND) WHERE id = ?', [SESSION_MAX_AGE_SECONDS, row.session_id]);
  return { user: publicUser(row), renewed };
};

// Mail is sent in the background so a mail outage can't fail the request (or reveal which accounts exist).
const sendQuietly = (send, to, token) => send(to, token).catch((err) => console.error(`Could not send mail to ${to}: ${err.message}`));

const insertUser = async (connection, columns, details) => {
  const [{ insertId: id }] = await connection.query('INSERT INTO users SET ?', [columns]);
  await record(connection, { userId: id, action: 'account.created', aboutId: id, details });
  return id;
};

const signup = async ({ email, password, name }) => {
  const passwordHash = await hashPassword(password);
  let id;
  try {
    id = await withTransaction((connection) => insertUser(connection, { email, name, password_hash: passwordHash }, { with: 'email' }));
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') throw new HttpError(409, 'An account with this email already exists');
    throw err;
  }
  sendQuietly(sendVerificationEmail, email, await issueToken(id, 'verify'));
};

const verifyEmail = (token) =>
  withTransaction(async (connection) => {
    const userId = await consumeToken(connection, 'verify', token);
    await connection.query('UPDATE users SET email_verified = 1 WHERE id = ?', [userId]);
    await record(connection, { userId, action: 'account.verified', aboutId: userId });
  });

const resendVerification = async (email) => {
  const user = await findUserByEmail(email);
  if (user && !user.email_verified) sendQuietly(sendVerificationEmail, user.email, await issueToken(user.id, 'verify'));
};

// Returns { user, token } for a new session.
const login = async ({ email, password }) => {
  const user = await findUserByEmail(email);
  const fail = (details) => record(pool, { userId: null, action: 'account.login_failed', aboutId: user.id, details });
  if (!user?.password_hash || !(await verifyPassword(password, user.password_hash))) {
    if (user) await fail();
    throw new HttpError(401, BAD_CREDENTIALS);
  }
  if (!user.email_verified) {
    await fail({ reason: 'Email not confirmed' });
    throw new HttpError(403, 'Confirm your email before signing in', { code: 'email_not_verified' });
  }
  return { user: publicUser(user), token: await createSession(user.id, { with: 'email' }) };
};

const forgotPassword = async (email) => {
  const user = await findUserByEmail(email);
  if (user) sendQuietly(sendPasswordResetEmail, user.email, await issueToken(user.id, 'reset'));
};

const resetPassword = async ({ token, password }) => {
  const passwordHash = await hashPassword(password);
  await withTransaction(async (connection) => {
    const userId = await consumeToken(connection, 'reset', token);
    await connection.query('UPDATE users SET password_hash = ?, email_verified = 1 WHERE id = ?', [passwordHash, userId]);
    await connection.query('DELETE FROM sessions WHERE user_id = ?', [userId]);
    await record(connection, { userId, action: 'account.password_reset', aboutId: userId });
  });
};

// Signs in with a verified Google profile, linking to an existing same-email account. Linking an unverified password
// account drops its password: whoever signed up with that email has not proven they own it.
const signInWithGoogle = async ({ sub, email, name }) => {
  const id = await withTransaction(async (connection) => {
    const [[known]] = await connection.query('SELECT id FROM users WHERE google_id = ?', [sub]);
    if (known) return known.id;
    const [[user]] = await connection.query('SELECT id, google_id FROM users WHERE email = ? FOR UPDATE', [email]);
    if (user?.google_id) throw new Error('Email belongs to another Google account');
    if (!user) return insertUser(connection, { email, name, google_id: sub, email_verified: 1 }, { with: 'google' });
    await connection.query(
      'UPDATE users SET google_id = ?, password_hash = IF(email_verified, password_hash, NULL), email_verified = 1 WHERE id = ?',
      [sub, user.id],
    );
    await record(connection, { userId: user.id, action: 'account.google_linked', aboutId: user.id });
    return user.id;
  });
  return createSession(id, { with: 'google' });
};

export { findUserBySession, createSession, signup, verifyEmail, resendVerification, login, logout, forgotPassword, resetPassword, signInWithGoogle };
