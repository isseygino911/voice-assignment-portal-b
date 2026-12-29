import { pool } from '../db.js';

// Whose work this person may open: their own, their current students' for a teacher, everyone's for an admin.
// Returns SQL for a WHERE on `column`, with its values.
const ownersFor = ({ id, role }, column) => {
  if (role === 'admin') return ['TRUE', []];
  if (role === 'teacher') return [`(${column} = ? OR ${column} IN (SELECT student_id FROM teacher_students WHERE teacher_id = ?))`, [id, id]];
  return [`${column} = ?`, [id]];
};

const mayOpen = async (viewer, ownerId) => {
  const [condition, values] = ownersFor(viewer, 'users.id');
  const [rows] = await pool.query(`SELECT 1 FROM users WHERE users.id = ? AND ${condition}`, [ownerId, ...values]);
  return rows.length > 0;
};

export { ownersFor, mayOpen };
