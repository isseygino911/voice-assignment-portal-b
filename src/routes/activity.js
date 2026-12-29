import { Router } from 'express';
import * as controller from '../controllers/activity.js';
import { requireRole } from '../middleware/requireUser.js';

const createActivityRouter = () => {
  const router = Router();
  router.get('/', requireRole('admin', 'teacher'), controller.list);
  return router;
};

export { createActivityRouter };
