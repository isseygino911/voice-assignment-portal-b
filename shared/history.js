import { Mark } from 'prosemirror-model';
import { AddMarkStep, AttrStep, RemoveMarkStep, RemoveNodeMarkStep, ReplaceStep, Step } from 'prosemirror-transform';
import { flatten } from './corrections.js';
import { authorOf, FORMATS, isSuggestion, schema, VALUES, valueOf } from './schema.js';

// Google does not publish its grouping rule. These gaps are ours.
const VERSION_GAP_MS = 10 * 60 * 1000;
const DETAIL_GAP_MS = 60 * 1000;

// What each position of a document holds: a character, the start of a paragraph, or nothing we show.
const contentOf = (doc) => {
  const items = new Array(doc.content.size).fill(null);
  doc.descendants((node, pos) => {
    if (!node.isText) items[pos] = { attrs: node.attrs, marks: node.marks };
    else for (let i = 0; i < node.nodeSize; i++) items[pos + i] = { text: node.text[i], marks: node.marks };
  });
  return items;
};

const markOf = (item, type) => item.marks.find((mark) => mark.type.name === type);
// Suggested text is not part of the document until it is accepted.
const isInDocument = (item) => !markOf(item, 'insertion');
const formatsOf = (item) => FORMATS.filter((name) => markOf(item, name));
const valuesOf = (item) => Object.fromEntries(Object.keys(VALUES).map((name) => [name, valueOf(item.marks, name)]).filter(([, value]) => value !== null));
const lookOf = (item) => JSON.stringify([item.attrs, formatsOf(item), valuesOf(item)]);

// Replays logged steps, following every character so each change can be credited to the person who made it.
const trace = (startDoc, rows) => {
  let doc = startDoc;
  const first = Array.from({ length: doc.content.size }, () => ({}));
  const tokens = [...first];
  for (const { step: json, userId, action } of rows) {
    const step = Step.fromJSON(schema, json);
    const acceptedIds = action?.type === 'accept' ? new Set(action.ids) : null;
    const before = doc;
    const result = step.apply(doc);
    if (result.failed) throw new Error(`History step failed: ${result.failed}`);
    doc = result.doc;

    for (const { from, to, mark } of flatten([step]).filter((part) => part instanceof AddMarkStep || part instanceof RemoveMarkStep)) {
      for (let pos = from; pos < to; pos++) {
        if (!isSuggestion(mark)) tokens[pos].formattedBy = userId;
        else if (acceptedIds?.has(mark.attrs.id)) Object.assign(tokens[pos], { acceptedBy: userId, suggestedBy: authorOf(mark.attrs.id) });
      }
    }
    if (step instanceof RemoveNodeMarkStep && acceptedIds?.has(step.mark.attrs.id)) {
      Object.assign(tokens[step.pos], { acceptedBy: userId, suggestedBy: authorOf(step.mark.attrs.id) });
    } else if (step instanceof AttrStep) {
      tokens[step.pos].formattedBy = userId;
    }

    step.getMap().forEach((oldStart, oldEnd, newStart, newEnd) => {
      const shift = newStart - oldStart;
      for (let pos = oldStart; pos < oldEnd; pos++) {
        const token = tokens[pos + shift];
        token.removedBy = userId;
        if (!acceptedIds) continue;
        const node = before.nodeAt(pos);
        const mark = node?.marks.find((m) => m.type.name === 'deletion' && acceptedIds.has(m.attrs.id));
        if (mark) Object.assign(token, { removedBy: authorOf(mark.attrs.id), removalAcceptedBy: userId });
      }
      const added = Array.from({ length: newEnd - newStart }, () => ({ addedBy: userId }));
      const rest = tokens.splice(newStart).slice(oldEnd - oldStart);
      for (const token of added) tokens.push(token);
      for (const token of rest) tokens.push(token);
    });
  }
  return { doc, first, last: tokens };
};

const describe = (token, now, was) => {
  const pendingInsert = markOf(now, 'insertion');
  if (pendingInsert) return { change: 'pending-add', by: token.addedBy ?? authorOf(pendingInsert.attrs.id) };
  if (!was || !isInDocument(was)) {
    const by = token.addedBy ?? authorOf(markOf(was, 'insertion').attrs.id);
    return { change: 'add', by, acceptedBy: token.acceptedBy };
  }
  const pendingDelete = markOf(now, 'deletion');
  if (pendingDelete) return { change: 'pending-del', by: authorOf(pendingDelete.attrs.id) };
  if (lookOf(now) !== lookOf(was)) return { change: 'format', by: token.suggestedBy ?? token.formattedBy, acceptedBy: token.acceptedBy };
  return {};
};

// Compares a document with its state after `rows` of the edit log. Returns paragraphs of text runs, each run
// carrying { change, by, acceptedBy }. Removed text is included where it used to be.
const diffVersions = (startDoc, rows) => {
  const { doc, first, last } = trace(startDoc, rows);
  const oldItems = contentOf(startDoc);
  const newItems = contentOf(doc);
  const oldIndex = new Map(first.map((token, index) => [token, index]));
  const survivors = new Set(last);
  const paragraphs = [];

  const emit = (item, info) => {
    if (item.attrs) {
      paragraphs.push({ attrs: item.attrs, ...info, runs: [] });
      return;
    }
    const { runs } = paragraphs.at(-1);
    const values = valuesOf(item);
    const run = { formats: formatsOf(item), ...(Object.keys(values).length && { values }), ...info };
    const key = JSON.stringify(run);
    if (runs.at(-1)?.key === key) runs.at(-1).text += item.text;
    else runs.push({ ...run, key, text: item.text });
  };

  let next = 0;
  const flushRemoved = () => {
    for (; next < first.length && !survivors.has(first[next]); next++) {
      const item = oldItems[next];
      const { removedBy, removalAcceptedBy } = first[next];
      if (item && isInDocument(item)) emit(item, { change: 'del', by: removedBy, acceptedBy: removalAcceptedBy });
    }
  };
  last.forEach((token, index) => {
    flushRemoved();
    const was = oldItems[oldIndex.get(token)];
    if (oldIndex.has(token)) next++;
    if (newItems[index]) emit(newItems[index], describe(token, newItems[index], was));
  });
  flushRemoved();
  return paragraphs.map(({ runs, ...paragraph }) => ({ ...paragraph, runs: runs.map(({ key, ...run }) => run) }));
};

// Turns tr.doc back into `target`, given the log `rows` between the two. Only what differs is touched, so history shows
// the real changes and text someone is typing elsewhere is left alone.
const restoreVersion = (tr, target, rows) => {
  const { first, last } = trace(target, rows);
  const current = tr.doc;
  const targetItems = contentOf(target);
  const currentItems = contentOf(current);
  const targetIndex = new Map(first.map((token, index) => [token, index]));
  const gaps = [];
  const runs = [];
  let from = 0;
  let a = 0;
  const closeGap = (to, b) => {
    if (to > from || b > a) gaps.push(new ReplaceStep(from, to, target.slice(a, b)));
  };

  last.forEach((token, index) => {
    const wanted = targetIndex.get(token);
    if (wanted === undefined) return;
    closeGap(index, wanted);
    from = index + 1;
    a = wanted + 1;
    const now = currentItems[index];
    const then = targetItems[wanted];
    if (!now) return;
    if (now.attrs) {
      for (const [key, value] of Object.entries(then.attrs)) if (now.attrs[key] !== value) tr.setNodeAttribute(index, key, value);
    }
    if (Mark.sameSet(now.marks, then.marks)) return;
    const run = runs.at(-1);
    if (now.text && run?.to === index && run.now === now.marks && run.then === then.marks) run.to++;
    else runs.push({ from: index, to: index + 1, isText: Boolean(now.text), now: now.marks, then: then.marks });
  });
  closeGap(last.length, first.length);
  // Overlapping suggestions keep the order they were made in, so the whole set is put back and not just what is missing.
  for (const run of runs) {
    for (const mark of run.now) run.isText ? tr.removeMark(run.from, run.to, mark) : tr.removeNodeMark(run.from, mark);
    for (const mark of run.then) run.isText ? tr.addMark(run.from, run.to, mark) : tr.addNodeMark(run.from, mark);
  }
  for (const step of gaps.toReversed()) tr.step(step);
  if (!tr.doc.eq(target)) throw new Error('Restore did not reach the requested version');
  return tr;
};

const group = (rows, startsNew) => {
  const groups = [];
  for (const row of rows) {
    const current = groups.at(-1);
    if (current && !startsNew(current.at(-1), row)) current.push(row);
    else groups.push([row]);
  }
  return groups;
};

const summarize = (rows) => ({
  fromVersion: rows[0].version - 1,
  version: rows.at(-1).version,
  at: rows.at(-1).createdAt,
  editors: [...new Set(rows.map((row) => row.userId))],
  restoredFrom: rows.at(-1).action?.type === 'restore' ? rows.at(-1).action.version : undefined,
});

// Groups the log ({ version, userId, createdAt, action }, oldest first) into versions, newest first. `cuts` are
// versions that must stay reachable, such as named ones and the state just before a restore.
const groupVersions = (rows, names = new Map()) => {
  const isRestore = (row) => row.action?.type === 'restore';
  const splits = (gap) => (previous, row) =>
    row.createdAt - previous.createdAt > gap ||
    names.has(previous.version) ||
    (isRestore(row) || isRestore(previous)) && row.action?.batch !== previous.action?.batch;
  const withName = (summary) => ({ ...summary, name: names.get(summary.version) ?? null });
  return group(rows, splits(VERSION_GAP_MS))
    .map((items) => {
      const details = group(items, (a, b) => splits(DETAIL_GAP_MS)(a, b) || a.userId !== b.userId);
      return { ...withName(summarize(items)), details: details.map((part) => withName(summarize(part))).toReversed() };
    })
    .toReversed();
};

export { diffVersions, groupVersions, restoreVersion };
