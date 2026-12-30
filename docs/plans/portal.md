# Voices Education: student assignment portal

## Context
One organization's teachers, students and admins (under 50 people, private internal use) need a place to set homework, write it and review it. The core is our own Google Docs clone, with live co-editing, suggestions and version history. **History and accept/reject are the priority and must behave like Google Docs.** The folder is empty, so this is a new build.

## Agreed behaviour
**People**
- Email/password and Google login. Open signup: everyone starts as `student` + `pending`, and sees a waiting page until an admin approves.
- Roles are changed by hand in the `users` table. No role UI.
- A student can have several teachers. Admins assign students to teachers.
- Students see only their own homework. Assigned teachers and admins see their students' work. No other sharing.

**Homework**
- Admins assign to anyone; teachers assign to their own students, one or many. Each student gets a private copy.
- Assignment: title, instructions, due date, optional Word attachments, optional starter document.
- `Assigned → In progress → Submitted → Returned → Completed`. Late work is allowed and flagged.
- Submitting locks the student's editing; they can still read and reply to comments.
- Teacher/admin can **return** at any time, even after completion, or **re-enable editing** without returning (goes to In progress; student submits again).
- One free-text grade and one overall comment.
- Emails: new assignment, submitted, returned. No chat.

**Documents**
- **Changed 2026-12-29:** only the student edits and restores. Teachers and admins suggest; they also see history, name versions and make copies. The server refuses anything else from them.
- **Changed 2026-12-30, who accepts and rejects:** the student decides on everyone's suggestions. Teachers and admins decide on the student's suggestions only, never on their own or each other's. A sentence that a teacher or admin also changed stays the student's choice, even after they withdraw their part, because their words may live on in the student's suggestion. They cannot undo a decision with Ctrl+Z.
- **Changed 2026-12-30, versions and suggestions:** while suggesting, changes are a draft only their author sees. **Done** shares the draft as one numbered **version**; it is grey when nothing changed. Each change inside it is a **suggestion**. The student accepts or rejects single suggestions or the whole version. **Discard** drops the draft. A draft survives a reload but not closing the tab, which warns first.
- **Changed 2026-12-30, a sentence several people changed:** the student picks one whole sentence (the original, or as each person left it) and never accepts pieces, which could make a sentence nobody wrote. Sentences only one person changed keep accept/reject per suggestion. `shared/conflicts.js` holds the rule for both server and page.
  - A later version includes what it kept of the earlier ones, so picking Tara's can bring in words of Alex's.
  - Rejecting a version leaves later people's sentences whole: what they kept of it becomes part of their suggestion. Accepting one also accepts the earlier ones it builds on. What stays undecided is then one suggestion per person per sentence.
  - Formatting alone is not a conflict. Joined or split sentences count as one, and so do sentences one suggestion spans.
  - Known limits: "Dr. Smith" counts as two sentences; two people who drafted at the same time are treated as if the later one built on the earlier.
- A suggestion's author can withdraw it.
- A document a teacher or admin creates themselves, such as a starter document or a copy, is theirs to edit.
- **Clean review** (called "Clean copies" until 2026-12-30), view only, with no strike-through or highlight, each a full document:
  - **Changed 2026-12-30, by the viewer's role, whoever owns the document:** teachers and admins open on *With all suggestions*: every undecided suggestion from every version applied. It is left out when nothing is undecided. Students never see suggested copies, only the original plus what was accepted.
  - *With suggested changes* (teachers and admins only): as it would read with one teacher's or admin's changes, plus earlier ones in the same sentence that they built on. One copy per person per round; a round ends when the student accepts or rejects one of their suggestions. A teacher's or admin's decision on a student's suggestion gets a *With accepted changes* copy too.
  - *Document now:* always there, and opens first for students. The original plus accepted changes only, so undecided and rejected suggestions never show in it.
  - *With accepted changes:* what the document became. Accepted changes are in it, rejected ones keep the original (rejecting everything gives a copy of the original). Decisions in a row share one copy, until someone suggests again. Suggestions still pending are left out.
  - They are rebuilt from the edit log, so they never change or go missing, and documents from before this feature have them too.

| Where | What is shown |
|---|---|
| Live, pending | Insertions coloured, deletions struck through, card with ✓ ✗ |
| Live, accepted | Markup gone, change is normal text |
| Live, rejected | Suggestion gone, original stays |
| History, highlighting on | Additions highlighted, deletions struck through, against the previous version |
| History, highlighting off | Clean text of that version |

- History: time-grouped versions that expand into smaller steps, editor names, naming, "only named versions", "Edit 1 of 8" stepping, make a copy, restore.
- Restore adds a new version on top. Nothing is discarded.
- An accepted change records both people: suggester as author, plus who accepted it.

**Google's behaviour we could not confirm** (sources conflict or are silent): who history credits after an accept, whether pending suggestions show there, one colour per editor or one for all, overlapping suggestions, exact grouping rule. We build the choices above, using one colour per editor, and adjust when the user reviews the prototype.

## Architecture
**Changed 2026-12-30:** two repos, side by side in `student_assignment_portal`: `server` (Express 5, ESM, Node 22, MySQL; also holds `shared/` and this plan) and `client` (React, Vite).
- The server goes on the VPS behind Caddy, the built client on Hostinger web hosting. Both must be under one domain (`portal.x.com`, `api.x.com`), or browsers may block the session cookie.
- `server/src/middleware/ourSite.js` lets only `APP_URL` and `http://localhost:5190` call the server from a browser. In development Vite passes `/api` on, so there is one address.
- `shared/` is edited in the server repo only. The client has a copy: `npm run shared` there updates it, and its build and tests stop when the copy differs. Deploy both sides together when it changes.
- To deploy the client: set `VITE_API_URL` in `client/.env.production`, `npm run build`, upload the contents of `dist`, including the hidden `.htaccess`.
- To deploy the server: copy `server/.env.production` (not in git) to the VPS as `.env`. It has `NODE_ENV=production`, `APP_URL` = the website, `GOOGLE_REDIRECT_URI` = `https://<server>/api/auth/google/callback` (also in the Google console), and the website's address in the bucket's CORS rules.

**Reuse from `louis/corn_b`** (copy and adapt; separate projects)
- `src/services/auth.js`, `google.js`, `mailer.js`, `storage.js`
- `src/lib/{password,tokens,session,http}.js`, `src/middleware/{requireUser,rateLimit,errorHandler}.js`, `src/db.js`
- `scripts/{migrate.js,setup-db.sh}`, `tests/helpers.js`
- Changes: `is_admin` becomes `role` + `status`; pending users get only the waiting page.

**One ordered edit log per document**
- Client sends ProseMirror steps with its last known version. The server applies them in a transaction, stamps the logged-in user, and appends to `document_steps`, unique on `(document_id, version)`. Stale clients rebase and retry.
- The server validates each step against the shared schema and rechecks access and lock state on every write. Link and image URLs are restricted in the schema.
- Receive by Server-Sent Events, send by POST. No WebSocket dependency. Cursors use the same channel and are not stored.
- Suggestion authorship comes from the log, never from what the browser claims.
- Periodic snapshots keep loading fast. Restore is a normal logged edit, so connected users simply receive it.
- History diffs treat pending suggestions as not yet applied, so an accept appears as a real addition or deletion.
- Offline: visible "not saved" warning, then editing pauses if the connection stays down.

**Tables:** `users`, `sessions`, `auth_tokens`, `teacher_students`, `files`, `assignments`, `assignment_files`, `submissions`, `documents`, `document_steps`, `document_versions`, `suggestions`, `comment_threads`, `comments`, `activity_log`

**Activity log**
- Append-only: who, action, target, details, time. Written in the same transaction as the action. MySQL triggers block updates and deletes.
- A trigger on `users` records role and status changes, so **edits made by hand in the database are logged too**, marked as a database change.
- Document edits stay in `document_steps`, not duplicated here.
- Records everything that changes something, plus logins and every document open, preview and download.
- A searchable page (person, action, date). Admins see all of it; teachers see only activity on their current students' homework. Students have no access.

**New dependencies (approved by approving this plan):** the ProseMirror packages, including `prosemirror-collab`, plus `corn_b`'s existing set (`express`, `mysql2`, `nodemailer`, AWS S3) and React/Vite. Word import/export and preview tools are **not** covered: I will name them and ask before slice 6.

## Changes made during slice 1
- Tiptap and `prosemirror-suggest-changes` are not used. The library gave one person's suggestion another's id and erased overlapping ones. `shared/suggestions.js` replaces it, directly on ProseMirror.
- `prosemirror-changeset` is not used. It ignores mark-only changes, which is what an accept is. `shared/history.js` follows every character through the log instead.
- Accept, reject and restore run on the server, on the current document, so simultaneous clicks cannot conflict.
- Paragraphs, headings and lists are one flat block type with attributes, as in Google Docs and Word.
- Word research: `docs/plans/word-import.md`.
- The server adds correcting steps after an edit (`shared/corrections.js`): nobody can put words under someone else's suggestion, and real text keeps its style when edits cross.
- New words typed inside someone else's suggestion belong to the typist, not to that suggestion.

## Word files and formatting (2026-12-30)
Brought forward from slices 4 and 6 at the user's request.
- **Open in editor** turns an uploaded `.docx` into a document, once per file. It belongs to the file's owner, so a teacher can open and suggest on a student's file. The original stays downloadable from the editor.
- `server/src/lib/docx.js` reads the zip and XML itself, with no new package. `server/src/services/wordImport.js` maps it. The parser named in `word-import.md` was not needed.
- A document can carry its own styles (`doc.attrs.theme`), taken from Word's: font, size, colour, spacing, alignment, a line under it. Text holds only what differs.
- New formats: font, size, text colour, highlight, strikethrough, super- and subscript, alignment, line and paragraph spacing, first-line indent. All can be suggested except spacing and first-line indent, which only come from Word.
- **Not kept:** pictures, table layout (the text is kept), footnotes, headers and footers, comments, equations, link addresses, page size and margins, numbering styles such as a) or i., and text set to *not* bold inside a bold heading. The editor lists the ones it can count. Tracked changes come in as accepted.
- Still to do from slice 6: the exact view beside the copy.

## Export, tables and search (2026-12-30)
- **Export** (editor and Word files table) downloads the latest saved text as `.docx`, after a popup that names the view. It is what Clean review opens on: students get only accepted changes, teachers and admins also get undecided suggestions applied. It has the import's limits, and is logged. `server/src/services/wordExport.js`, no new package.
- Documents and Word files are tables that sort by every column.
- **Search** on the main page matches title, person (owner or anyone who edited) and file size, never the text inside. Results are grouped as People (teachers and admins only), Documents and Word files.

## Redesign (2026-12-30)
- Every page follows the AI Studio example's layout and values, in our own CSS (no Tailwind). Left out until they work: assignment status, due dates and grades (slice 3), comments, links, images and tables (slice 4), and the demo account buttons.
- `demo-accounts.txt` lists the local test logins.

## Built in slice 2 (2026-12-30)
- Sign-in by email or Google, email confirmation, password reset, waiting page. Sessions last 24 hours after last use.
- **People** (admin): approve, and choose each student's teachers. Moved here from slice 3, because access and the log depend on it.
- **Access:** a document or file belongs to whoever created it. Its owner, the owner's current teachers and admins can open it; anyone else is told it does not exist. A homework copy must therefore be created in the student's name.
- **Files:** `.docx` up to 20 MB in a private S3 bucket. The browser uploads and downloads with signed links that last 5 minutes; the server checks that the file arrived. `files` holds the name, size and owner. Set-up is described in `server/.env.example`.
- **Activity log:** `activity_log`, append-only by trigger. Failed sign-ins are logged too. Teachers see only document and file entries about their current students.
- Demo accounts and their password are in `server/scripts/seed-dev.js`, for development only.

## Look, agreed 2026-12-29
Replaces "exactly like Google Docs" for appearance only. Accept, reject and history still follow Google.
- Look and side panel come from the user's Google AI Studio demo; the engine stays ours. Its portal pages guide slices 2 and 3.
- Suggestions sit in a side panel with a resolved list, not beside the text. Comments and grading get tabs there once they work.
- Icons: `lucide-react` (approved). Fonts: Plus Jakarta Sans and Source Serif 4, loaded from Google Fonts. Uploaded Word essays keep their own fonts.
- Buttons for links, images, tables and comments appear only when they work (slice 4).

## Running it
The database is `voices` on the local MySQL (port 3306), with `voices_test` for the tests. First time: `scripts/setup-db.sh`. In `server`: `npm run migrate` after new migrations, `npm run dev`, and `npm run seed` for demo content. In `client`: `npm run dev`.

## Slices
Each ends with build and tests green.

1. **Prototype gate.** `server/src/services/documents.js`, `server/src/routes/documents.js`, `shared/schema.js`, `client/src/editor/`. Bare page; paragraphs, headings, lists. Live editing, suggestions, accept/reject, undo, history diff, restore, reconnect.
   - **Pass:** three clients editing at once, scripted and randomised, end identical to each other and to a log replay; every change has the right author; rejecting everything restores the original text; nothing typed is lost on reconnect.
   - **Fail:** stop and report. Options are Yjs 14 or SuperDoc.
   - The user reviews suggestion and history behaviour here.
2. **Accounts.** Login, Google login, approval, roles, activity log and its page.
3. **Homework.** Assignments, submissions, lock/return/re-enable, grade, emails.
4. **Full editor.** Google Docs-style toolbar, page view, tables, images, links, mode switcher, suggestion cards, anchored comments with reply/resolve, connected to homework.
5. **Version history screen.** Everything listed under Documents.
6. **Word import and export.** `.docx` only, 20 MB, original always kept and downloadable.
   - Editable copy keeps fonts, sizes, colours, spacing, margins, headers, lists, tables and images as closely as we can. Export has the same limits.
   - Read-only view of the original beside it. Likely route: convert to PDF on the server with LibreOffice, isolated because uploads are untrusted.
   - The importer choice waits on research still running. Slice 4's schema must leave room for these formats, so settle it before slice 4 starts.
   - Test: compare sample essays with Word page by page and list every difference for the user to accept or reject.
7. **Hardening.** Access tests for every role, large documents, accessibility, setup README. Deployment only when asked.

Build to the sandbox rules: one owner per file, `qa-test` writes tests, `code-review` before each slice closes. On start, copy this plan to `docs/plans/portal.md`. No commits unless asked.

## Known limits
- Page breaks are approximate and may not match Google, Word or print.
- The free suggestions library has open bugs with overlapping formatting and deletions across empty lines. Slice 1 exists to find out whether we can fix them.
- The read-only view of a Word file is the closest we can get, but missing fonts or complex layouts can still shift it. The download is the only truly exact copy.
- One server process. Enough for this size.
- If the student types inside a teacher's suggestion and the teacher's next undo or delete would take the student's words with it (undoing a paste, for example), the server refuses it. The teacher's page returns to the saved document with a notice.
- A copy made while suggestions are pending keeps them, but its Clean review page only covers suggestions made after the copy.
- Undo is cleared when someone else accepts one of your suggestions; otherwise undo would delete the accepted text.
- Typing inside your own earlier suggestion adds to that suggestion and its version. A Done with only such fixes makes no new version number.
- Undo is cleared when switching between Editing and the other modes, and after sharing a draft of more than 2,000 steps (about one per typed character).
- Migrations have no way back, and one that fails halfway has to be finished by hand.
- Changing someone's role in the database also ends their teacher and student links. Assign them again on the People page.
- Ten sign-in tries in 15 minutes for one email block that email's password sign-in for the rest of the window, whoever made them.
- The log records opening a document, its history and its clean copies. Someone calling the API directly could read the text without an entry.
- Before slice 3 uses files for submissions: an upload link still works for up to 5 minutes after the upload, so its owner could replace the file with another of the same size.
- Over HTTP/1.1 a browser allows six open documents at once. HTTP/2 through Caddy removes that limit.

## Verification
- `npm test` in `server`: HTTP tests against a real `_test` MySQL database, including every role against every document route.
- Randomised multi-client test from slice 1 stays in the suite.
- Browser check with three signed-in users: assign → write → submit → suggest → accept → return → resubmit → view history → restore.
- Change a role directly in MySQL and confirm the activity log shows it.

## Needed from the user
- MySQL root password typed into `setup-db.sh` (creates the databases and allows triggers).
- Google login client ID and secret, S3 bucket, mailbox. Not needed until slices 2 to 4; email prints to the log until then.
- Two or three real Word essays with names removed, before slice 4.
