import { Router } from 'express';
import * as controller from '../controllers/people.js';
import { requireRole } from '../middleware/requireUser.js';

const createPeopleRouter = () => {
  const router = Router();
  router.use(requireRole('admin'));
  router.get('/', controller.list);
  router.post('/:id/approve', controller.approve);
  router.put('/:id/teachers', controller.setTeachers);
  return router;
};

export { createPeopleRouter };
