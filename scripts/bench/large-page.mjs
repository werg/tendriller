#!/usr/bin/env node
// Large-page fixture: seeds one notes page so it looks like a long-lived real page, for the
// benchmark's `large` scenario (run.mjs) and later work on Chronolog paging and checkpoints.
//
// The page gets, interleaved over its history the way a real page accumulates them, notes
// created (`putNote`), many edited again (`putNote` on an existing note), a few deleted
// (`deleteNote`), and optionally large inline records, all through
// `window.tendril.application.backend.submit` in the owner tab. Every note's text fits the notes
// app's `putNote` limit (`maxNoteBytes`, 2,000 characters): the app refuses longer text.
//
// Plan parameters (`planLargePage`, all optional; defaults give the full-size page):
//   ops            application operations in total (default 5000)
//   notes          distinct notes created (default 60% of ops)
//   deletes        notes deleted again (default 1% of ops)
//   largeRecords   inline records of largeRecordBytes (default 0: the notes app holds no
//                  record above maxNoteBytes)
//   largeRecordBytes [min, max] bytes of those records, spread evenly (default [2000, 2000])
//   maxNoteBytes   the longest note text the app accepts (default 2000, `putNote`'s limit)
//   stateBytes     target bytes of note text alive at the end, large records included
//                  (default 5 MiB; small notes are log-uniform 120 B-6 KB scaled to it, then
//                  capped at maxNoteBytes, the scale chosen so the capped total still hits it)
//   seed           PRNG seed: note ids, sizes, text and order are deterministic (default 1)
// The rest of the ops are edits. `ops` must cover notes + deletes + largeRecords.
//
// Standalone (an isolated world of its own, like run.mjs; one page `bulk`):
//   node scripts/bench/large-page.mjs [--root DIR] [--port N] [--keep] [--dry-run] [--json FILE]
//     [--ops N] [--notes N] [--deletes N] [--large-records N] [--state-bytes N] [--seed N]
// `--dry-run` prints the plan only. `--keep` keeps the world directory (host state included).
import { rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ownedTempDir } from '../lib/owned-temp-dir.mjs';

export const LARGE_PAGE_DEFAULTS = Object.freeze({
  ops: 5000, notes: null, deletes: null, largeRecords: /** @type {number} */ (0), largeRecordBytes: Object.freeze([2000, 2000]),
  maxNoteBytes: 2000, stateBytes: 5 * 1024 * 1024, seed: 1,
});
const SMALL_MIN = 120, SMALL_MAX = 6_000;
const WORDS = ('meeting notes follow up draft review budget quarterly invoice schedule travel itinerary recipe garden ' +
  'project milestone summary decision action owner deadline research reading list idea backlog fix release plan ' +
  'customer feedback design sketch question answer reminder errand shopping workout journal weekend family').split(' ');

/** Deterministic 32-bit PRNG (mulberry32): `next()` in [0, 1). */
export function prng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Options with defaults filled in and validated. */
export function largePageOptions(input = {}) {
  const value = { ...LARGE_PAGE_DEFAULTS, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined && v !== null)) };
  value.notes ??= Math.round(value.ops * 0.6);
  value.deletes ??= Math.round(value.ops * 0.01);
  value.largeRecordBytes = [...value.largeRecordBytes];
  for (const key of ['ops', 'notes', 'deletes', 'largeRecords', 'maxNoteBytes', 'stateBytes', 'seed'])
    if (!Number.isSafeInteger(value[key]) || value[key] < 0) throw Error(`large page: ${key} must be a non-negative integer`);
  if (value.ops < value.notes + value.deletes + value.largeRecords) throw Error('large page: ops must cover notes + deletes + largeRecords');
  if (value.deletes > value.notes) throw Error('large page: deletes must not exceed notes');
  const [min, max] = value.largeRecordBytes;
  if (!(Number.isSafeInteger(min) && Number.isSafeInteger(max) && min > 0 && max >= min)) throw Error('large page: largeRecordBytes is [min, max]');
  if (value.largeRecords > 0 && max > value.maxNoteBytes) throw Error(`large page: largeRecordBytes above maxNoteBytes (${value.maxNoteBytes}) would be refused by the notes app`);
  return value;
}

/** A deterministic UUID-shaped note id. */
export function noteIdOf(seed, note) {
  const next = prng((seed * 2_654_435_761 + note * 40_503 + 7) >>> 0);
  let hex = '';
  while (hex.length < 32) hex += Math.floor(next() * 0x1_0000_0000).toString(16).padStart(8, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Note text of exactly `bytes` ASCII characters for revision `revision` of note `note`. */
export function noteText(seed, note, revision, bytes) {
  const next = prng((seed * 97 + note * 131 + revision * 7_919 + 1) >>> 0);
  const parts = [`note ${note} rev ${revision}: `];
  let length = parts[0].length, sentence = 0;
  while (length < bytes) {
    const word = WORDS[Math.floor(next() * WORDS.length)] + (++sentence % 11 ? ' ' : '.\n');
    parts.push(word); length += word.length;
  }
  return parts.join('').slice(0, bytes);
}

/**
 * The page's history as steps (`{ kind: 'ops', ops: [{ action, note, revision?, bytes? }] }`),
 * plus what the page holds at the end.
 * Each note has one final size; every revision of it has that size, so the alive text total
 * does not depend on which revision lands last.
 */
export function planLargePage(input = {}) {
  const options = largePageOptions(input);
  const next = prng(options.seed);
  const { ops, notes, deletes, largeRecords } = options;
  const [minLarge, maxLarge] = options.largeRecordBytes;
  const largeSizes = Array.from({ length: largeRecords }, (_, i) => Math.round(largeRecords === 1 ? maxLarge : minLarge + (maxLarge - minLarge) * i / (largeRecords - 1)));
  const largeBytes = largeSizes.reduce((sum, size) => sum + size, 0);
  // Small notes: log-uniform sizes, scaled so the notes expected to survive fill the rest of stateBytes.
  const raw = Array.from({ length: notes }, () => SMALL_MIN * (SMALL_MAX / SMALL_MIN) ** next());
  const survivors = Math.max(1, notes - deletes);
  // Capped at maxNoteBytes: bisect the scale so the capped sizes still fill the target.
  const cap = options.maxNoteBytes, target = Math.max(0, options.stateBytes - largeBytes) / (survivors / Math.max(1, notes));
  const capped = scale => raw.reduce((sum, size) => sum + Math.min(cap, Math.max(16, Math.round(size * scale))), 0);
  if (notes > 0 && cap * notes < target) throw Error(`large page: ${notes} notes of at most ${cap} bytes cannot hold stateBytes ${options.stateBytes}; add notes or lower stateBytes`);
  let low = 0, high = 1;
  while (notes > 0 && capped(high) < target) high *= 2;
  for (let step = 0; step < 60 && notes > 0; step++) { const middle = (low + high) / 2; if (capped(middle) < target) low = middle; else high = middle; }
  const sizes = raw.map(size => Math.min(cap, Math.max(16, Math.round(size * high))));
  // Large records are note ids after the small ones.
  for (const size of largeSizes) sizes.push(size);

  // Operation order: proportional random choice among what remains; edits and deletes pick alive notes.
  const remaining = { create: notes, large: largeRecords, delete: deletes, edit: ops - notes - deletes - largeRecords };
  const alive = [], revisions = new Map(), deleted = new Set(), sequence = [];
  let created = 0, larges = 0;
  for (let index = 0; index < ops; index++) {
    const choices = Object.entries(remaining).filter(([kind, count]) => count > 0 && (kind === 'create' || kind === 'large' || alive.length > 0)
      // Deletes and edits need a small note that is alive; keep at least one so later edits always have a target.
      && (kind !== 'delete' || alive.length > 1));
    const total = choices.reduce((sum, [, count]) => sum + count, 0);
    let pick = next() * total, kind = choices.at(-1)[0];
    for (const [name, count] of choices) { if (pick < count) { kind = name; break; } pick -= count; }
    remaining[kind]--;
    if (kind === 'create' || kind === 'large') {
      const note = kind === 'create' ? created++ : notes + larges++;
      if (kind === 'create') alive.push(note);
      revisions.set(note, 0);
      sequence.push({ action: 'putNote', note, revision: 0, bytes: sizes[note] });
    } else if (kind === 'edit') {
      const note = alive[Math.floor(next() * alive.length)], revision = revisions.get(note) + 1;
      revisions.set(note, revision);
      sequence.push({ action: 'putNote', note, revision, bytes: sizes[note] });
    } else {
      const note = alive.splice(Math.floor(next() * alive.length), 1)[0];
      deleted.add(note);
      sequence.push({ action: 'deleteNote', note });
    }
  }

  // Op steps of at most 500 operations, so seeding logs its progress.
  const steps = [];
  for (let from = 0; from < ops; from += 500) steps.push({ kind: 'ops', ops: sequence.slice(from, from + 500) });
  const finalNotes = [...revisions.keys()].filter(note => !deleted.has(note));
  return {
    options, steps,
    expectedNotes: finalNotes.length,
    totals: {
      ops, puts: sequence.filter(op => op.action === 'putNote').length, edits: ops - notes - deletes - largeRecords, deletes, largeRecords,
      largeRecordSizes: largeSizes,
      finalTextBytes: finalNotes.reduce((sum, note) => sum + sizes[note], 0),
      authoredTextBytes: sequence.reduce((sum, op) => sum + (op.bytes ?? 0), 0),
    },
  };
}

/** The `putNote`/`deleteNote` inputs of one op step. */
export function opInputs(plan, ops) {
  const seed = plan.options.seed;
  return ops.map(op => op.action === 'deleteNote' ? { command: 'deleteNote', arguments: { noteId: noteIdOf(seed, op.note)  } }
    : { command: 'putNote', arguments: { noteId: noteIdOf(seed, op.note), text: noteText(seed, op.note, op.revision, op.bytes)  } });
}

/**
 * Seed `plan` into the page open in `tab` (an owner device that can author and stays online for
 * the whole seeding). Returns timings.
 */
export async function seedLargePage({ tab, plan, batch = 16, log = /** @type {(message: string) => void} */ (() => {}), timeoutMs = 180_000 }) {
  const started = Date.now();
  const applicationId = await tab.evaluate(() => window.tendril.application.backend.applicationId);
  const timing = { opsMs: 0 };
  const rejections = [];
  let opsDone = 0;
  for (const step of plan.steps) {
    const begun = Date.now();
    for (let index = 0; index < step.ops.length; index += batch) {
      const inputs = opInputs(plan, step.ops.slice(index, index + batch));
      const outcome = await tab.evaluate(async inputs => {
        // Bounded batches: the session worker limits concurrent pending requests.
        const backend = window.tendril.application.backend;
        const pending = [];
        for (const input of inputs) pending.push(await backend.submit({ operationId: crypto.randomUUID(), updates: [{ topic: 'notes', input }] }));
        const done = await Promise.all(pending.map(operation => operation.materialized()));
        return done.filter(item => item.outcome !== 'accepted').map(item => item.rejectionCode ?? 'rejected');
      }, inputs);
      rejections.push(...outcome);
      opsDone += inputs.length;
    }
    timing.opsMs += Date.now() - begun;
    log(`large page: ${opsDone}/${plan.totals.ops} ops`);
  }
  if (rejections.length) throw Error(`large page: ${rejections.length} operations rejected (${[...new Set(rejections)].join(', ')})`);
  await tab.waitForFunction(count => document.querySelectorAll('#notes li').length === count, Math.min(plan.expectedNotes, (await import('./browser.mjs')).NOTES_SHOWN), { timeout: timeoutMs });
  const seedMs = Date.now() - started;
  const per = (ms, count) => count ? Math.round(ms / count * 10) / 10 : null;
  return {
    applicationId, seedMs, ...timing, expectedNotes: plan.expectedNotes, totals: plan.totals, msPerOp: per(timing.opsMs, plan.totals.ops),
  };
}

/**
 * Init script (`context.addInitScript(watchHistory)`, after newProfile's instrument): records on
 * `window.__bench.marks` when the page log session first finished a sync with its service and
 * holds no unsettled writes (`historyCurrent`: `status.lastSyncAtMs` set, `pendingOperations` 0).
 * Status transitions go to `window.__benchHistory`.
 */
export function watchHistory() {
  const transitions = window.__benchHistory = [];
  const mark = name => { const value = window.__bench?.marks; if (value && !(name in value)) value[name] = performance.now(); };
  const seen = status => {
    const synced = status?.lastSyncAtMs ?? null, pending = status?.pendingOperations ?? null, last = transitions.at(-1);
    if (!last || last.synced !== synced || last.pending !== pending) transitions.push({ t: performance.now(), synced, pending });
    if (synced !== null && pending === 0) mark('historyCurrent');
  };
  const timer = setInterval(() => {
    let backend = null; try { backend = window.tendril?.application?.backend ?? null; } catch {}
    if (!backend || typeof backend.onStatus !== 'function') return;
    clearInterval(timer);
    try { seen(backend.status); backend.onStatus(seen); } catch {}
  }, 10);
}

// Timeline spans that are history work (sync rounds, replay), not boot.
const BACKGROUND_SPAN = /sync|merge|replay|history:/;

/**
 * What a cold visit still did after its first data: requests (page and workers, Playwright's
 * `profile.requests`) started after `dataRendered` up to `until` (ms since navigation), their
 * bytes, and the history spans (`tendril.perf()` entries with a duration) that started in that
 * window, summed and per name. `requests[].startWall` is wall-clock ms, `entries[].t` ms since
 * navigation start.
 */
export function backgroundAfterFirstData({ requests = [], entries = [], timeOrigin, dataRendered, until }) {
  if (!Number.isFinite(dataRendered) || !Number.isFinite(until)) return null;
  // History may already be current when the last note renders: then nothing ran in the background.
  until = Math.max(until, dataRendered);
  const from = timeOrigin + dataRendered, to = timeOrigin + until;
  const late = requests.filter(request => request.startWall > from && request.startWall <= to);
  const spans = entries.filter(entry => Number.isFinite(entry.ms) && entry.t >= dataRendered && entry.t <= until && BACKGROUND_SPAN.test(entry.name));
  const byName = {};
  for (const entry of spans) byName[entry.name] = Math.round(((byName[entry.name] ?? 0) + entry.ms) * 10) / 10;
  return {
    backgroundMs: Math.round((until - dataRendered) * 10) / 10,
    backgroundRequests: late.length,
    backgroundBytes: late.reduce((sum, request) => sum + (request.bytes || 0), 0),
    backgroundSpanMs: Math.round(spans.reduce((sum, entry) => sum + entry.ms, 0) * 10) / 10,
    backgroundSpans: byName,
  };
}

/** Open `tab` on the page as its creating owner browser and wait until it can author. */
export async function openOwnerTab(tab, pageUrl, timeout = 120_000) {
  await tab.goto(pageUrl);
  await tab.waitForFunction(() => window.__bench?.marks.canAuthor !== undefined, null, { timeout });
}

/** CLI flags shared by run.mjs (`--large-*`) and the standalone runner, as plan options. */
export function largeOptionsFromFlags(values, prefix = '') {
  const flag = name => values[largeFlagName(name, prefix)];
  const int = name => flag(name) === undefined ? undefined : Number(flag(name));
  return {
    ops: int('ops'), notes: int('notes'), deletes: int('deletes'), largeRecords: int('large-records'), stateBytes: int('state-bytes'),
    seed: int('seed'),
  };
}
export const LARGE_FLAG_NAMES = ['ops', 'notes', 'deletes', 'large-records', 'state-bytes', 'seed'];
/** The CLI flag of plan option flag `name` under `prefix` (`large-` + `large-records` stays `large-records`). */
export const largeFlagName = (name, prefix = '') => prefix && name.startsWith(prefix) ? name : prefix + name;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    ...Object.fromEntries(LARGE_FLAG_NAMES.map(name => [name, { type: 'string' }])),
    root: { type: 'string' }, port: { type: 'string', default: '8796' }, keep: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, json: { type: 'string' }, headed: { type: 'boolean' },
  } });
  const plan = planLargePage(largeOptionsFromFlags(values));
  const summary = { options: plan.options, totals: plan.totals, expectedNotes: plan.expectedNotes, steps: plan.steps.map(step => `ops ${step.ops.length}`) };
  if (values['dry-run']) { console.log(JSON.stringify(summary, null, 2)); process.exit(0); }
  const { setGlobalDispatcher } = await import('undici');
  const { createLocalDispatcher, localCertificatePin } = await import('../first-app-fixture.mjs');
  const { prepareWorld } = await import('./workspace.mjs');
  const { launchBrowser, newProfile } = await import('./browser.mjs');
  const dispatcher = createLocalDispatcher(); setGlobalDispatcher(dispatcher);
  const port = Number(values.port);
  const log = message => console.log(`[${new Date().toISOString().slice(11, 23)}] ${message}`);
  const directory = ownedTempDir('tbn-large-', { keep: values.keep });
  let world, browser;
  try {
    world = await prepareWorld({ root: resolve(values.root ?? join(import.meta.dirname, '../..')), directory, port, pages: ['bulk'], log });
    browser = await launchBrowser({ certificatePin: await localCertificatePin(port), port, headless: !values.headed });
    const owner = await newProfile(browser, { label: 'owner' });
    const tab = await owner.context.newPage();
    await openOwnerTab(tab, world.pages.bulk.page_url);
    const seeded = await seedLargePage({ tab, plan, log });
    const output = { ...summary, page: world.pages.bulk, seeded, directory: values.keep ? directory : null };
    console.log(JSON.stringify(output, null, 2));
    if (values.json) await writeFile(values.json, JSON.stringify(output, null, 2) + '\n');
  } finally {
    await browser?.close().catch(() => {});
    await world?.host.dispose().catch(() => {});
    if (!values.keep) await rm(directory, { recursive: true, force: true }).catch(() => {});
    else console.log(`large page: kept ${directory}`);
    await dispatcher.close().catch(() => {});
  }
}
