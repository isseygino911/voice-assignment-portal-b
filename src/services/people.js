import { pool, withTransaction } from '../db.js';
import { HttpError } from '../lib/http.js';
import { ownersFor } from './access.js';
import { record } from './activity.js';
import * as live from './live.js';

// People waiting for approval first.
const list = async () => {
  const [people] = await pool.query(
    `SELECT id, email, name, role, status, email_verified AS emailVerified, created_at AS createdAt
     FROM users ORDER BY status = 'pending' DESC, name, id`,
  );
  const [links] = await pool.query('SELECT teacher_id AS teacherId, student_id AS studentId FROM teacher_students');
  return people.map((person) => ({
    ...person,
    emailVerified: Boolean(person.emailVerified),
    teacherIds: links.filter(({ studentId }) => studentId === person.id).map(({ teacherId }) => teacherId),
  }));
};

// Whose work this person may open, for the search on the main page.
const listVisible = async (viewer) => {
  const [condition, values] = ownersFor(viewer, 'users.id');
  const [people] = await pool.query(`SELECT id, name, role FROM users WHERE ${condition} ORDER BY name, id`, values);
  return people;
};

const lockUser = async (connection, id) => {
  const [[user]] = await connection.query('SELECT id, role, status FROM users WHERE id = ? FOR UPDATE', [id]);
  if (!user) throw new HttpError(404, 'Person not found');
  return user;
};

// The database logs this itself, see 007_activity_log.sql.
const approve = (id, adminId) =>
  withTransaction(async (connection) => {
    await lockUser(connection, id);
    await connection.query('SET @actor_id = ?', [adminId]);
    try {
      await connection.query("UPDATE users SET status = 'approved' WHERE id = ?", [id]);
    } finally {
      await connection.query('SET @actor_id = NULL'); // the connection goes back to the pool
    }
  });

const setTeachers = async (id, teacherIds, adminId) => {
  const removed = await withTransaction(async (connection) => {
    const student = await lockUser(connection, id);
    if (student.role !== 'student') throw new HttpError(400, 'Only students have teachers');
    const wanted = new Set(teacherIds);
    const [rows] = await connection.query('SELECT teacher_id AS teacherId FROM teacher_students WHERE student_id = ?', [id]);
    const current = new Set(rows.map((row) => row.teacherId));
    // 0 matches nobody, and keeps the list from being empty.
    const [people] = await connection.query("SELECT id, name, role = 'teacher' AND status = 'approved' AS available FROM users WHERE id IN (?)", [[0, ...wanted, ...current]]);
    const names = new Map(people.map((person) => [person.id, person.name]));
    const available = new Set(people.filter((person) => person.available).map((person) => person.id));
    if (!wanted.difference(current).isSubsetOf(available)) throw new HttpError(400, 'Choose approved teachers');
    for (const teacherId of wanted.difference(current)) {
      await connection.query('INSERT INTO teacher_students (teacher_id, student_id) VALUES (?, ?)', [teacherId, id]);
      await record(connection, { userId: adminId, action: 'teacher.assigned', aboutId: id, details: { teacher: names.get(teacherId) } });
    }
    for (const teacherId of current.difference(wanted)) {
      await connection.query('DELETE FROM teacher_students WHERE teacher_id = ? AND student_id = ?', [teacherId, id]);
      await record(connection, { userId: adminId, action: 'teacher.removed', aboutId: id, details: { teacher: names.get(teacherId) } });
    }
    return current.difference(wanted);
  });
  await Promise.all([...removed].map(live.recheck));
};

export { list, listVisible, approve, setTeachers };
