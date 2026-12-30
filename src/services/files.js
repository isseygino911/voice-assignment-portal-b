import { randomUUID } from 'node:crypto';
import { pool, withTransaction } from '../db.js';
import { CONTENT_TYPE } from '../lib/docx.js';
import { HttpError } from '../lib/http.js';
import { mayOpen, ownersFor } from './access.js';
import { record } from './activity.js';
import { insertDocument } from './documents.js';
import * as storage from './storage.js';
import { readWordFile } from './wordImport.js';

const list = async (viewer) => {
  const [condition, values] = ownersFor(viewer, 'f.owner_id');
  const [files] = await pool.query(
    `SELECT f.id, f.name, f.size, f.uploaded_at AS uploadedAt, f.document_id AS documentId, f.owner_id AS ownerId, u.name AS owner
     FROM files f JOIN users u ON u.id = f.owner_id WHERE f.uploaded_at IS NOT NULL AND ${condition} ORDER BY f.id DESC`,
    values,
  );
  return files;
};

// shortcut: uploads that never finish leave a row and maybe an object, clean them up if they pile up
const start = async ({ name, size }, userId) => {
  const key = `files/${randomUUID()}.docx`;
  const uploadUrl = await storage.uploadUrl({ key, contentType: CONTENT_TYPE, size });
  const [{ insertId: id }] = await pool.query('INSERT INTO files (owner_id, s3_key, name, size) VALUES (?, ?, ?, ?)', [userId, key, name, size]);
  return { id, uploadUrl, contentType: CONTENT_TYPE };
};

const find = async (id) => {
  const [[file]] = await pool.query('SELECT id, owner_id AS ownerId, s3_key AS `key`, name, size, uploaded_at AS uploadedAt, document_id AS documentId FROM files WHERE id = ?', [id]);
  return file;
};

const finish = async (id, userId) => {
  const file = await find(id);
  if (file?.ownerId !== userId) throw new HttpError(404, 'File not found');
  if (file.uploadedAt) return;
  if ((await storage.storedSize(file.key)) !== file.size) throw new HttpError(409, 'The file did not arrive. Try again.');
  await withTransaction(async (connection) => {
    const [{ affectedRows }] = await connection.query('UPDATE files SET uploaded_at = NOW(3) WHERE id = ? AND uploaded_at IS NULL', [id]);
    if (affectedRows) await record(connection, { userId, action: 'file.uploaded', aboutId: userId, fileId: id });
  });
};

const findFor = async (id, viewer) => {
  const file = await find(id);
  if (!file?.uploadedAt || !(await mayOpen(viewer, file.ownerId))) throw new HttpError(404, 'File not found');
  return file;
};

// Opens a Word file as a document, made the first time and shared by everyone after that. It belongs to the file's
// owner whoever opens it, so a teacher can suggest on it and the student decides.
const openInEditor = async (id, viewer) => {
  const file = await findFor(id, viewer);
  if (file.documentId) return file.documentId;
  const { content, leftOut } = await readWordFile(await storage.read(file.key));
  return withTransaction(async (connection) => {
    const [[current]] = await connection.query('SELECT document_id AS documentId FROM files WHERE id = ? FOR UPDATE', [id]);
    if (current.documentId) return current.documentId;
    const title = file.name.replace(/\.docx$/i, '').trim() || 'Untitled';
    const created = await insertDocument(connection, { title, userId: file.ownerId, content });
    await connection.query('UPDATE files SET document_id = ?, left_out = ? WHERE id = ?', [created.id, JSON.stringify(leftOut), id]);
    await record(connection, { userId: viewer.id, action: 'document.from_file', aboutId: file.ownerId, documentId: created.id, fileId: id });
    return created.id;
  });
};

const download = async (id, viewer) => {
  const file = await findFor(id, viewer);
  const url = await storage.downloadUrl(file);
  await record(pool, { userId: viewer.id, action: 'file.downloaded', aboutId: file.ownerId, fileId: id });
  return url;
};

export { list, start, finish, openInEditor, download };
