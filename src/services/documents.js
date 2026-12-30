import { randomUUID } from 'node:crypto';
import { findCorrections, statesBetween } from 'shared/corrections.js';
import { diffVersions, groupVersions, restoreVersion } from 'shared/history.js';
import { listConflicts, pickSentence, settleSuggestions } from 'shared/conflicts.js';
import { cleanCopy, onlySuggests, reviewRounds, suggestedCopy } from 'shared/review.js';
import { authorOf, emptyDoc, isSuggestion, schema, versionOf } from 'shared/schema.js';
import { listSuggestions } from 'shared/suggestions.js';
import { Step, Transform } from 'prosemirror-transform';
import { pool, withTransaction } from '../db.js';
import { HttpError } from '../lib/http.js';
import { mayOpen, ownersFor } from './access.js';
import { record } from './activity.js';
import * as live from './live.js';
import { writeWordFile } from './wordExport.js';

const SNAPSHOT_EVERY = 200;

// Newest change first, with who else changed something in it.
// shortcut: reads every document to count its suggestions, keep a count in the table if the list ever gets slow
const listDocuments = async (viewer) => {
  const [condition, values] = ownersFor(viewer, 'd.created_by');
  const [rows] = await pool.query(
    `SELECT d.id, d.title, d.content, d.created_by AS ownerId, u.name AS owner, COALESCE(s.created_at, d.created_at) AS updatedAt
     FROM documents d JOIN users u ON u.id = d.created_by LEFT JOIN document_steps s ON s.document_id = d.id AND s.version = d.version
     WHERE ${condition}`,
    values,
  );
  const [edits] = await pool.query(
    `SELECT DISTINCT s.document_id AS documentId, u.id, u.name FROM document_steps s
     JOIN documents d ON d.id = s.document_id JOIN users u ON u.id = s.user_id WHERE u.id <> d.created_by AND ${condition} ORDER BY u.name, u.id`,
    values,
  );
  const editors = Map.groupBy(edits, ({ documentId }) => documentId);
  return rows
    .map(({ content, ...row }) => ({ ...row, editors: (editors.get(row.id) ?? []).map(({ id, name }) => ({ id, name })), suggestions: listSuggestions(schema.nodeFromJSON(content)).length }))
    .sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id);
};

const insertDocument = async (connection, { title, userId, content }) => {
  const json = JSON.stringify(content);
  const [{ insertId: id }] = await connection.query('INSERT INTO documents (title, content, created_by) VALUES (?, ?, ?)', [title, json, userId]);
  await connection.query('INSERT INTO document_versions (document_id, version, content) VALUES (?, 0, ?)', [id, json]);
  return { id, title };
};

const parseStep = (json) => Step.fromJSON(schema, json);

const createDocument = ({ title, userId, content = emptyDoc().toJSON() }) =>
  withTransaction(async (connection) => {
    const created = await insertDocument(connection, { title, userId, content });
    await record(connection, { userId, action: 'document.created', aboutId: userId, documentId: created.id });
    return created;
  });

const findDocument = async (connection, id, lock = '') => {
  const [[row]] = await connection.query(`SELECT id, title, version, content, created_by AS createdBy FROM documents WHERE id = ? ${lock}`, [id]);
  if (!row) throw new HttpError(404, 'Document not found');
  return row;
};

// Someone who may not open it is told it does not exist. Returns whose document it is.
const ownerFor = async (id, viewer) => {
  const { createdBy } = await findDocument(pool, id);
  if (!(await mayOpen(viewer, createdBy))) throw new HttpError(404, 'Document not found');
  return createdBy;
};

// Only the student whose work it is edits, and everyone else suggests. What teachers and admins create is theirs.
const mayEdit = ({ id }, { createdBy }) => id === createdBy;

const getDocument = async (id, userId) => {
  const document = await findDocument(pool, id);
  // Everyone who can open it now, and everyone whose work is in it.
  const [people] = await pool.query(
    `SELECT id, name, role FROM users
     WHERE id = ? OR (status = 'approved' AND (role = 'admin' OR (role = 'teacher' AND id IN (SELECT teacher_id FROM teacher_students WHERE student_id = ?))))
       OR id IN (SELECT user_id FROM document_steps WHERE document_id = ?) OR id IN (SELECT author_id FROM suggestions WHERE document_id = ?)`,
    [document.createdBy, document.createdBy, id, id],
  );
  const [[source = null]] = await pool.query('SELECT id, name, left_out AS leftOut FROM files WHERE document_id = ?', [id]);
  return { ...document, people, source, canEdit: people.some((person) => person.id === userId && mayEdit(person, document)) };
};

const readSteps = async (connection, id, after, upTo = 2 ** 32 - 1) => {
  const [rows] = await connection.query(
    'SELECT version, user_id AS userId, client_id AS clientId, step, action, created_at AS createdAt FROM document_steps WHERE document_id = ? AND version > ? AND version <= ? ORDER BY version',
    [id, after, upTo],
  );
  return rows;
};

const stepsSince = async (id, since) => {
  await findDocument(pool, id);
  return readSteps(pool, id, since);
};

// Each suggestion's version number.
const versionNumbers = async (connection, documentId) => {
  const [rows] = await connection.query('SELECT id, version FROM suggestions WHERE document_id = ?', [documentId]);
  return new Map(rows.map((row) => [row.id, row.version]));
};

// Rejects suggestions signed with someone else's id.
const recordSuggestions = async (connection, documentId, doc, userId) => {
  const ids = new Set();
  doc.descendants((node) => {
    for (const mark of node.marks.filter(isSuggestion)) ids.add(mark.attrs.id);
  });
  if (!ids.size) return;
  const [known] = await connection.query('SELECT id FROM suggestions WHERE document_id = ? AND id IN (?)', [documentId, [...ids]]);
  for (const { id } of known) ids.delete(id);
  if (!ids.size) return;
  if ([...ids].some((id) => authorOf(id) !== userId)) throw new HttpError(422, 'Suggestion belongs to someone else');
  // The document row is locked, so two people sharing at once get different numbers.
  const versions = new Map([...(await versionNumbers(connection, documentId))].map(([id, version]) => [versionOf(id), version]));
  const rows = [...ids].map((id) => {
    if (!versions.has(versionOf(id))) versions.set(versionOf(id), Math.max(0, ...versions.values()) + 1);
    return [documentId, id, userId, versions.get(versionOf(id))];
  });
  await connection.query('INSERT INTO suggestions (document_id, id, author_id, version) VALUES ?', [rows]);
};

// The only place a document changes. Runs edit(doc, connection) on the locked current document and logs its steps, then
// `corrections`: steps the server adds itself, which the sender's own editor does not know about yet.
// `decides` marks what only someone who may edit can do, even where it leaves the text as it was.
const commit = async (id, { userId, clientId, decides = false, edit }) => {
  const version = await withTransaction(async (connection) => {
    const row = await findDocument(connection, id, 'FOR UPDATE');
    const canEdit = mayEdit({ id: userId }, row);
    if (decides && !canEdit) throw new HttpError(403, 'Only the student can do this');
    const before = schema.nodeFromJSON(row.content);
    const { doc: edited, steps, corrections = [], action = null } = await edit(before, connection, row);
    if (!steps.length) return row.version;
    try {
      edited.check();
    } catch (err) {
      throw new HttpError(422, `Invalid edit: ${err.message}`);
    }
    await recordSuggestions(connection, id, edited, userId);
    const doc = corrections.reduce((current, step) => step.apply(current).doc, edited);
    // Accepting and rejecting have their own check.
    if (!canEdit && !action && !onlySuggests(before, doc, [...steps, ...corrections], userId)) throw new HttpError(403, 'You can only suggest changes to this document');
    const logged = [...steps.map((step) => [step, clientId]), ...corrections.map((step) => [step, `${clientId}/corrected`])];
    const now = new Date();
    const next = row.version + logged.length;
    const content = JSON.stringify(doc);
    await connection.query('INSERT INTO document_steps (document_id, version, user_id, client_id, step, action, created_at) VALUES ?', [
      logged.map(([step, client], i) => [id, row.version + i + 1, userId, client, JSON.stringify(step), action && JSON.stringify(action), now]),
    ]);
    await connection.query('UPDATE documents SET version = ?, content = ? WHERE id = ?', [next, content, id]);
    if (Math.floor(next / SNAPSHOT_EVERY) > Math.floor(row.version / SNAPSHOT_EVERY)) {
      await connection.query('INSERT INTO document_versions (document_id, version, content) VALUES (?, ?, ?)', [id, next, content]);
    }
    return next;
  });
  live.send(id, 'version', { version });
  return { version };
};

const hasWholePositions = (step) =>
  ['from', 'to', 'pos', 'gapFrom', 'gapTo', 'insert'].every((key) => step[key] === undefined || Number.isInteger(step[key])) &&
  (!Array.isArray(step.steps) || step.steps.every(hasWholePositions));

// The document as it stood before each past request, newest snapshot first.
// shortcut: reads the whole log for a suggestion it never finds, limit the search if that ever holds up saving
const pastStates = async function* (connection, id, version) {
  const [snapshots] = await connection.query('SELECT version, content FROM document_versions WHERE document_id = ? AND version < ? ORDER BY version DESC', [id, version]);
  let upTo = version;
  for (const snapshot of snapshots) {
    const rows = await readSteps(connection, id, Math.max(0, snapshot.version - 1), upTo);
    const previous = snapshot.version ? rows.shift() : null;
    yield* statesBetween(schema.nodeFromJSON(snapshot.content), rows, parseStep, previous);
    upTo = snapshot.version;
  }
};

const appendSteps = (id, { userId, clientId, version, steps }) =>
  commit(id, {
    userId,
    clientId,
    edit: async (before, connection, row) => {
      if (row.version !== version) throw new HttpError(409, 'Document has moved on', { version: row.version });
      let doc = before;
      const parsed = steps.map((json) => {
        try {
          if (!hasWholePositions(json)) throw new Error('positions must be whole numbers');
          const step = parseStep(json);
          const result = step.apply(doc);
          if (result.failed) throw new Error(result.failed);
          doc = result.doc;
          return step;
        } catch (err) {
          throw new HttpError(422, `Invalid edit: ${err.message}`);
        }
      });
      return { doc, steps: parsed, corrections: await findCorrections(before, doc, parsed, userId, pastStates(connection, id, row.version)) };
    },
  });

// Suggestions that took in someone's words when those were withdrawn or rejected. They still carry one person's name.
// shortcut: a copy starts a new log and forgets this, store it with the suggestion if students copy documents mid-review
const mixedSuggestions = async (connection, documentId) => {
  const [rows] = await connection.query(
    `SELECT DISTINCT JSON_UNQUOTE(JSON_EXTRACT(step, '$.mark.attrs.id')) AS id FROM document_steps
     WHERE document_id = ? AND JSON_UNQUOTE(JSON_EXTRACT(action, '$.type')) IN ('accept', 'reject') AND JSON_UNQUOTE(JSON_EXTRACT(step, '$.stepType')) IN ('addMark', 'addNodeMark')`,
    [documentId],
  );
  return new Set(rows.map(({ id }) => id));
};

// Someone who may not edit withdraws their own suggestions, and decides on the student's. Where a teacher or admin
// changed the same sentence, the student decides, or they could approve their own words.
const checkMaySettle = async (connection, { userId, row, doc, versions, accepted, rejected }) => {
  if (mayEdit({ id: userId }, row)) return;
  const mixed = await mixedSuggestions(connection, row.id);
  const inConflict = new Set(listConflicts(doc, versions).flatMap(({ ids }) => ids));
  const mayDecide = (id) => authorOf(id) === row.createdBy && !mixed.has(id) && !inConflict.has(id);
  if (accepted.every(mayDecide) && rejected.every((id) => authorOf(id) === userId || mayDecide(id))) return;
  throw new HttpError(403, 'Only the student can decide on this, because a teacher or admin suggested part of it');
};

// Runs here, on the current document, so two people resolving the same suggestion cannot undo each other.
// Either accepts or rejects `ids`, or, with `pick`, settles the sentence they make up as it read in that version (0: the original).
const resolve = (id, { userId, clientId, ids, accept, pick }) =>
  commit(id, {
    userId,
    clientId: `${clientId}/resolve`,
    decides: pick !== undefined,
    edit: async (before, connection, row) => {
      const pending = listSuggestions(before);
      const versions = await versionNumbers(connection, id);
      const tr = new Transform(before);
      const wanted = new Set(pending.map((item) => item.id).filter((suggestionId) => ids === 'all' || ids.includes(suggestionId)));
      const settled = pick === undefined ? settleSuggestions(tr, versions, wanted, accept) : pickSentence(tr, versions, ids, pick);
      if (!settled) throw new HttpError(409, 'This sentence has changed. Look at it again, then choose.');
      if (!tr.steps.length) throw new HttpError(409, 'This suggestion was already resolved');
      const [accepted, rejected] = [[...settled.accepted], [...settled.rejected]];
      await checkMaySettle(connection, { userId, row, doc: before, versions, accepted, rejected });
      for (const { id: suggestionId, inserted, deleted, formats } of pending) {
        if (![...accepted, ...rejected].includes(suggestionId)) continue;
        await connection.query('UPDATE suggestions SET accepted = ?, resolved_by = ?, resolved_at = NOW(3), summary = ? WHERE document_id = ? AND id = ?', [
          accepted.includes(suggestionId),
          userId,
          JSON.stringify({ inserted, deleted, formats }),
          id,
          suggestionId,
        ]);
      }
      const action = accepted.length ? { type: 'accept', ids: accepted, ...(rejected.length && { rejected }) } : { type: 'reject', ids: rejected };
      return { doc: tr.doc, steps: tr.steps, action };
    },
  });

// Which version each suggestion was shared in, and how it ended. An undo can bring a settled one back, so some of those
// may be pending again.
const suggestionRecords = async (id) => {
  await findDocument(pool, id);
  const [rows] = await pool.query(
    `SELECT id, author_id AS author, version, shared_at AS sharedAt, accepted, resolved_by AS resolvedBy, resolved_at AS resolvedAt, summary
     FROM suggestions WHERE document_id = ? ORDER BY resolved_at DESC, version DESC`,
    [id],
  );
  const mixed = await mixedSuggestions(pool, id);
  return rows.map(({ summary, accepted, ...row }) => ({ ...row, ...summary, isMixed: mixed.has(row.id), accepted: accepted === null ? null : Boolean(accepted) }));
};

const documentAt = async (connection, id, version) => {
  const row = await findDocument(connection, id);
  if (version > row.version) throw new HttpError(404, 'Version not found');
  const [[saved]] = await connection.query(
    'SELECT version, content FROM document_versions WHERE document_id = ? AND version <= ? ORDER BY version DESC LIMIT 1',
    [id, version],
  );
  const steps = await readSteps(connection, id, saved.version, version);
  return steps.reduce((doc, row) => parseStep(row.step).apply(doc).doc, schema.nodeFromJSON(saved.content));
};

const readLog = async (id) => {
  const [rows] = await pool.query(
    'SELECT version, user_id AS userId, action, created_at AS createdAt FROM document_steps WHERE document_id = ? ORDER BY version',
    [id],
  );
  return rows;
};

const listVersions = async (id) => {
  await findDocument(pool, id);
  const rows = await readLog(id);
  const [named] = await pool.query('SELECT version, name FROM document_versions WHERE document_id = ? AND name IS NOT NULL', [id]);
  return groupVersions(rows, new Map(named.map((row) => [row.version, row.name])));
};

const diff = async (id, from, to) => {
  if (from > to) throw new HttpError(400, 'Invalid versions');
  await documentAt(pool, id, to);
  return diffVersions(await documentAt(pool, id, from), await readSteps(pool, id, from, to));
};

const nameVersion = (id, version, name, userId) =>
  withTransaction(async (connection) => {
    const { createdBy } = await findDocument(connection, id);
    const doc = await documentAt(connection, id, version);
    await connection.query('INSERT INTO document_versions (document_id, version, content, name) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name)', [
      id,
      version,
      JSON.stringify(doc),
      name,
    ]);
    await record(connection, { userId, action: 'document.version_named', aboutId: createdBy, documentId: id, details: { version, name } });
  });

// Puts the old text back as a new edit on top.
const restore = (id, version, userId) =>
  commit(id, {
    userId,
    clientId: 'restore',
    decides: true,
    edit: async (before, connection) => {
      const target = await documentAt(connection, id, version);
      const tr = restoreVersion(new Transform(before), target, await readSteps(connection, id, version));
      return { doc: tr.doc, steps: tr.steps, action: { type: 'restore', version, batch: randomUUID() } };
    },
  });

// Plain text to read: the document now, and earlier rounds of suggestions and decisions, newest first. Teachers and
// admins also get undecided suggestions applied. A student only ever reads the original plus what was accepted.
// shortcut: rebuilds and sends every copy at once, load them one by one if a document ever collects hundreds
const cleanCopies = async (id, viewer) => {
  const seesSuggestions = viewer.role !== 'student';
  const document = await getDocument(id);
  const reviewers = new Set(document.people.filter((person) => !mayEdit(person, document)).map((person) => person.id));
  const rows = await readLog(id);
  const versions = await versionNumbers(pool, id);
  const copies = [];
  for (const round of reviewRounds(rows, (userId) => reviewers.has(userId))) {
    if (round.kind === 'suggested' && !seesSuggestions) continue;
    const doc = await documentAt(pool, id, round.version);
    const author = round.kind === 'suggested' ? round.userId : null;
    // They took everything back, so there is nothing of theirs to show.
    if (author && !listSuggestions(doc).some((item) => item.author === author)) continue;
    copies.unshift({ ...round, paragraphs: diffVersions(cleanCopy(doc, author, versions), []) });
  }
  const latest = await documentAt(pool, id, document.version);
  const isPending = seesSuggestions && listSuggestions(latest).length > 0;
  return { suggested: isPending ? diffVersions(suggestedCopy(latest), []) : null, current: diffVersions(cleanCopy(latest), []), copies };
};

// A Word file of what Clean review opens on: the text with undecided suggestions for teachers and admins, without for students.
const exportWord = async (id, viewer) => {
  const doc = schema.nodeFromJSON((await findDocument(pool, id)).content);
  return writeWordFile(viewer.role === 'student' ? cleanCopy(doc) : suggestedCopy(doc));
};

const copy = async (id, version, userId) => {
  const { title, createdBy } = await findDocument(pool, id);
  const content = (await documentAt(pool, id, version)).toJSON();
  return withTransaction(async (connection) => {
    const created = await insertDocument(connection, { title: `Copy of ${title}`.slice(0, 200), userId, content });
    // About the student whose work was copied, so their teachers see it.
    await record(connection, { userId, action: 'document.copied', aboutId: createdBy, documentId: id, details: { copyId: created.id } });
    // Pending suggestions come along, and still belong to whoever made them.
    await connection.query('INSERT INTO suggestions (document_id, id, author_id, version, shared_at) SELECT ?, id, author_id, version, shared_at FROM suggestions WHERE document_id = ?', [created.id, id]);
    return created;
  });
};

export { listDocuments, insertDocument, createDocument, ownerFor, getDocument, stepsSince, appendSteps, resolve, suggestionRecords, listVersions, diff, nameVersion, restore, copy, cleanCopies, exportWord };
