import { Router } from 'express';
import * as controller from '../controllers/files.js';

const createFilesRouter = () => {
  const router = Router();
  router.get('/', controller.list);
  router.post('/', controller.start);
  router.post('/:id/finish', controller.finish);
  router.post('/:id/open', controller.open);
  router.post('/:id/download', controller.download);
  return router;
};

export { createFilesRouter };
