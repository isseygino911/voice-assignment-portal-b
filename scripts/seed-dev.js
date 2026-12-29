import { EditorState } from 'prosemirror-state';
import { schema } from 'shared/schema.js';
import { interceptEdit, listSuggestions } from 'shared/suggestions.js';
import { closePool, pool } from '../src/db.js';
import { hashPassword } from '../src/lib/password.js';
import { appendSteps, createDocument, getDocument, nameVersion, resolve } from '../src/services/documents.js';

if (process.env.NODE_ENV === 'production') throw new Error('Demo accounts are for development only');

// Demo people and one essay with a few days of history. Safe to run again.
const PEOPLE = [
  ['student@example.test', 'Sam Student', 'student'],
  ['teacher@example.test', 'Tara Teacher', 'teacher'],
  ['admin@example.test', 'Alex Admin', 'admin'],
];
const DEMO_PASSWORD = 'voices-demo-2026';
const TITLE = 'Why Libraries Still Matter';
const PARAGRAPHS = [
  [TITLE, { style: 'h1' }],
  ['When people talk about the future of education, libraries are often left out. They seem old in a world of phones and search engines.'],
  ['A place to think', { style: 'h2' }],
  ['A library gives students something the internet does not: a quiet place with no adverts and no notifications.'],
  ['More than books', { style: 'h2' }],
  ['Most public libraries now offer much more than shelves:'],
  ['Free computers and internet access', { list: 'bullet' }],
  ['Help with job applications', { list: 'bullet' }],
  ['In conclusion, libraries are good and we should keep them.'],
];

const seedEssay = async ([student, teacher, admin]) => {
  const { id } = await createDocument({ title: TITLE, userId: student });
  const load = async () => {
    const { version, content } = await getDocument(id);
    return { version, doc: schema.nodeFromJSON(content) };
  };
  // Runs one change and dates it `hoursAgo`.
  const at = async (hoursAgo, change) => {
    const { version } = await load();
    await change();
    await pool.query('UPDATE document_steps SET created_at = ? WHERE document_id = ? AND version > ?', [new Date(Date.now() - hoursAgo * 3_600_000), id, version]);
  };
  const edit = (userId, suggesting, build) => async () => {
    const { version, doc } = await load();
    const state = EditorState.create({ doc });
    const { steps } = interceptEdit(build(state.tr), state, { userId, suggesting });
    await appendSteps(id, { userId, clientId: `${userId}-seed`, version, steps: steps.map((step) => step.toJSON()) });
  };
  const swap = (from, to) => (tr) => {
    let start = null;
    tr.doc.descendants((node, pos) => {
      if (node.isText && start === null && node.text.includes(from)) start = pos + node.text.indexOf(from);
    });
    if (start === null) throw new Error(`Seed text not found: ${from}`);
    return to ? tr.insertText(to, start, start + from.length) : tr.delete(start, start + from.length);
  };
  const resolveLast = (userId, accept) => async () => {
    const ids = [listSuggestions((await load()).doc).at(-1).id];
    await resolve(id, { userId, clientId: `${userId}-seed`, ids, accept });
  };

  const nodes = PARAGRAPHS.map(([text, attrs]) => schema.node('paragraph', attrs, schema.text(text)));
  await at(75, edit(student, false, (tr) => tr.replaceWith(0, tr.doc.content.size, nodes.slice(0, 4))));
  await at(74.9, edit(student, false, (tr) => tr.insert(tr.doc.content.size, nodes.slice(4))));
  await nameVersion(id, (await load()).version, 'First draft', student);
  await at(50, edit(teacher, true, swap('They seem old', 'They can seem outdated')));
  await at(49.9, edit(teacher, true, swap('good and we should keep them', 'essential, and they deserve our support')));
  await at(27, resolveLast(student, true));
  await at(26.9, edit(student, false, swap('Help with job applications', 'Help with job applications and housing forms')));
  await at(5, edit(admin, true, swap(' much', '')));
  await at(4.9, resolveLast(student, false));
  await at(2, edit(teacher, true, swap('no adverts and no notifications', 'no adverts, no notifications and no cost')));
  await at(1.9, edit(teacher, true, (tr) => {
    let start;
    tr.doc.descendants((node, pos) => {
      if (node.isText && node.text.includes('quiet place')) start = pos + node.text.indexOf('quiet place');
    });
    return tr.addMark(start, start + 11, schema.mark('italic'));
  }));
};

for (const [email, name, role] of PEOPLE) {
  await pool.query("INSERT IGNORE INTO users (email, name, role, status, email_verified) VALUES (?, ?, ?, 'approved', 1)", [email, name, role]);
}
const [people] = await pool.query('SELECT id, email FROM users WHERE email IN (?)', [PEOPLE.map(([email]) => email)]);
await pool.query('UPDATE users SET password_hash = ? WHERE email IN (?) AND password_hash IS NULL', [await hashPassword(DEMO_PASSWORD), PEOPLE.map(([email]) => email)]);
await pool.query(
  `INSERT IGNORE INTO teacher_students (teacher_id, student_id)
   SELECT t.id, s.id FROM users t JOIN users s WHERE t.email = 'teacher@example.test' AND s.email = 'student@example.test'`,
);
const [[{ total }]] = await pool.query('SELECT COUNT(*) AS total FROM documents WHERE title = ?', [TITLE]);
if (!total) await seedEssay(PEOPLE.map(([email]) => people.find((person) => person.email === email).id));
await closePool();
