import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { EditorState } from 'prosemirror-state';
import { Transform } from 'prosemirror-transform';
import { listConflicts, pickSentence, settleSuggestions } from '../conflicts.js';
import { cleanCopy, suggestedCopy } from '../review.js';
import { newVersionId, schema } from '../schema.js';
import { interceptEdit, listSuggestions } from '../suggestions.js';

const ALEX = 1;
const TARA = 2;
const BOB = 3;

const docOf = (...texts) => schema.node('doc', null, texts.map((text) => schema.node('paragraph', null, text ? schema.text(text) : null)));
const textOf = (doc) => doc.textBetween(0, doc.content.size, '\n');
const read = (parts) => parts.map(({ text }) => text).join('').trim();

// A document several people suggest on, one numbered version after another.
const review = (...texts) => {
  const self = { doc: docOf(...texts), versions: new Map() };
  let number = 0;
  // Each edit is [words to find, what to put there], or a function of the transaction. Finds only words still showing.
  self.share = (author, ...edits) => {
    const versionId = newVersionId(author);
    number++;
    for (const edit of edits) {
      const state = EditorState.create({ doc: self.doc });
      const { tr } = state;
      if (typeof edit === 'function') edit(tr);
      else {
        const [find, put] = edit;
        let from = null;
        self.doc.descendants((node, pos) => {
          const at = node.isText && !node.marks.some((mark) => mark.type.name === 'deletion') ? node.text.indexOf(find) : -1;
          if (at >= 0) from ??= pos + at;
        });
        assert.notEqual(from, null, `"${find}" not found`);
        if (put) tr.insertText(put, from, from + find.length);
        else tr.delete(from, from + find.length);
      }
      self.doc = interceptEdit(tr, state, { userId: author, suggesting: true, versionId }).doc;
    }
    for (const { id } of listSuggestions(self.doc)) if (!self.versions.has(id)) self.versions.set(id, number);
    return self;
  };
  self.conflicts = () => listConflicts(self.doc, self.versions);
  self.choices = () => self.conflicts().map(({ original, choices }) => [read(original), ...choices.map(({ parts }) => read(parts))]);
  self.idsOf = (version) => listSuggestions(self.doc).map(({ id }) => id).filter((id) => self.versions.get(id) === version);
  self.settle = (ids, accept) => {
    const tr = new Transform(self.doc);
    const settled = settleSuggestions(tr, self.versions, new Set(ids), accept);
    tr.doc.check();
    self.doc = tr.doc;
    return settled;
  };
  self.accept = (version) => (self.settle(self.idsOf(version), true), self);
  self.reject = (version) => (self.settle(self.idsOf(version), false), self);
  self.pick = (version, index = 0) => {
    const tr = new Transform(self.doc);
    assert.ok(pickSentence(tr, self.versions, self.conflicts()[index].ids, version));
    self.doc = tr.doc;
    return self;
  };
  self.now = () => textOf(cleanCopy(self.doc));
  self.pending = () => listSuggestions(self.doc).length;
  self.ifAccepted = () => textOf(suggestedCopy(self.doc));
  return self;
};

const ORIGINAL = 'The team visited the museum.';
const ALEXS = 'The team visited the old science museum.';
const TARAS = 'The team toured the old history museum.';
const museum = () => review(ORIGINAL).share(ALEX, [' museum', ' old science museum']).share(TARA, ['visited', 'toured'], ['science', 'history']);
// The same, with Alex adding words and not replacing any.
const added = () => review(ORIGINAL).share(ALEX, (tr) => tr.insertText('old science ', 22)).share(TARA, ['visited', 'toured'], ['science', 'history']);

for (const [label, make] of [['words added', added], ['words replaced', museum]]) {
  describe(`a sentence two people changed (${label})`, () => {
    test('offers the original and each whole sentence', () => assert.deepEqual(make().choices(), [[ORIGINAL, ALEXS, TARAS]]));

    for (const [name, version, text] of [['original', 0, ORIGINAL], ["Alex's", 1, ALEXS], ["Tara's", 2, TARAS]]) {
      test(`picking ${name} settles it`, () => {
        const doc = make().pick(version);
        assert.deepEqual([doc.now(), doc.pending()], [text, 0]);
      });
    }

    test("rejecting Alex's leaves the original or Tara's whole sentence", () => {
      const doc = make().reject(1);
      assert.deepEqual([doc.now(), doc.ifAccepted(), doc.pending()], [ORIGINAL, TARAS, 1]);
      assert.equal(make().reject(1).accept(2).now(), TARAS);
      assert.equal(make().reject(1).reject(2).now(), ORIGINAL);
    });

    test("accepting Alex's leaves Tara's whole sentence to decide on", () => {
      const doc = make().accept(1);
      assert.deepEqual([doc.now(), doc.ifAccepted(), doc.pending()], [ALEXS, TARAS, 1]);
      const [{ deleted, inserted }] = listSuggestions(doc.doc);
      assert.deepEqual([deleted, inserted], ['visited … science', 'toured … history']);
      assert.equal(make().accept(1).accept(2).now(), TARAS);
      assert.equal(make().accept(1).reject(2).now(), ALEXS);
    });

    test("accepting Tara's settles Alex's too", () => {
      const doc = make().accept(2);
      assert.deepEqual([doc.now(), doc.pending()], [TARAS, 0]);
    });

    test("rejecting Tara's leaves Alex's", () => {
      const doc = make().reject(2);
      assert.deepEqual([doc.now(), doc.ifAccepted()], [ORIGINAL, ALEXS]);
    });

    test('accepting or rejecting everything', () => {
      for (const [accept, text] of [[true, TARAS], [false, ORIGINAL]]) {
        const doc = make();
        doc.settle(doc.versions.keys(), accept);
        assert.deepEqual([doc.now(), doc.pending()], [text, 0]);
      }
    });

    test("Tara's clean copy reads as she left it, and Alex's as he did", () => {
      const doc = make();
      assert.deepEqual([ALEX, TARA].map((author) => textOf(cleanCopy(doc.doc, author, doc.versions))), [ALEXS, TARAS]);
    });
  });
}

test('taking out a word someone added never leaves the sentence saying the opposite', () => {
  const make = () => review('I am going to go to school.').share(ALEX, ['am', 'am not']).share(TARA, [' not', ''], ['to school', 'home today']);
  assert.deepEqual(make().choices(), [['I am going to go to school.', 'I am not going to go to school.', 'I am going to go home today.']]);
  const doc = make().accept(1);
  assert.equal(doc.pending(), 1);
  assert.equal(doc.accept(2).now(), 'I am going to go home today.');
});

describe('what counts as the same sentence', () => {
  test('changes in different sentences stay separate', () => {
    const doc = review('One cat sat. Two dogs ran.').share(ALEX, ['cat', 'bird']).share(TARA, ['dogs', 'cows']);
    assert.deepEqual(doc.conflicts(), []);
    assert.deepEqual(doc.reject(1).ifAccepted(), 'One cat sat. Two cows ran.');
  });

  test("one person's changes, in several versions, are no conflict", () =>
    assert.deepEqual(review(ORIGINAL).share(ALEX, ['team', 'class']).share(ALEX, ['museum', 'zoo']).conflicts(), []));

  test('formatting alone is no conflict', () => {
    const doc = review(ORIGINAL).share(ALEX, ['team', 'class']).share(TARA, (tr) => tr.addMark(1, 4, schema.mark('bold')));
    assert.deepEqual(doc.conflicts(), []);
  });

  test('a new sentence, or paragraph, is one of its own', () => {
    const inline = review('One sat. Two ran.').share(ALEX, ['One sat.', 'One sat. Three hid.']).share(TARA, ['Two', 'Four']);
    assert.deepEqual(inline.conflicts(), []);
    const rewritten = review('One sat. Two ran.').share(ALEX, ['One sat.', 'A bird flew.']).share(TARA, ['Two', 'Four']);
    assert.deepEqual(rewritten.conflicts(), []);
    const block = review('One sat.')
      .share(ALEX, (tr) => tr.split(9).insertText('Three hid.', 11))
      .share(TARA, ['Three', 'Four'])
      .share(TARA, ['One', 'Two']);
    assert.deepEqual(block.choices(), [['', 'Three hid.', 'Four hid.']]);
    assert.equal(block.reject(1).ifAccepted(), 'Two sat.\nFour hid.');
    assert.equal(block.reject(3).now(), 'One sat.');
  });

  test('sentences someone joined or split are decided together', () => {
    const joined = review('One sat. Two ran.').share(ALEX, ['. Two', ' and two']).share(TARA, ['ran', 'hid']);
    assert.deepEqual(joined.choices(), [['One sat. Two ran.', 'One sat and two ran.', 'One sat and two hid.']]);
    const split = review('One sat and two ran.').share(ALEX, (tr) => tr.split(8)).share(TARA, ['ran', 'hid']);
    assert.deepEqual(split.choices(), [['One sat and two ran.', 'One sat\n and two ran.', 'One sat\n and two hid.']]);
  });

  test('suggestions that are not shared yet are left out', () => {
    const doc = museum();
    for (const id of doc.idsOf(2)) doc.versions.delete(id);
    assert.deepEqual(doc.conflicts(), []);
  });
});

test('three people: each can be picked, and rejecting the one in the middle keeps both others whole', () => {
  const make = () => museum().share(BOB, ['team', 'class'], ['old ', '']);
  const bobs = 'The class toured the history museum.';
  assert.deepEqual(make().choices(), [[ORIGINAL, ALEXS, TARAS, bobs]]);
  assert.deepEqual(make().reject(2).choices(), [[ORIGINAL, ALEXS, bobs]]);
  assert.deepEqual(make().accept(1).choices(), [[ALEXS, TARAS, bobs]]);
  assert.equal(make().accept(2).ifAccepted(), bobs);
  assert.equal(make().pick(2).now(), TARAS);
});

test('a sentence that changed since it was looked at is not picked', () => {
  const doc = museum();
  const [{ ids }] = doc.conflicts();
  doc.share(BOB, ['team', 'class']);
  assert.equal(pickSentence(new Transform(doc.doc), doc.versions, ids, 1), null);
  assert.equal(pickSentence(new Transform(doc.doc), doc.versions, doc.conflicts()[0].ids, 9), null);
});

test('random edits and decisions never leave a sentence nobody wrote', () => {
  let seed = 1;
  const random = (size) => Math.floor(((seed = (seed * 48271) % 2147483647) / 2147483647) * size);
  let shared = 0;
  for (let round = 0; round < 1500; round++) {
    const doc = review('aa bb cc dd ee. ff gg hh ii jj.', 'kk ll mm nn oo.');
    const written = [doc.now()];
    const changedBy = [new Set(), new Set(), new Set()];
    let word = 0;
    for (const [author, most] of [[ALEX, 1], [TARA, 3], [BOB, 3]]) {
      for (let i = 0; i < most; i++) {
        // Any word still showing, wherever it came from.
        const words = [];
        doc.doc.descendants((node, pos) => {
          if (!node.isText || node.marks.some((mark) => mark.type.name === 'deletion')) return;
          for (const match of node.text.matchAll(/[a-z]+\d*/g)) words.push({ from: pos + match.index, to: pos + match.index + match[0].length });
        });
        if (!words.length) break;
        const { from, to } = words[random(words.length)];
        const before = textOf(suggestedCopy(doc.doc)).split(/(?<=\.)\s/);
        const kind = random(3);
        // One version per edit, or the word counter could repeat.
        doc.share(author, (tr) => (kind ? tr.insertText(kind === 1 ? `w${word++}` : `w${word++} w${word++} `, from, kind === 1 ? to : from) : tr.delete(from, to)));
        const after = textOf(suggestedCopy(doc.doc));
        after.split(/(?<=\.)\s/).forEach((sentence, index) => sentence !== before[index] && changedBy[index].add(author));
        if (i === most - 1) written.push(after);
      }
    }
    const isShared = changedBy.map((authors) => authors.size > 1);
    shared += isShared.filter(Boolean).length;
    // What each person left behind, sentence by sentence.
    const allowed = written.map((text) => text.split(/(?<=\.)\s/));
    for (let guard = 0; doc.pending(); guard++) {
      assert.ok(guard < 50);
      const conflicts = doc.conflicts();
      if (conflicts.length && !random(3)) {
        const index = random(conflicts.length);
        doc.pick([0, ...conflicts[index].choices.map(({ version }) => version)][random(conflicts[index].choices.length + 1)], index);
      } else {
        // Everything one person has pending, as the version buttons do.
        const ids = listSuggestions(doc.doc).map(({ id }) => id);
        const author = ids[random(ids.length)].split('-')[0];
        doc.settle(ids.filter((id) => id.startsWith(`${author}-`)), Boolean(random(2)));
      }
    }
    textOf(doc.doc).split(/(?<=\.)\s/).forEach((sentence, index) => {
      if (isShared[index]) assert.ok(allowed.some((sentences) => sentences[index] === sentence), `round ${round}: "${sentence}" is none of ${JSON.stringify(allowed.map((sentences) => sentences[index]))}`);
    });
  }
  assert.ok(shared > 1000);
});
