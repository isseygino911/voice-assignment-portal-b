import { HttpError } from '../lib/http.js';
import { SESSION_COOKIE, SESSION_MAX_AGE_SECONDS, clearCookie, readCookie, setCookie } from '../lib/session.js';
import { parseString, text } from '../lib/validate.js';
import * as auth from '../services/auth.js';
import { createGoogleAuthRequest, fetchGoogleProfile, statesMatch } from '../services/google.js';

const GOOGLE_COOKIE = 'g_oauth';
const GOOGLE_COOKIE_MAX_AGE_SECONDS = 10 * 60;

const normalizeEmail = (value) => text(value).trim().toLowerCase();

const parseEmail = (value) => {
  const email = normalizeEmail(value);
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Enter a valid email address');
  return email;
};

const parsePassword = (value) => {
  const password = text(value);
  if (password.length < 8 || password.length > 128) throw new HttpError(400, 'Password must be 8 to 128 characters');
  return password;
};

const parseToken = (value) => {
  const token = text(value);
  if (!token) throw new HttpError(400, 'This link is invalid or has expired');
  return token;
};

const startSession = (res, token) => setCookie(res, SESSION_COOKIE, token, SESSION_MAX_AGE_SECONDS);

const signup = async (req, res) => {
  await auth.signup({ email: parseEmail(req.body?.email), password: parsePassword(req.body?.password), name: parseString('Name', 80)(req.body?.name) });
  res.status(201).json({ message: 'Check your email for a link to confirm your address' });
};

const verifyEmail = async (req, res) => {
  await auth.verifyEmail(parseToken(req.body?.token));
  res.json({ message: 'Email confirmed. You can sign in now.' });
};

const resendVerification = async (req, res) => {
  await auth.resendVerification(parseEmail(req.body?.email));
  res.json({ message: 'If that account needs confirming, we sent a new link' });
};

const login = async (req, res) => {
  const { user, token } = await auth.login({ email: normalizeEmail(req.body?.email), password: text(req.body?.password) });
  startSession(res, token);
  res.json({ user });
};

const logout = async (req, res) => {
  const token = readCookie(req, SESSION_COOKIE);
  if (token) await auth.logout(token);
  clearCookie(res, SESSION_COOKIE);
  res.sendStatus(204);
};

const me = (req, res) => res.json({ user: req.user });

const forgotPassword = async (req, res) => {
  await auth.forgotPassword(parseEmail(req.body?.email));
  res.json({ message: 'If that email has an account, we sent a link to choose a new password' });
};

const resetPassword = async (req, res) => {
  await auth.resetPassword({ token: parseToken(req.body?.token), password: parsePassword(req.body?.password) });
  res.json({ message: 'Password changed. You can sign in now.' });
};

const googleStart = (req, res) => {
  if (!process.env.GOOGLE_CLIENT_ID) return res.redirect(`${process.env.APP_URL}/?error=google_off`);
  const { state, verifier, url } = createGoogleAuthRequest();
  setCookie(res, GOOGLE_COOKIE, `${state}.${verifier}`, GOOGLE_COOKIE_MAX_AGE_SECONDS);
  res.redirect(url);
};

const googleCallback = async (req, res) => {
  const [state, verifier] = (readCookie(req, GOOGLE_COOKIE) ?? '').split('.');
  clearCookie(res, GOOGLE_COOKIE);
  try {
    if (!statesMatch(state, req.query.state) || !verifier || typeof req.query.code !== 'string') throw new Error('Invalid Google sign-in state');
    startSession(res, await auth.signInWithGoogle(await fetchGoogleProfile(req.query.code, verifier)));
    res.redirect(`${process.env.APP_URL}/`);
  } catch (err) {
    console.error(`Google sign-in failed: ${err.message}`);
    res.redirect(`${process.env.APP_URL}/?error=${err.reason ?? 'google'}`);
  }
};

export { normalizeEmail, signup, verifyEmail, resendVerification, login, logout, me, forgotPassword, resetPassword, googleStart, googleCallback };
