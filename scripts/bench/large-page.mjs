#!/usr/bin/env node
// Large-page fixture: seeds one notes page so it looks like a long-lived real page, for the
// benchmark's `large` scenario (run.mjs) and later work on Chronolog paging and checkpoints.
//
// The page gets, interleaved over its history the way a real page accumulates them:
//  - application operations: notes created (`putNote`), many edited again (`putNote` on an
//    existing note), a few deleted (`deleteNote`), and a few large inline records (one note of
//    50-200 KB each), all through `window.tendril.application.backend.submit` in the owner tab;
//  - members: synthetic devices of the owner account, each with its own Ed25519 key, X25519
//    wrap key and X-Wing (post-quantum) wrap key, enroll through the real host path (a fresh
//    signed enrollment proof POSTed to `_tendril/peers/enrollment` from the owner's page
//    origin, so the host attests them exactly as it attests a browser), and the online owner
//    admits them automatically (`session.admitMember`, attested owner-account auto-admission);
//  - key rotations: a few members are removed through the page's Devices panel ("Remove device"),
//    i.e. `session.removeMember(..., { rotateEpoch })`, which rotates the key groups, so later
//    operations are sealed under new epochs.
// The synthetic members never come online (stale devices that keep their lockboxes).
//
// Plan parameters (`planLargePage`, all optional; defaults give the full-size page):
//   ops            application operations in total (default 5000)
//   notes          distinct notes created (default 60% of ops)
//   deletes        notes deleted again (default 1% of ops)
//   largeRecords   inline records of largeRecordBytes (default 4)
//   largeRecordBytes [min, max] bytes of those records, spread evenly (default [51200, 204800])
//   stateBytes     target bytes of note text alive at the end, large records included
//                  (default 5 MiB; small notes are log-uniform 120 B-6 KB scaled to it)
//   members        synthetic member devices admitted (default 100)
//   removals       members removed again, one key rotation each (default 4)
//   waves          admission waves spread over the history (default min(10, members); <= 32 per wave)
//   memberRole     grant of the owner's new devices: 'writer' (default; set once through the
//                  Devices panel before the first wave) or 'admin' (the page default)
//   seed           PRNG seed: note ids, sizes, text and order are deterministic (default 1)
// The rest of the ops are edits. `ops` must cover notes + deletes + largeRecords.
//
// Standalone (an isolated world of its own, like run.mjs; one page `bulk`):
//   node scripts/bench/large-page.mjs [--root DIR] [--port N] [--keep] [--dry-run] [--json FILE]
//     [--ops N] [--notes N] [--deletes N] [--large-records N] [--state-bytes N] [--members N]
//     [--removals N] [--waves N] [--member-role writer|admin] [--seed N]
// `--dry-run` prints the plan only. `--keep` keeps the world directory (host state included).
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const LARGE_PAGE_DEFAULTS = Object.freeze({
  ops: 5000, notes: null, deletes: null, largeRecords: 4, largeRecordBytes: Object.freeze([50 * 1024, 200 * 1024]),
  stateBytes: 5 * 1024 * 1024, members: 100, removals: 4, waves: null, memberRole: 'writer', seed: 1,
});
const SMALL_MIN = 120, SMALL_MAX = 6_000, MAX_WAVE = 32;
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
  value.waves ??= Math.min(10, value.members);
  value.largeRecordBytes = [...value.largeRecordBytes];
  for (const key of ['ops', 'notes', 'deletes', 'largeRecords', 'stateBytes', 'members', 'removals', 'waves', 'seed'])
    if (!Number.isSafeInteger(value[key]) || value[key] < 0) throw Error(`large page: ${key} must be a non-negative integer`);
  if (value.ops < value.notes + value.deletes + value.largeRecords) throw Error('large page: ops must cover notes + deletes + largeRecords');
  if (value.deletes > value.notes) throw Error('large page: deletes must not exceed notes');
  if (value.removals > value.members) throw Error('large page: removals must not exceed members');
  if (value.members > 0 && value.waves < 1) throw Error('large page: members need at least one wave');
  if (value.members > 0 && Math.ceil(value.members / value.waves) > MAX_WAVE) throw Error(`large page: at most ${MAX_WAVE} members per wave (the host keeps 64 pending sign-ins)`);
  if (!['writer', 'admin'].includes(value.memberRole)) throw Error('large page: memberRole is writer or admin');
  const [min, max] = value.largeRecordBytes;
  if (!(Number.isSafeInteger(min) && Number.isSafeInteger(max) && min > 0 && max >= min)) throw Error('large page: largeRecordBytes is [min, max]');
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
 * The page's history as steps: `{ kind: 'ops', ops: [{ action, note, revision?, bytes? }] }`,
 * `{ kind: 'admit', count }` and `{ kind: 'remove', count }`, plus what the page holds at the end.
 * Each note has one final size; every revision of it has that size, so the alive text total
 * does not depend on which revision lands last.
 */
export function planLargePage(input = {}) {
  const options = largePageOptions(input);
  const next = prng(options.seed);
  const { ops, notes, deletes, largeRecords, members, removals, waves } = options;
  const [minLarge, maxLarge] = options.largeRecordBytes;
  const largeSizes = Array.from({ length: largeRecords }, (_, i) => Math.round(largeRecords === 1 ? maxLarge : minLarge + (maxLarge - minLarge) * i / (largeRecords - 1)));
  const largeBytes = largeSizes.reduce((sum, size) => sum + size, 0);
  // Small notes: log-uniform sizes, scaled so the notes expected to survive fill the rest of stateBytes.
  const raw = Array.from({ length: notes }, () => SMALL_MIN * (SMALL_MAX / SMALL_MIN) ** next());
  const survivors = Math.max(1, notes - deletes);
  const scale = Math.max(0, options.stateBytes - largeBytes) / (raw.reduce((sum, size) => sum + size, 0) * survivors / Math.max(1, notes));
  const sizes = raw.map(size => Math.max(16, Math.round(size * scale)));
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

  // Membership changes between op segments: ops 0, admit 0, [remove], ops 1, ..., admit w-1, [remove], ops w.
  const segments = members > 0 ? waves + 1 : 1;
  const removalsAfter = new Array(segments).fill(0);
  for (let r = 0; r < removals; r++) removalsAfter[Math.min(waves - 1, Math.floor((r + 1) * waves / (removals + 1)))]++;
  const steps = [];
  let admitted = 0, removed = 0;
  for (let segment = 0; segment < segments; segment++) {
    const from = Math.floor(ops * segment / segments), to = Math.floor(ops * (segment + 1) / segments);
    if (to > from) steps.push({ kind: 'ops', ops: sequence.slice(from, to) });
    if (segment < segments - 1) {
      const count = Math.floor(members * (segment + 1) / waves) - admitted;
      if (count > 0) { steps.push({ kind: 'admit', count }); admitted += count; }
      const removing = Math.min(removalsAfter[segment], admitted - removed);
      if (removing > 0) { steps.push({ kind: 'remove', count: removing }); removed += removing; }
    }
  }
  const finalNotes = [...revisions.keys()].filter(note => !deleted.has(note));
  return {
    options, steps,
    expectedNotes: finalNotes.length,
    totals: {
      ops, puts: sequence.filter(op => op.action === 'putNote').length, edits: ops - notes - deletes - largeRecords, deletes, largeRecords,
      largeRecordSizes: largeSizes, members: admitted, removals: removed, rotations: removed,
      finalTextBytes: finalNotes.reduce((sum, note) => sum + sizes[note], 0),
      authoredTextBytes: sequence.reduce((sum, op) => sum + (op.bytes ?? 0), 0),
    },
  };
}

/** The `putNote`/`deleteNote` inputs of one op step. */
export function opInputs(plan, ops) {
  const seed = plan.options.seed;
  return ops.map(op => op.action === 'deleteNote' ? { action: 'deleteNote', noteId: noteIdOf(seed, op.note) }
    : { action: 'putNote', noteId: noteIdOf(seed, op.note), text: noteText(seed, op.note, op.revision, op.bytes) });
}

const ENROLLMENT_REQUEST_DOMAIN = 'chronolog/enrollment-request/v2';
const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');

/**
 * Seed `plan` into the page open in `tab` (an owner device that is an administrator and online
 * for the whole seeding). `peerSession` is the `@chronolog/peer-session` module of the workspace
 * (`importPeerSession(world.app)`), used to make the synthetic members' keys and proofs.
 * Returns timings and the member keys.
 */
export async function seedLargePage({ tab, pageUrl, peerSession, plan, batch = 16, log = () => {}, timeoutMs = 180_000 }) {
  const started = Date.now();
  const applicationId = await tab.evaluate(() => window.tendril.application.backend.applicationId);
  const timing = { opsMs: 0, admitMs: 0, removeMs: 0, ownerGrantMs: 0 };
  const members = [], removed = [], rejections = [];
  let opsDone = 0;
  const memberSelector = key => `.admission-members li[data-key="${key}"]`;
  if (plan.options.members > 0 && plan.options.memberRole !== 'admin') {
    const begun = Date.now();
    const select = tab.locator('#devices-owner-grant');
    await select.waitFor({ state: 'attached', timeout: timeoutMs });
    await tab.waitForFunction(() => document.querySelector('#devices-owner-grant')?.disabled === false, null, { timeout: timeoutMs });
    await select.selectOption(plan.options.memberRole);
    // The Devices panel shows "Working…" until the signed policy change is applied.
    await tab.waitForFunction(role => document.querySelector('#devices-owner-grant')?.value === role && !/Working/.test(document.querySelector('#devices')?.textContent ?? ''),
      plan.options.memberRole, { timeout: timeoutMs, polling: 100 });
    timing.ownerGrantMs = Date.now() - begun;
  }
  for (const step of plan.steps) {
    const begun = Date.now();
    if (step.kind === 'ops') {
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
    } else if (step.kind === 'admit') {
      const wave = [];
      for (let index = 0; index < step.count; index++) {
        const identity = await peerSession.createSigningIdentity();
        const wrap = await peerSession.createWrapKeyPair();
        const pq = peerSession.createPqWrapKeyPair();
        const proof = await peerSession.signRecord(ENROLLMENT_REQUEST_DOMAIN, {
          applicationId, publicKey: identity.publicKey, wrapKey: wrap.publicKey, pqWrapKey: pq.publicKey,
          issuedAt: Date.now(), nonce: hex(crypto.getRandomValues(new Uint8Array(16))),
        }, identity);
        wave.push({ publicKey: identity.publicKey, record: hex(peerSession.encodeRecord(proof)) });
      }
      // Each proof is POSTed from the owner's page origin, as a browser of the owner account enrolls.
      const answers = await tab.evaluate(async ({ pageUrl, wave }) => Promise.all(wave.map(async ({ record }) => {
        const response = await fetch(new URL('_tendril/peers/enrollment', pageUrl), { method: 'POST', credentials: 'same-origin', cache: 'no-store',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'enroll', proof: { record } }) });
        return { status: response.status, body: response.ok ? null : (await response.text()).slice(0, 300) };
      })), { pageUrl, wave });
      const failed = answers.filter(answer => answer.status !== 200);
      if (failed.length) throw Error(`large page: ${failed.length} enrollments failed: ${JSON.stringify(failed[0])}`);
      // The online owner admits them (attested owner-account auto-admission); wait until its Devices list shows all.
      await tab.waitForFunction(keys => keys.every(key => document.querySelector(`.admission-members li[data-key="${key}"]`)),
        wave.map(item => item.publicKey), { timeout: timeoutMs, polling: 250 });
      members.push(...wave.map(item => item.publicKey));
      timing.admitMs += Date.now() - begun;
      log(`large page: ${members.length} members admitted (${Date.now() - begun} ms for ${step.count})`);
    } else if (step.kind === 'remove') {
      for (let index = 0; index < step.count; index++) {
        const key = members.find(member => !removed.includes(member));
        const remove = tab.locator(`${memberSelector(key)} button[data-action="remove"]`);
        await remove.waitFor({ state: 'attached', timeout: timeoutMs });
        tab.once('dialog', dialog => void dialog.accept());
        await remove.evaluate(button => button.click());
        // The member list drops the device once the removal (and its key rotation) is applied locally.
        await tab.locator(memberSelector(key)).waitFor({ state: 'detached', timeout: timeoutMs });
        removed.push(key);
      }
      timing.removeMs += Date.now() - begun;
      log(`large page: ${removed.length} members removed (key rotations)`);
    }
  }
  if (rejections.length) throw Error(`large page: ${rejections.length} operations rejected (${[...new Set(rejections)].join(', ')})`);
  await tab.waitForFunction(count => document.querySelectorAll('#notes li').length === count, Math.min(plan.expectedNotes, (await import('./browser.mjs')).NOTES_SHOWN), { timeout: timeoutMs });
  const seedMs = Date.now() - started;
  const per = (ms, count) => count ? Math.round(ms / count * 10) / 10 : null;
  return {
    applicationId, seedMs, ...timing, members, removed, expectedNotes: plan.expectedNotes, totals: plan.totals,
    msPerOp: per(timing.opsMs, plan.totals.ops), msPerMember: per(timing.admitMs, members.length), msPerRemoval: per(timing.removeMs, removed.length),
  };
}

/**
 * Init script (`context.addInitScript(watchHistory)`, after newProfile's instrument): records on
 * `window.__bench.marks` when the session status first reports `extensions.history === 'current'`
 * (`historyCurrent`, session/history.mjs); when the application state first rests on another
 * device's snapshot bundle awaiting its background verifying replay (Chronolog `status.snapshot`
 * `'provisional'`: `snapshotProvisional`) and when that replay verified it (the field leaves
 * `provisional`: `snapshotVerified`); and the same for the control state (`status.controlSnapshot`:
 * `controlSnapshotProvisional`, `controlSnapshotVerified`). Transitions go to `window.__benchHistory`.
 */
export function watchHistory() {
  const transitions = window.__benchHistory = [];
  const marks = () => window.__bench?.marks ?? {};
  const mark = name => { const value = window.__bench?.marks; if (value && !(name in value)) value[name] = performance.now(); };
  const seen = status => {
    const history = status?.extensions?.history ?? null, snapshot = status?.snapshot ?? null, control = status?.controlSnapshot ?? null, last = transitions.at(-1);
    if (!last || last.history !== history || last.snapshot !== snapshot || last.control !== control) transitions.push({ t: performance.now(), history, snapshot, control });
    if (history === 'current') mark('historyCurrent');
    if (snapshot === 'provisional') mark('snapshotProvisional');
    else if ('snapshotProvisional' in marks()) mark('snapshotVerified');
    if (control === 'provisional') mark('controlSnapshotProvisional');
    else if ('controlSnapshotProvisional' in marks()) mark('controlSnapshotVerified');
  };
  const timer = setInterval(() => {
    let backend = null; try { backend = window.tendril?.application?.backend ?? null; } catch {}
    if (!backend || typeof backend.onStatus !== 'function') return;
    clearInterval(timer);
    try { seen(backend.status); backend.onStatus(seen); } catch {}
  }, 10);
}

// Timeline spans that are history work (sync rounds, merges, snapshot replay), not boot.
const BACKGROUND_SPAN = /host-sync|mailbox|merge|snapshot-import|control-sync|history:/;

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
  const snapshot = entries.find(entry => entry.name === 'participation:snapshot-import');
  return {
    backgroundMs: Math.round((until - dataRendered) * 10) / 10,
    backgroundRequests: late.length,
    backgroundBytes: late.reduce((sum, request) => sum + (request.bytes || 0), 0),
    backgroundSpanMs: Math.round(spans.reduce((sum, entry) => sum + entry.ms, 0) * 10) / 10,
    backgroundSpans: byName,
    ...(Number.isFinite(snapshot?.detail?.bytes) ? { snapshotBytes: snapshot.detail.bytes } : {}),
  };
}

/** The workspace's own `@chronolog/peer-session` (the version the page runs). */
export function importPeerSession(app) {
  return import(pathToFileURL(join(app, 'node_modules/@chronolog/peer-session/index.mjs')).href);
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
    members: int('members'), removals: int('removals'), waves: int('waves'), memberRole: flag('member-role'), seed: int('seed'),
  };
}
export const LARGE_FLAG_NAMES = ['ops', 'notes', 'deletes', 'large-records', 'state-bytes', 'members', 'removals', 'waves', 'member-role', 'seed'];
/** The CLI flag of plan option flag `name` under `prefix` (`large-` + `large-records` stays `large-records`). */
export const largeFlagName = (name, prefix = '') => prefix && name.startsWith(prefix) ? name : prefix + name;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    ...Object.fromEntries(LARGE_FLAG_NAMES.map(name => [name, { type: 'string' }])),
    root: { type: 'string' }, port: { type: 'string', default: '8796' }, keep: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, json: { type: 'string' }, headed: { type: 'boolean' },
  } });
  const plan = planLargePage(largeOptionsFromFlags(values));
  const summary = { options: plan.options, totals: plan.totals, expectedNotes: plan.expectedNotes, steps: plan.steps.map(step => step.kind === 'ops' ? `ops ${step.ops.length}` : `${step.kind} ${step.count}`) };
  if (values['dry-run']) { console.log(JSON.stringify(summary, null, 2)); process.exit(0); }
  const { setGlobalDispatcher } = await import('undici');
  const { createLocalDispatcher, localCertificatePin } = await import('../first-app-fixture.mjs');
  const { prepareWorld } = await import('./workspace.mjs');
  const { launchBrowser, newProfile } = await import('./browser.mjs');
  const dispatcher = createLocalDispatcher(); setGlobalDispatcher(dispatcher);
  const port = Number(values.port);
  const log = message => console.log(`[${new Date().toISOString().slice(11, 23)}] ${message}`);
  const directory = await mkdtemp(join(tmpdir(), 'tbn-large-'));
  let world, browser;
  try {
    world = await prepareWorld({ root: resolve(values.root ?? join(import.meta.dirname, '../..')), directory, port, pages: ['bulk'], log });
    browser = await launchBrowser({ certificatePin: await localCertificatePin(port), port, headless: !values.headed });
    const owner = await newProfile(browser, { label: 'owner' });
    const tab = await owner.context.newPage();
    await openOwnerTab(tab, world.pages.bulk.page_url);
    const seeded = await seedLargePage({ tab, pageUrl: world.pages.bulk.page_url, peerSession: await importPeerSession(world.app), plan, log });
    const output = { ...summary, page: world.pages.bulk, seeded: { ...seeded, members: seeded.members.length, removed: seeded.removed.length }, directory: values.keep ? directory : null };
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
