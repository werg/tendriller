// Deterministic workload plan of the scale harness: a geometric ladder of rungs, each growing the
// page to a target size (ops, members, removals) before it is measured.
//
// Operations are notes (`putNote` create / edit, `deleteNote`) partitioned by author: author `a`
// owns the notes `noteId(seed, a, i)`, so authors never need each other's ops to author valid ones
// and the final note set is known in advance. Text sizes are log-uniform in [minText, maxText];
// `largeEvery` puts one inline record of `largeBytes` every that many ops (0: none).
import { prng } from '../large-page.mjs';

export const PLAN_DEFAULTS = Object.freeze({
  seed: 1, authors: 4, minText: 80, maxText: 1200, createShare: 0.55, deleteShare: 0.02, largeEvery: 0, largeBytes: 256 * 1024,
});
const WORDS = ('meeting notes follow up draft review budget quarterly invoice schedule travel itinerary recipe garden ' +
  'project milestone summary decision action owner deadline research reading list idea backlog fix release plan').split(' ');

/** `1k,10k,50k` style lists (k = 1000, m = 1000000). */
export function parseCounts(text) {
  return String(text).split(',').map(part => part.trim()).filter(Boolean).map(part => {
    const match = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(part);
    if (!match) throw Error(`not a count: ${part}`);
    return Math.round(Number(match[1]) * ({ '': 1, k: 1e3, m: 1e6 })[match[2].toLowerCase()]);
  });
}

export function noteId(seed, author, index) {
  const next = prng((seed * 2_654_435_761 + author * 7_919 + index * 40_503 + 11) >>> 0);
  let hex = '';
  while (hex.length < 24) hex += Math.floor(next() * 0x1_0000_0000).toString(16).padStart(8, '0');
  return `a${author}-${hex.slice(0, 24)}`;
}

export function text(seed, author, index, revision, bytes) {
  const next = prng((seed * 97 + author * 131 + index * 7_919 + revision * 104_729 + 1) >>> 0);
  const head = `a${author} n${index} r${revision}: `;
  const parts = [head]; let length = head.length, words = 0;
  while (length < bytes) { const word = WORDS[Math.floor(next() * WORDS.length)] + (++words % 11 ? ' ' : '.\n'); parts.push(word); length += word.length; }
  return parts.join('').slice(0, bytes);
}

/**
 * One author's op generator, resumable: `next(count)` yields the next `count` `notes` inputs and
 * keeps the author's alive notes, so a later rung continues the same history.
 */
export function authorStream(options, author) {
  const o = { ...PLAN_DEFAULTS, ...options };
  const random = prng((o.seed * 31 + author * 1_000_003) >>> 0);
  const alive = [], revisions = new Map();
  let created = 0, emitted = 0, deleted = 0, largeRecords = 0;
  const size = () => Math.round(o.minText * (o.maxText / o.minText) ** random());
  return {
    get state() { return { created, alive: alive.length, emitted, deleted, largeRecords }; },
    aliveIds: () => alive.map(item => item.id),
    next(count) {
      const out = [];
      for (let n = 0; n < count; n++) {
        emitted++;
        if (o.largeEvery > 0 && emitted % o.largeEvery === 0) {
          const index = created++, id = noteId(o.seed, author, index);
          alive.push({ id, index }); revisions.set(id, 0); largeRecords++;
          out.push({ command: 'putNote', arguments: { noteId: id, text: text(o.seed, author, index, 0, o.largeBytes)  } });
          continue;
        }
        const roll = random();
        if (alive.length < 2 || roll < o.createShare) {
          const index = created++, id = noteId(o.seed, author, index);
          alive.push({ id, index }); revisions.set(id, 0);
          out.push({ command: 'putNote', arguments: { noteId: id, text: text(o.seed, author, index, 0, size())  } });
        } else if (roll < o.createShare + o.deleteShare) {
          const [item] = alive.splice(Math.floor(random() * alive.length), 1);
          deleted++;
          out.push({ command: 'deleteNote', arguments: { noteId: item.id  } });
        } else {
          const item = alive[Math.floor(random() * alive.length)], revision = revisions.get(item.id) + 1;
          revisions.set(item.id, revision);
          out.push({ command: 'putNote', arguments: { noteId: item.id, text: text(o.seed, author, item.index, revision, size())  } });
        }
      }
      return out;
    },
  };
}
