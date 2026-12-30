import { Transform } from 'prosemirror-transform';
import { readByAuthor } from './conflicts.js';
import { authorOf } from './schema.js';
import { resolveSuggestions } from './suggestions.js';

const settle = (doc, matches, accept) => resolveSuggestions(new Transform(doc), matches, accept).doc;

// Whether every word and line break that is not the user's own suggestion is still the original one. The same text put
// back is not: history would credit it to them, and whoever is typing in it would lose their place.
const keepsOthers = (before, after, steps, userId) => {
  const maps = steps.map((step) => step.getMap());
  const isOwn = (node) => node.marks.some((mark) => mark.type.name === 'insertion' && authorOf(mark.attrs.id) === userId);
  const survives = (start) => {
    let pos = start;
    for (const map of maps) {
      const moved = map.mapResult(pos, 1);
      if (moved.deletedAfter) return false;
      pos = moved.pos;
    }
    return !isOwn(after.nodeAt(pos));
  };
  let kept = true;
  before.descendants((node, pos) => {
    if (!kept) return false;
    if (isOwn(node)) return true;
    for (let i = 0; kept && i < (node.isText ? node.nodeSize : 1); i++) kept = survives(pos + i);
    return kept;
  });
  return kept;
};

// Whether the user's own suggestions are all that `steps` changed. Taking those out of both must leave the same document.
const onlySuggests = (before, after, steps, userId) => {
  const isOwn = (id) => authorOf(id) === userId;
  return settle(before, isOwn, false).eq(settle(after, isOwn, false)) && keepsOthers(before, after, steps, userId);
};

// The document with no marks on it: `author`'s suggestions applied, everyone else's left out. In a sentence they changed on
// top of someone else, it reads as they left it. That needs `versions`, which maps each suggestion to its version number.
const cleanCopy = (doc, author = null, versions = new Map()) => settle(settle(doc, readByAuthor(doc, versions, author), true), () => true, false);

// The document as it would read with everyone's undecided suggestions accepted.
const suggestedCopy = (doc) => settle(doc, () => true, true);

// Which moments get a clean copy, oldest first, from the log ({ version, userId, createdAt, action }, oldest first).
// A reviewer's copy grows until someone else settles one of their suggestions. An accepted copy grows with each accept or
// reject between a student and a reviewer until a reviewer suggests something new, so rejecting everything still gives a copy: the original.
const reviewRounds = (rows, isReviewer) => {
  const rounds = [];
  const open = new Map(); // reviewer, or 'accepted', to the round still growing
  const extend = (key, kind, { version, userId, createdAt }) => {
    if (!open.has(key)) {
      open.set(key, {});
      rounds.push(open.get(key));
    }
    Object.assign(open.get(key), { kind, version, userId, at: createdAt });
  };
  for (const row of rows) {
    const { userId, action } = row;
    const authors = new Set([...(action?.ids ?? []), ...(action?.rejected ?? [])].map(authorOf));
    if (isReviewer(userId) && (!action || (action.type === 'reject' && authors.has(userId)))) {
      extend(userId, 'suggested', row);
      if (!action) open.delete('accepted');
    }
    for (const author of authors) if (author !== userId) open.delete(author);
    const settled = [...authors].some((author) => (isReviewer(author) ? action.type === 'accept' || author !== userId : isReviewer(userId)));
    if (settled) extend('accepted', 'accepted', row);
  }
  return rounds.sort((a, b) => a.version - b.version);
};

export { onlySuggests, cleanCopy, suggestedCopy, reviewRounds };
