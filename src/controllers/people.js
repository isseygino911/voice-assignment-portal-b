import { HttpError } from '../lib/http.js';
import { whole } from '../lib/validate.js';
import * as people from '../services/people.js';

const list = async (req, res) => res.json({ people: await people.list() });

const listVisible = async (req, res) => res.json({ people: await people.listVisible(req.user) });

const approve = async (req, res) => {
  await people.approve(whole(req.params.id, 'person'), req.user.id);
  res.sendStatus(204);
};

const setTeachers = async (req, res) => {
  const ids = req.body?.teacherIds;
  if (!Array.isArray(ids) || ids.length > 100) throw new HttpError(400, 'Invalid teachers');
  await people.setTeachers(whole(req.params.id, 'person'), ids.map((id) => whole(id, 'teacher')), req.user.id);
  res.sendStatus(204);
};

export { list, listVisible, approve, setTeachers };
