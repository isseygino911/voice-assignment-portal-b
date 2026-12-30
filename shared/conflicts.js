import { authorOf, isSuggestion } from './schema.js';
import { removeContent, resolveSuggestions } from './suggestions.js';

// shortcut: a dot always ends a sentence, so "Dr. Smith" counts as two, list abbreviations if reviewers trip over it
const sentences = new Intl.Segmenter('en', { granularity: 'sentence' });

const wordMarks = (marks) => marks.filter((mark) => mark.type.name === 'insertion' || mark.type.name === 'deletion');
const isBlank = ({ text }) => !text.trim();

const ENDS = /\p{Sentence_Terminal}[\p{P}\s]*$/u;

// Whether something with these marks is there once the suggestions that isAccepted(id) are applied, and the rest are not.
const isShown = (marks, isAccepted) => wordMarks(marks).every((mark) => isAccepted(mark.attrs.id) === (mark.type.name === 'insertion'));
const readAs = (pieces, isAccepted) => pieces.filter(({ marks }) => isShown(marks, isAccepted)).map(({ text }) => text).join('');

// The document as sentences, each a list of { text, marks, isBreak }. One ends only where it does in every version. Where
// someone joined or split sentences, those count as one.
const sentencesOf = (doc, versions) => {
  const readings = [0, ...new Set(versions.values())].map((number) => (id) => versions.get(id) <= number);
  const found = [];
  let previous = [];
  doc.forEach((paragraph) => {
    const ends = [...sentences.segment(paragraph.textContent)].map(({ index, segment }) => index + segment.length);
    const pieces = [];
    let offset = 0;
    paragraph.forEach(({ text, marks }) => {
      for (let start = 0; start < text.length; ) {
        const end = ends.find((position) => position > offset);
        const part = text.slice(start, start + end - offset);
        start += part.length;
        offset += part.length;
        pieces.push({ text: part, marks, isEnd: offset === end });
      }
    });
    const isApart = (isAccepted) => isShown(paragraph.marks, isAccepted) || !readAs(pieces, isAccepted).trim() || !readAs(previous, isAccepted).trim();
    if (!found.length || readings.every(isApart)) found.push([]);
    found.at(-1).push({ text: '\n', marks: paragraph.marks, isBreak: true });
    pieces.forEach((piece, index) => {
      const sentence = found.at(-1);
      sentence.push(piece);
      const isComplete = (isAccepted) => {
        const text = readAs(sentence, isAccepted);
        return !text.trim() || ENDS.test(text);
      };
      if (piece.isEnd && index < pieces.length - 1 && readings.every(isComplete)) found.push([]);
    });
    previous = pieces;
  });
  return found;
};

// How a sentence reads with only the suggestions that isAccepted(id) applied.
const readWith = (group, isAccepted) => {
  const parts = [];
  group.forEach(({ index, pieces }, position) => {
    if (position && index > group[position - 1].index + 1) parts.push({ text: ' … ', isNew: false });
    for (const { text, marks } of pieces) {
      if (isShown(marks, isAccepted)) parts.push({ text, isNew: marks.some((mark) => mark.type.name === 'insertion') });
    }
  });
  return parts;
};

// Sentences whose words more than one person wants to change. Accepting some of each person's changes could leave a
// sentence nobody wrote, so the student picks one of the sentences instead. `versions` maps each shared suggestion to its
// version number; a later version was written on top of the earlier ones. Formatting alone is not a conflict.
// A suggestion that spans several sentences ties them together.
// shortcut: two people who drafted at the same time did not build on each other, store what each draft started from if that comes up
const listConflicts = (doc, versions) => {
  const authors = new Set();
  doc.descendants((node) => {
    for (const { attrs } of wordMarks(node.marks)) if (versions.has(attrs.id)) authors.add(authorOf(attrs.id));
  });
  if (authors.size < 2) return [];

  let groups = [];
  sentencesOf(doc, versions).forEach((pieces, index) => {
    const marks = pieces.filter((piece) => piece.isBreak || !isBlank(piece)).flatMap((piece) => wordMarks(piece.marks));
    const ids = new Set(marks.map((mark) => mark.attrs.id).filter((id) => versions.has(id)));
    if (!ids.size) return;
    const isTied = (group) => !group.ids.isDisjointFrom(ids);
    const tied = groups.filter(isTied);
    groups = groups.filter((group) => !isTied(group));
    groups.push({
      ids: tied.reduce((all, group) => all.union(group.ids), ids),
      sentences: [...tied.flatMap((group) => group.sentences), { index, pieces }].sort((a, b) => a.index - b.index),
    });
  });

  return groups
    .filter(({ ids }) => new Set([...ids].map(authorOf)).size > 1)
    .map(({ ids, sentences: group }) => {
      const choices = [];
      for (const id of [...ids].sort((a, b) => versions.get(a) - versions.get(b))) {
        if (choices.at(-1)?.author !== authorOf(id)) choices.push({ author: authorOf(id), ids: [] });
        choices.at(-1).ids.push(id);
        choices.at(-1).version = versions.get(id);
      }
      for (const choice of choices) choice.parts = readWith(group, (id) => versions.get(id) <= choice.version);
      return { ids: [...ids], original: readWith(group, () => false), choices };
    });
};

// Gives suggestions new ids, from `moved` (old id to new). Text one of them added and the other took out again goes.
const renameSuggestions = (tr, moved) => {
  const changes = [];
  const ranges = [];
  const breaks = [];
  tr.doc.descendants((node, pos) => {
    const old = node.marks.filter(isSuggestion);
    if (!old.some((mark) => moved.has(mark.attrs.id))) return;
    const end = pos + node.nodeSize;
    const renamed = old.map((mark) => mark.type.create({ ...mark.attrs, id: moved.get(mark.attrs.id) ?? mark.attrs.id }));
    const added = renamed.find((mark) => mark.type.name === 'insertion');
    if (added && renamed.some((mark) => mark.type.name === 'deletion' && mark.attrs.id === added.attrs.id)) {
      if (node.isText) {
        ranges.push({ from: pos, to: end });
        return;
      }
      breaks.push(pos);
    }
    // All of them, so they keep their order.
    for (const mark of old) changes.push(() => (node.isText ? tr.removeMark(pos, end, mark) : tr.removeNodeMark(pos, mark)));
    for (const mark of renamed) changes.push(() => (node.isText ? tr.addMark(pos, end, mark) : tr.addNodeMark(pos, mark)));
  });
  for (const change of changes) change();
  removeContent(tr, ranges, breaks);
};

const apply = (tr, accepted, rejected, moved = new Map()) => {
  resolveSuggestions(tr, (id) => accepted.has(id), true);
  resolveSuggestions(tr, (id) => rejected.has(id) && !moved.has(id), false);
  if (moved.size) renameSuggestions(tr, moved);
  return { accepted, rejected };
};

// Accepts or rejects the suggestions in `wanted`. In a sentence several people changed:
// - accepting one also accepts the earlier ones it was written on top of;
// - rejecting one that someone built on leaves their sentence whole: what they kept of it becomes part of their suggestion;
// - either way, what stays undecided becomes one suggestion per person, so it is still a whole sentence or nothing.
// Returns the ids it accepted and rejected.
const settleSuggestions = (tr, versions, wanted, accept) => {
  const accepted = new Set(accept ? wanted : []);
  const rejected = new Set(accept ? [] : wanted);
  const moved = new Map();
  for (const { ids, choices } of listConflicts(tr.doc, versions)) {
    const mine = ids.filter((id) => wanted.has(id));
    if (!mine.length) continue;
    if (accept) {
      const upTo = Math.max(...mine.map((id) => versions.get(id)));
      for (const id of ids) if (versions.get(id) <= upTo) accepted.add(id);
    }
    // From the top down, so a rejected one finds who built on it.
    let above = null;
    for (const choice of choices.toReversed()) {
      const kept = choice.ids.filter((id) => !accepted.has(id) && !rejected.has(id));
      if (above) for (const id of choice.ids) if (rejected.has(id)) moved.set(id, above);
      if (!kept.length) continue;
      const isBuiltOn = accept || choices.slice(0, choices.indexOf(choice)).some((earlier) => earlier.ids.some((id) => rejected.has(id)));
      above = kept.at(-1);
      if (isBuiltOn) for (const id of kept) if (id !== above) moved.set(id, above);
    }
  }
  return apply(tr, accepted, rejected, moved);
};

// Settles one whole sentence: as it read in `version`, or 0 for the original. Returns null when `ids` are no longer
// exactly the suggestions in it, because someone changed it meanwhile.
const pickSentence = (tr, versions, ids, version) => {
  const wanted = new Set(ids);
  const conflict = listConflicts(tr.doc, versions).find((item) => item.ids.length === wanted.size && item.ids.every((id) => wanted.has(id)));
  if (!conflict || (version && !conflict.choices.some((choice) => choice.version === version))) return null;
  const isPicked = (id) => versions.get(id) <= version;
  return apply(tr, new Set(ids.filter(isPicked)), new Set(ids.filter((id) => !isPicked(id))));
};

// The suggestions to apply to read the document as `author` left it: theirs, and the earlier ones they built on.
const readByAuthor = (doc, versions, author) => {
  const conflicts = listConflicts(doc, versions);
  return (id) => {
    const choices = conflicts.find((conflict) => conflict.ids.includes(id))?.choices;
    if (!choices) return authorOf(id) === author;
    return versions.get(id) <= (choices.findLast((choice) => choice.author === author)?.version ?? 0);
  };
};

export { listConflicts, settleSuggestions, pickSentence, readByAuthor };
