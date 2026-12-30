import { CONTENT_TYPE } from '../lib/docx.js';
import { HttpError } from '../lib/http.js';
import { SESSION_COOKIE, readCookie } from '../lib/session.js';
import { whole } from '../lib/validate.js';
import { mayOpen } from '../services/access.js';
import { record } from '../services/activity.js';
import { findUserBySession } from '../services/auth.js';
import * as documents from '../services/documents.js';
import * as live from '../services/live.js';
import { pool } from '../db.js';

const MAX_STEPS = 2000;

const docId = (req) => whole(req.params.id, 'document');
// "<user id>-<random>". An edit under someone else's client id would look to their editor like its own, already saved.
const clientId = (req) => {
  const value = req.body?.clientId;
  if (typeof value !== 'string' || !/^\d+-[\w-]{1,40}$/.test(value) || !value.startsWith(`${req.user.id}-`)) {
    throw new HttpError(400, 'Invalid client');
  }
  return value;
};
const title = (value) => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > 200) throw new HttpError(400, 'Enter a title of up to 200 characters');
  return text;
};

// Runs before every route on one document.
const checkAccess = async (req, res, next) => {
  req.ownerId = await documents.ownerFor(docId(req), req.user);
  next();
};
const logView = (req, action) => record(pool, { userId: req.user.id, action, aboutId: req.ownerId, documentId: docId(req) });

const list = async (req, res) => res.json(await documents.listDocuments(req.user));

const create = async (req, res) => {
  res.status(201).json(await documents.createDocument({ title: title(req.body?.title), userId: req.user.id }));
};

const get = async (req, res) => {
  const document = await documents.getDocument(docId(req), req.user.id);
  await logView(req, 'document.opened');
  res.json({ ...document, me: req.user.id });
};

const liveStream = (req, res) => {
  const token = readCookie(req, SESSION_COOKIE);
  const isAllowed = async () => {
    const session = await findUserBySession(token, { renew: false });
    return session?.user.status === 'approved' && mayOpen(session.user, req.ownerId);
  };
  live.join(docId(req), { userId: req.user.id, isAllowed }, res);
};

const cursor = async (req, res) => {
  const { anchor, head } = req.body ?? {};
  live.send(docId(req), 'cursor', {
    clientId: clientId(req),
    userId: req.user.id,
    name: req.user.name,
    anchor: whole(anchor, 'cursor'),
    head: whole(head, 'cursor'),
  });
  res.sendStatus(204);
};

const steps = async (req, res) => res.json({ steps: await documents.stepsSince(docId(req), whole(req.query.since, 'version')) });

const append = async (req, res) => {
  const { version, steps: items } = req.body ?? {};
  if (!Array.isArray(items) || !items.length || items.length > MAX_STEPS) throw new HttpError(400, 'Invalid steps');
  res.json(
    await documents.appendSteps(docId(req), { userId: req.user.id, clientId: clientId(req), version: whole(version, 'version'), steps: items }),
  );
};

const resolve = async (req, res) => {
  const { ids, accept, pick } = req.body ?? {};
  const valid = ids === 'all' || (Array.isArray(ids) && ids.length && ids.every((id) => typeof id === 'string'));
  const isPick = Number.isInteger(pick) && pick >= 0 && ids !== 'all' && accept === undefined;
  if (!valid || !(isPick || (typeof accept === 'boolean' && pick === undefined))) throw new HttpError(400, 'Invalid suggestions');
  res.json(await documents.resolve(docId(req), { userId: req.user.id, clientId: clientId(req), ids, accept, pick }));
};

const suggestions = async (req, res) => res.json({ suggestions: await documents.suggestionRecords(docId(req)) });

const history = async (req, res) => {
  const versions = await documents.listVersions(docId(req));
  await logView(req, 'document.history_viewed');
  res.json({ versions });
};

const diff = async (req, res) => {
  res.json({ paragraphs: await documents.diff(docId(req), whole(req.query.from, 'version'), whole(req.query.to, 'version')) });
};

const nameVersion = async (req, res) => {
  const name = req.body?.name ? title(req.body.name).slice(0, 100) : null;
  await documents.nameVersion(docId(req), whole(req.params.version, 'version'), name, req.user.id);
  res.sendStatus(204);
};

const restore = async (req, res) => {
  res.json(await documents.restore(docId(req), whole(req.params.version, 'version'), req.user.id));
};

const cleanCopies = async (req, res) => {
  const copies = await documents.cleanCopies(docId(req), req.user);
  await logView(req, 'document.copies_viewed');
  res.json(copies);
};

const exportWord = async (req, res) => {
  const file = await documents.exportWord(docId(req), req.user);
  await logView(req, 'document.exported');
  res.type(CONTENT_TYPE).send(file);
};

const copy = async (req, res) => {
  res.status(201).json(await documents.copy(docId(req), whole(req.params.version, 'version'), req.user.id));
};

export { checkAccess, list, create, get, liveStream as live, cursor, steps, append, resolve, suggestions, history, diff, nameVersion, restore, copy, cleanCopies, exportWord };
