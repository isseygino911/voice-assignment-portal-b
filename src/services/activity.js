import { pool } from '../db.js';

const PAGE = 50;

// Pass the transaction's connection, so an action and its entry are saved together or not at all.
const record = (connection, { userId, action, aboutId = null, documentId = null, fileId = null, details = null }) =>
  connection.query('INSERT INTO activity_log (user_id, action, about_id, document_id, file_id, details) VALUES (?, ?, ?, ?, ?, ?)', [
    userId,
    action,
    aboutId,
    documentId,
    fileId,
    details && JSON.stringify(details),
  ]);

// Newest first. Admins see everything, teachers what happened to their current students' work.
const list = async (viewer, { person, action, from, to, before }) => {
  const where = [];
  const values = [];
  const add = (sql, ...params) => {
    where.push(sql);
    values.push(...params);
  };
  if (viewer.role !== 'admin') {
    add('(a.document_id IS NOT NULL OR a.file_id IS NOT NULL) AND a.about_id IN (SELECT student_id FROM teacher_students WHERE teacher_id = ?)', viewer.id);
  }
  if (person) add('(a.user_id = ? OR a.about_id = ?)', person, person);
  if (action) add('a.action = ?', action);
  if (from) add('a.created_at >= ?', from);
  if (to) add('a.created_at < ?', to);
  if (before) add('a.id < ?', before);
  const [rows] = await pool.query(
    `SELECT a.id, a.action, a.details, a.created_at AS at, u.name AS person, o.name AS about, COALESCE(d.title, f.name) AS item
     FROM activity_log a
     LEFT JOIN users u ON u.id = a.user_id
     LEFT JOIN users o ON o.id = a.about_id
     LEFT JOIN documents d ON d.id = a.document_id
     LEFT JOIN files f ON f.id = a.file_id
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY a.id DESC LIMIT ?`,
    [...values, PAGE + 1],
  );
  const items = rows.slice(0, PAGE);
  // Who the page can filter by: for a teacher, their students, themselves and whoever else worked with those.
  const [people] =
    viewer.role === 'admin'
      ? await pool.query('SELECT id, name FROM users ORDER BY name')
      : await pool.query(
          `SELECT id, name FROM users WHERE id = ? OR role = 'admin' OR id IN (SELECT student_id FROM teacher_students WHERE teacher_id = ?)
             OR id IN (SELECT teacher_id FROM teacher_students WHERE student_id IN (SELECT student_id FROM teacher_students WHERE teacher_id = ?)) ORDER BY name`,
          [viewer.id, viewer.id, viewer.id],
        );
  return { items, next: rows.length > PAGE ? items.at(-1).id : null, people };
};

export { record, list };
