import { Fragment, Slice } from 'prosemirror-model';
import { Selection, TextSelection } from 'prosemirror-state';
import { AddMarkStep, AddNodeMarkStep, AttrStep, RemoveMarkStep, RemoveNodeMarkStep, ReplaceStep } from 'prosemirror-transform';
import { authorOf, isSuggestion, newSuggestionId, newVersionId, schema, VALUES, valueOf, versionOf } from './schema.js';

const { insertion, deletion, format } = schema.marks;

const ownMark = (marks, type, userId) => marks.find((mark) => mark.type === type && authorOf(mark.attrs.id) === userId);

const mapSlice = (slice, fn) => {
  const mapFragment = (fragment) => {
    const nodes = [];
    fragment.forEach((node) => nodes.push(fn(node.isText ? node : node.copy(mapFragment(node.content)))));
    return Fragment.from(nodes);
  };
  return new Slice(mapFragment(slice.content), slice.openStart, slice.openEnd);
};

const hasRealText = (paragraph) => paragraph.children.some((node) => !insertion.isInSet(node.marks));

// Joins the paragraph starting at `pos` onto the one before it.
const joinAt = (tr, pos) => {
  const { nodeBefore: before, nodeAfter: after } = tr.doc.resolve(pos);
  if (!before || !after) return;
  // The paragraph that holds real text decides the look. One that is empty, or only suggested, does not.
  if (!hasRealText(before) && hasRealText(after) && !before.sameMarkup(after)) {
    // One attribute at a time: rewriting the paragraph would wipe a suggestion someone else adds to it meanwhile.
    const start = pos - before.nodeSize;
    for (const [key, value] of Object.entries(after.attrs)) if (before.attrs[key] !== value) tr.setNodeAttribute(start, key, value);
    for (const mark of after.marks) if (mark.type === format) tr.addNodeMark(start, mark);
  }
  tr.join(pos);
};

// Removes text ranges, then line breaks. Both lists are in document order.
const removeContent = (tr, ranges, breaks) => {
  const start = tr.steps.length;
  for (const { from, to } of ranges.toReversed()) tr.delete(from, to);
  const mapping = tr.mapping.slice(start);
  for (const pos of breaks.toReversed()) joinAt(tr, mapping.map(pos));
};

// Calls onText(node, from, to) and onBreak(paragraph, pos) for what a range covers.
const walkRange = (doc, from, to, onText, onBreak) => {
  const covered = [];
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.isText) onText(node, Math.max(pos, from), Math.min(pos + node.nodeSize, to));
    else if (pos >= from && pos < to) covered.push(pos);
  });
  // The first paragraph has no line break before it, so whole-paragraph ranges at the top use the breaks that follow.
  const breaks = covered[0] === 0 ? covered.map((pos) => pos + doc.nodeAt(pos).nodeSize) : covered;
  for (const pos of breaks) if (doc.nodeAt(pos)) onBreak(doc.nodeAt(pos), pos);
};

// Continues the user's suggestion when they edit right beside it, so typing makes one suggestion and not one per letter.
// While drafting a version, one from an earlier version is left alone.
const adjacentId = (doc, from, to, userId, versionId) => {
  const $from = doc.resolve(from);
  const $to = doc.resolve(to);
  const candidates = [$from.nodeBefore, $to.nodeAfter];
  if ($from.parent.isTextblock && $from.parentOffset === 0) candidates.push($from.parent);
  for (const node of candidates) {
    const mark = node && (ownMark(node.marks, insertion, userId) ?? ownMark(node.marks, deletion, userId));
    if (mark && (!versionId || versionOf(mark.attrs.id) === versionId)) return mark.attrs.id;
  }
  return null;
};

// A fix in the middle of the user's own earlier suggestion belongs to that one.
const enclosingId = (doc, from, to, userId) => {
  const [before, after] = [doc.resolve(from).nodeBefore, doc.resolve(to).nodeAfter].map((node) => node && ownMark(node.marks, insertion, userId)?.attrs.id);
  return before === after ? before : null;
};

const suggestDelete = (tr, from, to, id, userId) => {
  const ranges = [];
  const breaks = [];
  const adds = [];
  const isOwn = (node) => ownMark(node.marks, insertion, userId);
  const isDone = (node) => ownMark(node.marks, deletion, userId);
  walkRange(
    tr.doc,
    from,
    to,
    (node, start, end) => {
      if (isOwn(node)) ranges.push({ from: start, to: end });
      else if (!isDone(node)) adds.push(() => tr.addMark(start, end, deletion.create({ id })));
    },
    (node, pos) => {
      if (isOwn(node)) breaks.push(pos);
      else if (!isDone(node)) adds.push(() => tr.addNodeMark(pos, deletion.create({ id })));
    },
  );
  for (const add of adds) add();
  removeContent(tr, ranges, breaks);
};

const suggestReplace = (tr, from, to, slice, { userId, freshId, versionId }) => {
  const id = adjacentId(tr.doc, from, to, userId, versionId) ?? enclosingId(tr.doc, from, to, userId) ?? freshId;
  const start = tr.steps.length;
  if (to > from) suggestDelete(tr, from, to, id, userId);
  if (!slice.size) return null;

  // New text goes after the text it replaces, and belongs to nobody else's suggestion.
  let at = tr.mapping.slice(start).map(to);
  const inserted = tr.steps.length;
  const mark = insertion.create({ id });
  const withMark = (node) => (ownMark(node.marks, insertion, userId) ? node : node.mark(mark.addToSet(node.marks)));
  // The marks travel inside the inserted content, so nothing can come between the two.
  let content = mapSlice(slice, (node) => {
    const clean = node.mark(node.marks.filter((other) => !isSuggestion(other) || (other.type === insertion && authorOf(other.attrs.id) === userId)));
    return node.isText ? withMark(clean) : clean;
  });
  // The last pasted line takes in what followed the caret. Real text there keeps its own style, so a reject has nothing to undo.
  const $at = tr.doc.resolve(at);
  if (content.openEnd && content.content.childCount > 1 && hasRealText($at.parent.cut($at.parentOffset))) {
    const last = content.content.lastChild;
    const kept = last.type.create($at.parent.attrs, last.content, last.marks);
    content = new Slice(content.content.replaceChild(content.content.childCount - 1, kept), content.openStart, content.openEnd);
  }
  const markBreaks = (first) => {
    const nodes = content.content.content.map((node, index) => (node.isText || index < first ? node : withMark(node)));
    content = new Slice(Fragment.from(nodes), content.openStart, content.openEnd);
  };
  if (at === 0 && !content.openStart && !content.openEnd) {
    // Nothing comes before the first paragraph to break from, so its text moves down into a new one instead.
    const top = tr.doc.firstChild;
    const { attrs } = content.content.firstChild;
    content = new Slice(content.content.addToEnd(top.type.create(top.attrs)), 1, 1);
    for (const [key, value] of Object.entries(attrs)) {
      if (top.attrs[key] !== value) tr.addNodeMark(0, format.create({ id, change: { attrs: { [key]: value } } }));
    }
    at = 1;
  }
  markBreaks(content.openStart ? 1 : 0);
  if (tr.maybeStep(new ReplaceStep(at, at, content)).failed) tr.replace(at, at, content);
  const end = tr.mapping.slice(inserted).map(at);
  walkRange(
    tr.doc,
    at,
    end,
    (node, a, b) => {
      if (!ownMark(node.marks, insertion, userId)) tr.addMark(a, b, mark);
    },
    (node, pos) => {
      if (!ownMark(node.marks, insertion, userId)) tr.addNodeMark(pos, mark);
    },
  );
  return end;
};

const isValue = (type) => Object.hasOwn(VALUES, type.name);
// Without a mark, takes the format off.
const setFormat = (tr, from, to, type, mark) => {
  if (!mark || isValue(type)) tr.removeMark(from, to, type);
  if (mark) tr.addMark(from, to, mark);
};

// Without a mark, proposes to take the format off.
const suggestFormat = (tr, from, to, type, mark, { userId, freshId }) => {
  const work = [];
  tr.doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isText) return;
    const a = Math.max(pos, from);
    const b = Math.min(pos + node.nodeSize, to);
    if (ownMark(node.marks, insertion, userId)) {
      work.push(() => setFormat(tr, a, b, type, mark));
      return;
    }
    const mine = node.marks.filter(
      (m) => m.type === format && authorOf(m.attrs.id) === userId && m.attrs.change.mark === type.name,
    );
    work.push(() => {
      for (const old of mine) tr.removeMark(a, b, old);
      // Asking for the format the text already has just withdraws the earlier proposal.
      const isSame = mark && isValue(type) ? valueOf(node.marks, type.name) === mark.attrs.value : Boolean(type.isInSet(node.marks)) === Boolean(mark);
      if (!isSame) {
        const change = { mark: type.name, add: Boolean(mark), ...(mark && isValue(type) && { value: mark.attrs.value }) };
        tr.addMark(a, b, format.create({ id: freshId, change }));
      }
    });
  });
  for (const run of work) run();
};

const suggestAttr = (tr, pos, attr, value, { userId, freshId }) => {
  const node = tr.doc.nodeAt(pos);
  if (!node) return;
  // Never applied directly, even on the user's own new line: real text can end up there while others edit.
  const id = ownMark(node.marks, insertion, userId)?.attrs.id ?? freshId;
  for (const mark of node.marks) {
    if (mark.type === format && authorOf(mark.attrs.id) === userId && attr in mark.attrs.change.attrs) tr.removeNodeMark(pos, mark);
  }
  if (node.attrs[attr] !== value) tr.addNodeMark(pos, format.create({ id, change: { attrs: { [attr]: value } } }));
};

const carryOver = (original, tr) => {
  if (original.scrolledIntoView) tr.scrollIntoView();
  if (original.storedMarksSet) tr.setStoredMarks(original.storedMarks);
  for (const key of ['uiEvent', 'paste', 'composition']) if (original.getMeta(key) !== undefined) tr.setMeta(key, original.getMeta(key));
  return tr;
};

// Turns an ordinary edit into a suggested one.
const toSuggestion = (original, state, userId, versionId) => {
  const tr = state.tr;
  const context = { userId, freshId: versionId ? newSuggestionId(versionId) : newVersionId(userId), versionId };
  let caret = null;
  const suggest = (step, index) => {
    const back = original.mapping.slice(0, index).invert();
    const place = (pos, assoc) => tr.mapping.map(back.map(pos, assoc), assoc);
    if (step.mark && isSuggestion(step.mark)) {
      // Already a suggestion.
      if (step instanceof AddMarkStep) tr.addMark(place(step.from, 1), place(step.to, -1), step.mark);
      else if (step instanceof RemoveMarkStep) tr.removeMark(place(step.from, 1), place(step.to, -1), step.mark);
      else if (step instanceof AddNodeMarkStep) tr.addNodeMark(place(step.pos, 1), step.mark);
      else if (step instanceof RemoveNodeMarkStep) tr.removeNodeMark(place(step.pos, 1), step.mark);
    } else if (step instanceof ReplaceStep) {
      const from = place(step.from, 1);
      const to = Math.max(from, place(step.to, step.to > step.from ? -1 : 1));
      const before = tr.steps.length;
      caret = suggestReplace(tr, from, to, step.slice, context);
      if (caret === null) {
        // Forward delete steps over the struck text; backspace stays in front of it.
        const forward = state.selection.empty && state.selection.from === step.from;
        caret = tr.mapping.slice(before).map(forward ? to : from, forward ? 1 : -1);
      }
    } else if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) {
      suggestFormat(tr, place(step.from, 1), place(step.to, -1), step.mark.type, step instanceof AddMarkStep ? step.mark : null, context);
    } else if (step instanceof AttrStep) {
      suggestAttr(tr, place(step.pos, 1), step.attr, step.value, context);
    } else {
      throw new Error(`Cannot suggest a ${step.constructor.name}`);
    }
  };
  // Some marks travel in one step that holds several.
  original.steps.forEach((step, index) => (step.steps ?? [step]).forEach((part) => suggest(part, index)));
  const cleared = original.getMeta('clearFormat');
  if (cleared) suggestFormat(tr, tr.mapping.map(cleared.from), tr.mapping.map(cleared.to), cleared.type, null, context);
  if (caret !== null) tr.setSelection(TextSelection.near(tr.doc.resolve(caret), -1));
  return carryOver(original, tr);
};

// Direct typing in the middle of a suggestion must not become part of it, unless it is the user's own new text.
const toDirectEdit = (original, state, userId) => {
  // Dragged text is not new, so it keeps its suggestions.
  if (original.getMeta('uiEvent') === 'drop') return original;
  const bad = (mark) => isSuggestion(mark) && !(mark.type === insertion && authorOf(mark.attrs.id) === userId);
  let dirty = false;
  const steps = original.steps.map((step) => {
    if (!(step instanceof ReplaceStep)) return step;
    let found = false;
    const slice = mapSlice(step.slice, (node) => {
      if (!node.isText || !node.marks.some(bad)) return node;
      found = true;
      return node.mark(node.marks.filter((mark) => !bad(mark)));
    });
    dirty ||= found;
    return found ? new ReplaceStep(step.from, step.to, slice, step.structure) : step;
  });
  if (!dirty) return original;
  const tr = state.tr;
  for (const step of steps) tr.step(step);
  tr.setSelection(Selection.fromJSON(tr.doc, original.selection.toJSON()));
  return carryOver(original, tr);
};

// Every local edit goes through here. Undo, redo and other people's edits must not. Suggestions with the same
// `versionId` are shared, and can be settled, together.
const interceptEdit = (tr, state, { userId, suggesting, versionId }) => {
  // Clearing a format that is only proposed changes no text, but does withdraw the proposal.
  if (!tr.docChanged && !tr.getMeta('clearFormat')) return tr;
  return suggesting ? toSuggestion(tr, state, userId, versionId) : toDirectEdit(tr, state, userId);
};

// Accepts or rejects every suggestion that matches(id).
const resolveSuggestions = (tr, matches, accept) => {
  const ranges = [];
  const breaks = [];
  const changes = [];
  tr.doc.descendants((node, pos) => {
    const marks = node.marks.filter((mark) => isSuggestion(mark) && matches(mark.attrs.id));
    if (!marks.length) return;
    const end = pos + node.nodeSize;
    if (marks.some((mark) => mark.type === (accept ? deletion : insertion))) {
      if (node.isText) {
        ranges.push({ from: pos, to: end });
        return;
      }
      breaks.push(pos);
    }
    for (const mark of marks) {
      changes.push(() => (node.isText ? tr.removeMark(pos, end, mark) : tr.removeNodeMark(pos, mark)));
      if (mark.type !== format || !accept) continue;
      const { change } = mark.attrs;
      if (change.attrs) {
        // Only a paragraph has these. An odd request can put them on text, where applying them would throw.
        if (!node.isText) for (const [key, value] of Object.entries(change.attrs)) changes.push(() => tr.setNodeAttribute(pos, key, value));
      } else {
        const type = schema.marks[change.mark];
        changes.push(() => setFormat(tr, pos, end, type, change.add && type.create({ value: change.value })));
      }
    }
  });
  for (const change of changes) change();
  removeContent(tr, ranges, breaks);
  return tr;
};

// One entry per suggestion, in document order, for the side cards. Text from separate places has … in between.
const listSuggestions = (doc) => {
  const found = new Map();
  const places = {};
  let unchanged = 0; // how many stretches of unchanged text came before
  doc.descendants((node, pos) => {
    if (node.isText && !node.marks.some(({ type }) => type === insertion || type === deletion)) unchanged++;
    for (const mark of node.marks.filter(isSuggestion)) {
      const { id, change } = mark.attrs;
      if (!found.has(id)) found.set(id, { id, author: authorOf(id), inserted: '', deleted: '', formats: [], from: pos, to: pos });
      const entry = found.get(id);
      entry.to = pos + (node.isText ? node.nodeSize : 1);
      if (mark.type !== format) {
        const key = mark.type === insertion ? 'inserted' : 'deleted';
        const seen = (places[id] ??= {});
        entry[key] += (entry[key] && seen[key] !== unchanged ? ' … ' : '') + (node.isText ? node.text : '\n');
        seen[key] = unchanged;
      } else if (!entry.formats.some((known) => JSON.stringify(known) === JSON.stringify(change))) entry.formats.push(change);
    }
  });
  return [...found.values()];
};

export { hasRealText, removeContent, interceptEdit, resolveSuggestions, listSuggestions };
