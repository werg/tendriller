// `tendril page follow` and `tendril page merge` over real page logs: a copy follows its parent with
// the authors' signed commands and merges back, each page deciding by its own rules
// (session/log-forks.mjs `forks.familyFacts` / `forks.importFamily`).
import { carrying } from '../../../scripts/test/helpers/present.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LogApplicationSession, LogService, MemoryBytesStore, createLog, createLogIdentity, familyRootOf, notaryPolicy } from '@chronolog/peer-session/log-service';
import { forkExtensions } from '@tendriller/core/log-forks';
import { followWorkspacePage, mergeWorkspacePages } from '../lib/page-forks.mjs';
import { parseArgs } from '../lib/args.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';

const BOARD = `export default {
  reduce(state, tx) { return { ok: true, state: [...(Array.isArray(state) ? state : []), String(tx.payload.text)] }; },
  query(state) { return Array.isArray(state) ? state : []; },
};`;
const DOMAINS = [{ domain: 'app', privacy: { content: /** @type {const} */ ('public') }, isDefaultDomain: true, topics: ['board'] }];

async function page(host, owner, origin) {
  // Following carries the final history (`familyFacts`): the host anchors these logs, as a page's host
  // does, with windows short enough for a test (a log naming no finality takes Chronolog's ten minutes)
  const finality = notaryPolicy(host.identity.publicKeyHex, { slackMs: 3_000, intervalMs: 20 });
  const genesis = await createLog(host, { creator: owner, domains: DOMAINS, finality, ...(origin ? { origin } : {}) });
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0, writeTarget: 'family' });
  await app.sync();
  const module = `cas:sha256-${await app.cas.put(new TextEncoder().encode(BOARD), [], 'public')}`;
  assert.equal((await app.session.bindTopic({ domain: 'app', topic: 'board', module, initialState: [] })).ok, true);
  await app.sync();
  return app;
}

/** A workspace of two pages whose participants are these sessions (as `tendril agent run` serves them). */
/** @typedef {import('../lib/page-forks.mjs').Attach} Attach */

/** @returns {import('../lib/workspace.mjs').Workspace & { attach: Attach }} a partial fake: pages and their private files */
function workspace(apps, privateFiles) {
  /** @type {Attach} */
  const attach = fake(async (slug, _options = undefined) => {
    const extensions = forkExtensions(apps[slug]);
    return { session: { extensions: { call: (method, args) => extensions.methods[method](...args) } }, async detach() {} };
  });
  return fake({
    attach,
    page: async slug => { if (!apps[slug]) throw Object.assign(Error('unknown'), { code: 'page_unknown' }); return { slug, id: slug }; },
    pageContext: async slug => ({
      readPrivate: async name => privateFiles.get(`${slug}/${name}`) ?? null,
      savePrivate: async (name, value) => { privateFiles.set(`${slug}/${name}`, structuredClone(value)); },
    }),
  });
}

test('page follow and page merge carry signed commands between a copy and its parent', { timeout: 120_000 }, async () => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  // The agent's one signing key writes on both pages, so its commands pass on either
  const agent = createLogIdentity();
  const notes = await page(host, agent);
  await (await notes.write('board', 'post', { text: 'before' })).finalized();
  const copy = await page(host, agent, { parentLogId: notes.logId, parentHeight: 0, bootstrapDerivationHash: '00'.repeat(32), forkMode: 'clean-fork' });
  assert.equal(familyRootOf(copy.genesis), notes.logId);
  const files = new Map();
  const ws = workspace({ notes, copy }, files);
  const attach = (slug, options) => ws.attach(slug, options);

  await assert.rejects(followWorkspacePage(ws, 'copy', { attach }), { code: 'fork_not_following' });
  // As `page fork --follow-parent` leaves it: follow from where the parent stood
  files.set('copy/fork-follow.json', { parent: 'notes', after: notes.familyFacts().next, admitAuthors: false });
  await (await notes.write('board', 'post', { text: 'later' })).finalized();
  assert.deepEqual(await followWorkspacePage(ws, 'copy', { attach, dryRun: true }), { slug: 'copy', parent: 'notes', imported: 0, known: 0, refused: 0, codes: {}, pending: 1 });
  const followed = await followWorkspacePage(ws, 'copy', { attach });
  assert.equal(followed.imported, 1);
  // The copy's log took the commands; the copy's device folds them on its next sync (a running
  // page's device hears the host's notice; these sessions have no socket and no sync timer)
  await copy.sync();
  assert.deepEqual(copy.topic('board'), ['later']);
  // The place moved on: nothing again
  assert.equal((await followWorkspacePage(ws, 'copy', { attach })).imported, 0);

  // A stranger's post on the parent is refused by the copy's rules (no writer there)
  const stranger = createLogIdentity();
  await notes.admitMember({ principalHex: stranger.publicKeyHex, role: 'writer' });
  const strangerApp = await LogApplicationSession.open({ genesis: notes.genesis, identity: stranger, host, store: new MemoryBytesStore(), syncIntervalMs: 0, writeTarget: 'family' });
  await strangerApp.sync();
  await (await strangerApp.write('board', 'post', { text: 'stranger' })).finalized();
  await notes.sync();
  const refused = await followWorkspacePage(ws, 'copy', { attach });
  assert.deepEqual([refused.imported, refused.refused, refused.codes], [0, 1, { UNAUTHORIZED: 1 }]);

  // Merging the copy's work back, one chosen command, then everything new
  await (await copy.write('board', 'post', { text: 'copy A' })).finalized();
  await (await copy.write('board', 'post', { text: 'copy B' })).finalized();
  const offered = await mergeWorkspacePages(ws, 'copy', 'notes', { attach, dryRun: true });
  assert.equal(offered.operations.length, 3, 'the followed post and both of the copy\'s');
  const chosen = copy.familyFacts().facts.find(f => /** @type {{ text: string }} */ (carrying(f.fact.parts[0], 'input').input).text === 'copy B').factId;
  const one = await mergeWorkspacePages(ws, 'copy', 'notes', { attach, operations: chosen });
  assert.deepEqual([one.imported, one.operations], [1, [chosen]]);
  await notes.sync();
  assert.deepEqual(/** @type {string[]} */ (notes.topic('board')).filter(t => t.startsWith('copy')), ['copy B']);
  const all = await mergeWorkspacePages(ws, 'copy', 'notes', { attach });
  assert.deepEqual([all.imported, all.known, all.refused], [1, 2, 0]);
  await notes.sync();
  assert.deepEqual(/** @type {string[]} */ (notes.topic('board')).filter(t => t.startsWith('copy')).sort(), ['copy A', 'copy B']);
  await assert.rejects(mergeWorkspacePages(ws, 'copy', 'notes', { attach, operations: 'nope' }), { code: 'invalid_merge' });
  for (const app of [strangerApp, copy, notes]) await app.close();
});

test('fork flags parse booleans and --description; merging needs the page participants', async () => {
  const parsed = parseArgs(['page', 'fork', 'notes', 'experiment', '--follow-parent', '--keep-parent-writers', '--announce', '--description', 'Live fractal sandbox']);
  assert.deepEqual(parsed.flags, { 'follow-parent': true, 'keep-parent-writers': true, announce: true, description: 'Live fractal sandbox' });
  await assert.rejects(mergeWorkspacePages(fake({}), 'a', 'b'), { code: 'fork_participant_required' });
  await assert.rejects(followWorkspacePage(fake({}), 'a'), { code: 'fork_participant_required' });
});
