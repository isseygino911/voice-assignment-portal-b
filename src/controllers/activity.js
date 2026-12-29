import { HttpError } from '../lib/http.js';
import { text, whole } from '../lib/validate.js';
import * as activity from '../services/activity.js';

const date = (value) => {
  if (!value) return null;
  const parsed = new Date(text(value));
  if (Number.isNaN(parsed.getTime())) throw new HttpError(400, 'Invalid date');
  return parsed;
};
const id = (value, label) => (value ? whole(value, label) : null);

const list = async (req, res) => {
  const { person, action, from, to, before } = req.query;
  res.json(await activity.list(req.user, { person: id(person, 'person'), action: text(action), from: date(from), to: date(to), before: id(before, 'page') }));
};

export { list };
