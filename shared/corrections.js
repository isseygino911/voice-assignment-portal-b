import { AddMarkStep, AddNodeMarkStep, ReplaceStep, Transform } from 'prosemirror-transform';
import { authorOf, isSuggestion, schema } from './schema.js';
import { hasRealText } from './suggestions.js';

const MAX_PATCHED = 2000;

// Some marks travel in one step that holds several.
const flatten = (steps) => steps.flatMap((step) => step.steps ?? [step]);

// The text each wanted suggestion mark covers in a range, with the position of every character. A line break is "\n".
const coverage = (doc, from, to, wanted) => {
  const found = new Map();
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isText && pos < from) return;
    for (const mark of node.marks) {
      if (!isSuggestion(mark) || !wanted(mark)) continue;
      const key = JSON.stringify(mark);
      if (!found.has(key)) found.set(key, { mark, text: '', at: [] });
      const entry = found.get(key);
      const start = Math.max(from, pos);
      const text = node.isText ? node.text.slice(start - pos, to - pos) : '\n';
      entry.text += text;
      for (let i = 0; i < text.length; i++) entry.at.push(start + i);
    }
  });
  return [...found.values()];
};

// Everything the steps newly put under somebody else's suggestion, with positions in the final document.
const borrowedMarks = (before, steps, userId) => {
  const isForeign = (mark) => authorOf(mark.attrs.id) !== userId;
  const claims = [];
  let doc = before;
  for (const step of flatten(steps)) {
    const previous = doc;
    doc = step.apply(doc).doc;
    const map = step.getMap();
    for (const claim of claims) {
      claim.at = claim.at.map((pos) => {
        const moved = pos === null ? null : map.mapResult(pos, 1);
        return !moved || moved.deletedAfter ? null : moved.pos;
      });
    }
    if (step instanceof AddMarkStep || step instanceof AddNodeMarkStep) {
      if (!isSuggestion(step.mark) || !isForeign(step.mark)) continue;
      const from = step.from ?? step.pos;
      const had = new Set(coverage(previous, from, step.to ?? from + 1, (mark) => mark.eq(step.mark)).flatMap(({ at }) => at));
      for (const { mark, text, at } of coverage(doc, from, step.to ?? from + 1, (other) => other.eq(step.mark))) {
        const fresh = at.map((pos, index) => ({ pos, char: text[index] })).filter(({ pos }) => !had.has(pos));
        if (fresh.length) claims.push({ mark, text: fresh.map(({ char }) => char).join(''), at: fresh.map(({ pos }) => pos) });
      }
    } else {
      const current = doc;
      map.forEach((oldStart, oldEnd, from, to) => claims.push(...coverage(current, from, to, isForeign)));
    }
  }
  return claims;
};

// Real text keeps its look when a suggested line break is put in front of it or taken out. The sender saw to that, unless
// someone else's edit arrived first and changed which text that is. Returns [{ pos, attrs }].
const misplacedLooks = (before, steps) => {
  let found = [];
  let doc = before;
  for (const step of flatten(steps)) {
    // What a paragraph should look like by now, counting corrections still to be made.
    const looks = (node, pos) => found.find((item) => item.pos === pos)?.attrs ?? node.attrs;
    let next = null;
    if (step instanceof ReplaceStep && !step.slice.size) {
      const [$from, $to] = [doc.resolve(step.from), doc.resolve(step.to)];
      const isJoin = $from.depth === 1 && $to.depth === 1 && !$from.sameParent($to);
      if (isJoin && schema.marks.insertion.isInSet($to.parent.marks) && !hasRealText($from.parent) && hasRealText($to.parent.cut($to.parentOffset))) {
        next = { pos: $from.before(), attrs: looks($to.parent, $to.before()) };
      }
    }
    const last = step instanceof ReplaceStep && step.slice.openEnd && step.slice.content.childCount > 1 && step.slice.content.lastChild;
    if (last && schema.marks.insertion.isInSet(last.marks)) {
      const $to = doc.resolve(step.to);
      const pos = step.from + step.slice.size - (last.nodeSize - step.slice.openEnd);
      if (hasRealText($to.parent.cut($to.parentOffset))) next = { pos, attrs: looks($to.parent, $to.before()) };
    }
    // A paragraph joined onto the one before it is gone, and so is its correction.
    found = found
      .map(({ pos, attrs }) => ({ moved: step.getMap().mapResult(pos, 1), attrs }))
      .filter(({ moved }) => !moved.deletedAfter && moved.pos !== next?.pos)
      .map(({ moved, attrs }) => ({ pos: moved.pos, attrs }))
      .concat(next ?? []);
    doc = step.apply(doc).doc;
  }
  return found;
};

// How much of `text` the suggestion is known to have held: [characters at the start, characters at the end].
// Someone may have typed inside it since, so what lies between the two ends is not its own.
const knownEnds = (text, known) => {
  if (known.includes(text)) return [text.length, 0];
  if (text.length > MAX_PATCHED) return [0, 0];
  for (let start = text.length - 1; start > 0; start--) {
    const index = known.indexOf(text.slice(0, start));
    if (index === -1) continue;
    const rest = known.slice(index + start);
    for (let end = text.length - start; end > 0; end--) if (rest.startsWith(text.slice(-end))) return [start, end];
    return [start, 0];
  }
  return [0, 0];
};

// The steps the server adds after someone's edit to put right what their editor could not know, or should not have sent.
// Nobody can add to another person's suggestion. Undo may bring one back, so each borrowed mark is checked against what
// the suggestion held before: in `before`, then in `earlier`, an iterable of older states. The mark comes
// off everything else. The words themselves stay.
const findCorrections = async (before, after, steps, userId, earlier) => {
  const claims = borrowedMarks(before, steps, userId).map((claim) => ({ ...claim, ends: [0, 0], checked: null }));
  const isOpen = ({ text, ends }) => ends[0] + ends[1] < text.length;
  const check = (doc) => {
    for (const claim of claims.filter(isOpen)) {
      const known = coverage(doc, 0, doc.content.size, (mark) => mark.eq(claim.mark))[0]?.text ?? '';
      if (known === claim.checked) continue;
      claim.checked = known;
      const ends = knownEnds(claim.text, known);
      if (ends[0] + ends[1] > claim.ends[0] + claim.ends[1]) claim.ends = ends;
    }
  };
  if (claims.length) check(before);
  if (claims.some(isOpen)) {
    for await (const doc of earlier) {
      check(doc);
      if (!claims.some(isOpen)) break;
    }
  }

  const tr = new Transform(after);
  for (const { mark, text, at, ends } of claims) {
    const wrong = at.slice(ends[0], text.length - ends[1]).filter((pos) => pos !== null);
    for (let i = 0; i < wrong.length; i++) {
      const from = wrong[i];
      if (!tr.doc.nodeAt(from).isText) {
        tr.removeNodeMark(from, mark);
        continue;
      }
      while (wrong[i + 1] === wrong[i] + 1 && tr.doc.nodeAt(wrong[i + 1])?.isText) i++;
      tr.removeMark(from, wrong[i] + 1, mark);
    }
  }
  for (const { pos, attrs } of misplacedLooks(before, steps)) {
    const node = tr.doc.nodeAt(pos);
    if (node?.isTextblock) for (const [key, value] of Object.entries(attrs)) if (node.attrs[key] !== value) tr.setNodeAttribute(pos, key, value);
  }
  return tr.steps;
};

// Replays log rows and yields the document as it stood before each request. States inside one request do not count as
// proof, because a request could plant its own.
const statesBetween = function* (startDoc, rows, parse, previous = null) {
  let doc = startDoc;
  for (const row of rows) {
    if (!previous || previous.userId !== row.userId || Number(previous.createdAt) !== Number(row.createdAt)) yield doc;
    doc = parse(row.step).apply(doc).doc;
    previous = row;
  }
};

export { findCorrections, flatten, statesBetween };
