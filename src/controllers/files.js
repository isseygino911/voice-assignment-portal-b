import { HttpError } from '../lib/http.js';
import { parseString, whole } from '../lib/validate.js';
import * as files from '../services/files.js';

const MAX_BYTES = 20 * 1024 * 1024;

const list = async (req, res) => res.json({ files: await files.list(req.user) });

const start = async (req, res) => {
  const name = parseString('File name', 200)(req.body?.name);
  const { size } = req.body;
  if (!/\.docx$/i.test(name)) throw new HttpError(400, 'Only Word files (.docx) can be uploaded');
  if (!Number.isInteger(size) || size < 1 || size > MAX_BYTES) throw new HttpError(400, 'Files can be up to 20 MB');
  res.status(201).json(await files.start({ name, size }, req.user.id));
};

const finish = async (req, res) => {
  await files.finish(whole(req.params.id, 'file'), req.user.id);
  res.sendStatus(204);
};

const open = async (req, res) => res.json({ documentId: await files.openInEditor(whole(req.params.id, 'file'), req.user) });

const download = async (req, res) => res.json({ url: await files.download(whole(req.params.id, 'file'), req.user) });

export { list, start, finish, open, download };
