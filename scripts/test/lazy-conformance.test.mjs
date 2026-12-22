// Lazy conformance, in Node: for each `unit` row of the budget table, Ada works on the page while
// Bob has it open. Bob folds her session within the background budget and reaches the same state;
// showing the view and acting on it stay within their own budgets. See lazy-budgets.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync } from 'node:fs';
import { countingFetch, lazyCounters } from '../../docs/tutorial/shared/helpers/lazy-counters.mjs';
import { LAZY_BUDGETS, overBudget, spent } from './lazy-budgets.mjs';
import { pageClient, pageLogHost } from './page-log-fixture.mjs';
import { deriveSessionView } from '../../docs/tutorial/shared/helpers/session-companion.mjs';
import { deriveHubView } from '../../docs/tutorial/shared/helpers/project-hub.mjs';

const accepted = async op => assert.equal((await op.materialized({ signal: AbortSignal.timeout(60_000) })).outcome, 'accepted');

/**
 * Each template's scripted session: what the actor does, then `state` (compared between the two
 * devices), `folded` (what the visitor's state must show), `open` (what showing the view reads) and `interact` (the visitor's action).
 */
const SCRIPTS = {
  async notes({ actor, actorPage }) {
    const photo = new Uint8Array(200 * 1024).map((_, i) => (i * 31 + 7) & 0xff);
    const ref = await actorPage.app.content.put(photo, { visibility: 'private', mediaType: 'image/png' });
    const sha256 = Buffer.from(await crypto.subtle.digest('SHA-256', photo)).toString('hex');
    await accepted(await actor.command('putNote', { noteId: 'n1', text: 'first' }));
    // The photo as the page attaches it: a reviewed evidence note naming the encrypted content
    await accepted(await actor.command('addEvidence', { noteId: 'n2', text: 'the whiteboard', capturedRevision: 'r1',
      source: { candidateId: 'c1', sha256, reference: { profile: ref.profile, applicationId: ref.applicationId, id: ref.id, epoch: ref.epoch, bytes: ref.bytes, mediaType: 'image/png' } } }));
    await accepted(await actor.command('putNote', { noteId: 'n3', text: 'third' }));
    await actorPage.app.sync();
    return {
      state: async client => (await client.query('notes', null)).value.map(note => [note.id, note.text, note.source?.reference?.id ?? null]),
      folded: state => state.some(([id, , refId]) => id === 'n2' && refId === ref.id),
      open: async client => (await client.query('notes', null)).value.length,
      interact: async (_client, page) => (await page.app.content.get(ref)).byteLength,
    };
  },
  async session({ actor }) {
    await accepted(await actor.command('setStatus', { text: 'Porting the parser', phase: 'working', progress: 0.4 }));
    await accepted(await actor.command('upsertTodo', { id: 't1', title: 'Write the lexer', state: 'done' }));
    await accepted(await actor.command('addPoint', { id: 'p1', text: 'The grammar is LL(1)' }));
    const view = async client => { const v = await client.readView(); try { return await deriveSessionView(v); } finally { v.release?.(); } };
    return {
      state: async client => { const s = await view(client); return [s.status?.text ?? null, (s.todos ?? []).map(t => t.id), (s.points ?? []).map(p => p.id)]; },
      folded: ([status, todos, points]) => status === 'Porting the parser' && todos.includes('t1') && points.includes('p1'),
      open: async client => (await view(client)).todos?.length ?? 0,
      // Asks and decisions moved to the conversation (kit main f5acd296); the visitor's write is a task
      interact: async client => { await accepted(await client.command('upsertTodo', { id: 't2', title: 'Review the lexer', state: 'pending' })); return 1; },
    };
  },
  async 'project-hub'({ actor, actorPage }) {
    const shot = new Uint8Array(150 * 1024).map((_, i) => (i * 17 + 3) & 0xff);
    const ref = await actorPage.app.content.put(shot, { visibility: 'private', mediaType: 'image/png' });
    await accepted(await actor.command('setProject', { name: 'Parser' }));
    await accepted(await actor.command('upsertWidget', { id: 'w1', title: 'Coverage', kind: 'gallery',
      specJson: JSON.stringify({ images: [{ ref, mime: 'image/png', caption: 'coverage map' }] }) }));
    /** @typedef {{ project?: { name?: string }, widgets?: { id: string, spec?: { images?: { ref?: { id?: string } }[] } }[] }} Hub */
    const view = async client => { const v = await client.readView(); try { return /** @type {Hub} */ (await deriveHubView(v)); } finally { v.release?.(); } };
    const widget = hub => (hub.widgets ?? []).find(w => w.id === 'w1');
    return {
      state: async client => { const hub = await view(client); return [hub.project?.name ?? null, widget(hub)?.spec?.images?.[0]?.ref?.id ?? null]; },
      folded: ([name, refId]) => name === 'Parser' && refId === ref.id,
      open: async client => (await view(client)).widgets?.length ?? 0,
      interact: async (client, page) => (await page.app.content.get(widget(await view(client)).spec.images[0].ref)).byteLength,
    };
  },
};

/**
 * Run `row`'s session with Ada acting and Bob visiting. Returns the first stage over its budget
 * (`'background: fetches 5 > 0'`) or null. `visit(page, state)` stands in for the visitor's page
 * code after each fold (a mutant that fetches or runs eagerly, in the self-check below).
 */
async function visit(row, { t, visitHook = null }) {
  assert.ok(SCRIPTS[row.template], `a scripted session for ${row.template}`);
  const { definition, imports, topics } = await import(`../../docs/tutorial/templates/${row.template}/domain.mjs`);
  const host = pageLogHost();
  try {
    const actorPage = await host.open({ imports, topics, definition });
    const actor = pageClient(actorPage, definition);
    let logFetch = null;
    const visitorPage = await host.open({ account: 'acct:bob', imports, topics, definition, wrapFetch: f => (logFetch = countingFetch(f)) });
    const visitor = pageClient(visitorPage, definition);
    await host.syncAll();
    const counters = lazyCounters(visitorPage.app, { fetch: logFetch });
    const at = { start: await counters.measure() };
    const over = async (stage, from) => {
      at[stage] = await counters.measure();
      const used = spent(at[from], at[stage]);
      t.diagnostic(`${row.template} ${stage} ${JSON.stringify(used)}`);
      const exceeded = overBudget(used, row[stage]);
      return exceeded && `${stage}: ${exceeded}`;
    };

    const script = await SCRIPTS[row.template]({ actor, actorPage });
    await host.syncAll();
    const folded = await script.state(visitor);
    await visitHook?.(visitorPage, folded);
    const background = await over('background', 'start');
    if (background) return background;
    assert.deepEqual(folded, await script.state(actor), 'the visitor folds the same state as the actor');
    assert.ok(script.folded(folded), 'the folded state names the actor\'s work');

    assert.ok(await script.open(visitor) > 0, 'the view shows the actor\'s work');
    const open = await over('open', 'background');
    if (open) return open;

    assert.ok(await script.interact(visitor, visitorPage) > 0, 'the visitor\'s action works');
    return await over('interact', 'open');
  } finally {
    await host.close();
  }
}

for (const row of LAZY_BUDGETS.filter(r => r.unit)) {
  test(`lazy conformance: ${row.template}: ${row.session}`, { timeout: 120_000 }, async t => {
    assert.equal(await visit(row, { t }), null, `${row.template} stays within its budgets`);
  });
}

// The harness catches a page that fetches what nobody looks at: a visitor whose page code reads
// every photo a note names as soon as it folds (a gallery that prefetches) fails at background.
test('lazy conformance catches a visitor that fetches every referenced photo on fold', { timeout: 120_000 }, async t => {
  const row = LAZY_BUDGETS.find(r => r.template === 'notes');
  assert.match(await visit(row, { t, visitHook: async page => {
    const view = await page.app.readView();
    try {
      const notes = await view.query('notes', { query: 'notes', arguments: { limit: 50 } });
      for (const note of notes) if (note.source?.reference) await page.app.content.get(note.source.reference);
    } finally { view.release?.(); }
  } }) ?? '', /^background: fetches [1-9]\d* > 0$/u);
});

test('a stage over its budget names the first counter it exceeds, and a budget on an uncounted counter fails', () => {
  const used = { instantiations: 0, fetches: 3, bytes: 5000, nodes: 0, executedSteps: null, trustedSteps: null };
  assert.equal(overBudget(used, { instantiations: 0, fetches: 4, bytes: 4096 }), 'bytes 5000 > 4096');
  assert.equal(overBudget({ ...used, instantiations: 1 }, { instantiations: 0, bytes: 0 }), 'instantiations 1 > 0');
  assert.equal(overBudget(used, { fetches: 3, bytes: 5000 }), null);
  assert.equal(overBudget(used, { executedSteps: 0 }), 'executedSteps is not counted');
});

test('every template has a row in the budget table, measured or pending with a reason', () => {
  const templates = readdirSync(new URL('../../docs/tutorial/templates/', import.meta.url), { withFileTypes: true }).filter(d => d.isDirectory() && d.name !== 'desktop-assets').map(d => d.name).sort();
  const rows = new Set(LAZY_BUDGETS.map(r => r.template));
  assert.deepEqual(templates.filter(name => !rows.has(name)), [], 'a template with no lazy budget');
  for (const row of LAZY_BUDGETS) {
    if (row.pending) assert.ok(row.pending.length > 20 && !row.unit && !row.browser, `${row.template}: a pending row says why and runs nowhere`);
    else assert.ok((row.unit || row.browser) && row.background && row.open && row.interact, `${row.template}: a measured row has all three stages`);
  }
  assert.deepEqual(LAZY_BUDGETS.filter(r => r.pending).map(r => r.template), ['commons', 'home', 'verified-poll'], 'the templates not measured yet');
});
