import { Router } from 'express';
import * as controller from '../controllers/auth.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { requireUser } from '../middleware/requireUser.js';

// A whole class can share one address, so that limit is much looser than the one per account.
const PER_ADDRESS = 100;

// Built per app so every createApp() starts with fresh rate-limit counters.
const createAuthRouter = () => {
  const router = Router();
  const perIp = () => rateLimit((req) => req.ip, PER_ADDRESS);
  const perEmail = () => rateLimit((req) => controller.normalizeEmail(req.body?.email));

  router.post('/signup', perIp(), controller.signup);
  router.post('/verify-email', perIp(), controller.verifyEmail);
  router.post('/resend-verification', perIp(), perEmail(), controller.resendVerification);
  router.post('/login', perIp(), perEmail(), controller.login);
  router.post('/logout', controller.logout);
  router.get('/me', requireUser, controller.me);
  router.post('/forgot-password', perIp(), perEmail(), controller.forgotPassword);
  router.post('/reset-password', perIp(), controller.resetPassword);
  router.get('/google', controller.googleStart);
  router.get('/google/callback', controller.googleCallback);

  return router;
};

export { createAuthRouter };
