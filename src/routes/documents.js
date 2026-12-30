import { Router } from 'express';
import * as controller from '../controllers/documents.js';

const createDocumentsRouter = () => {
  const router = Router();
  router.get('/', controller.list);
  router.post('/', controller.create);
  router.use('/:id', controller.checkAccess);
  router.get('/:id', controller.get);
  router.get('/:id/live', controller.live);
  router.post('/:id/cursor', controller.cursor);
  router.get('/:id/steps', controller.steps);
  router.post('/:id/steps', controller.append);
  router.post('/:id/resolve', controller.resolve);
  router.get('/:id/suggestions', controller.suggestions);
  router.get('/:id/clean-copies', controller.cleanCopies);
  router.post('/:id/export', controller.exportWord);
  router.get('/:id/history', controller.history);
  router.get('/:id/history/diff', controller.diff);
  router.put('/:id/history/:version/name', controller.nameVersion);
  router.post('/:id/history/:version/restore', controller.restore);
  router.post('/:id/history/:version/copy', controller.copy);

  return router;
};

export { createDocumentsRouter };
