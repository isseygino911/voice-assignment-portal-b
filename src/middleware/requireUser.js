import { HttpError } from '../lib/http.js';
import { SESSION_COOKIE, SESSION_MAX_AGE_SECONDS, readCookie, setCookie } from '../lib/session.js';
import { findUserBySession } from '../services/auth.js';

// Loads the user on every request, so a changed role or a revoked session applies at once.
const requireUser = async (req, res, next) => {
  const token = readCookie(req, SESSION_COOKIE);
  const session = token && (await findUserBySession(token));
  if (!session) throw new HttpError(401, 'Sign in to continue');
  if (session.renewed) setCookie(res, SESSION_COOKIE, token, SESSION_MAX_AGE_SECONDS);
  req.user = session.user;
  next();
};

const requireApproved = (req, res, next) => {
  if (req.user.status !== 'approved') throw new HttpError(403, 'An admin has to approve your account first', { code: 'pending' });
  next();
};

const requireRole = (...roles) => (req, res, next) => {
  if (!roles.includes(req.user.role)) throw new HttpError(403, 'You do not have access to this');
  next();
};

export { requireUser, requireApproved, requireRole };
