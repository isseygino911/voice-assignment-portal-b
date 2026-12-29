import express from 'express';
import { errorHandler } from './middleware/errorHandler.js';
import { requireApproved, requireUser } from './middleware/requireUser.js';
import { ourSite } from './middleware/ourSite.js';
import { createActivityRouter } from './routes/activity.js';
import { createAuthRouter } from './routes/auth.js';
import { createDocumentsRouter } from './routes/documents.js';
import { createFilesRouter } from './routes/files.js';
import { createPeopleRouter } from './routes/people.js';

const createApp = () => {
  const app = express();
  if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1);
  app.use(ourSite);
  app.get('/api/health', (req, res) => res.json({ ok: true }));
  app.use('/api/auth', express.json(), createAuthRouter());
  app.use(requireUser, requireApproved, express.json({ limit: '5mb' }));
  app.use('/api/documents', createDocumentsRouter());
  app.use('/api/files', createFilesRouter());
  app.use('/api/people', createPeopleRouter());
  app.use('/api/activity', createActivityRouter());
  app.use(errorHandler);
  return app;
};

export { createApp };
