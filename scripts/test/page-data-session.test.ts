// Agent-first page data (docs/tutorial/shared/helpers/page-data.ts) opens the page's session once:
// a template's own setup runs in it (`withOwner`) under the options it adds (`open`), before it
// closes, instead of in a second open of its own. The page's session is a stub here
// (native-page.ts resolved to one), so this checks the order and options alone.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { fake } from './helpers/fake.ts';

type PageDataModule = typeof import('../../docs/tutorial/shared/helpers/page-data.ts');
type PageDataContext = Parameters<PageDataModule['initializePageData']>[0];

const events: unknown[][] = [];
(globalThis as { __pageDataSessionEvents?: unknown[][] }).__pageDataSessionEvents = events;
const STUB = `export async function openNativePage(context, options) {
  const events = globalThis.__pageDataSessionEvents;
  events.push(['open', options]);
  return {
    created: true,
    app: { genesis: { settings: {} }, session: { authority: null } },
    finishHandover: async () => { events.push(['finishHandover']); },
    close: async () => { events.push(['close']); },
    ...(globalThis.__pageDataHandIn ? { handIn: options => globalThis.__pageDataHandIn.current(options) } : {}),
  };
}`;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '../native-page.ts' && context.parentURL?.endsWith('/helpers/page-data.ts')) {
      return { url: `data:text/javascript,${encodeURIComponent(STUB)}`, shortCircuit: true };
    }
    // As a page's application imports them: this checkout's session modules
    const core = /^@tendriller\/core\/(.+)$/u.exec(specifier);
    if (core) return { url: new URL(`../../session/${core[1]}.ts`, import.meta.url).href, shortCircuit: true };
    return next(specifier, context);
  },
});
const { initializePageData } = await import('../../docs/tutorial/shared/helpers/page-data.ts');

/** The members the initialization reaches. */
function context(): PageDataContext {
  const saved: Record<string, unknown> = {};
  return fake<PageDataContext>({
    page: { applicationId: 'app' },
    signer: { publicKey: 'key' },
    readPrivate: async (name: string) => saved[name] ?? null,
    savePrivate: async (name: string, value: unknown) => { saved[name] = value; },
    host: { request: async () => ({ logId: 'log' }) },
  });
}

test('a template\'s setup runs in the page data\'s one session, opened with its options, before it closes', async () => {
  events.length = 0;
  const imports = { 'app/x': 'x' };
  const topics = { x: { module: 'app/x' } };
  const result = await initializePageData(context(), {
    imports,
    topics,
    open: { derive: 'submitters', prefetch: false, definition: fake({ id: 'd' }) },
    withOwner: async owner => { events.push(['setup', owner.created]); },
  });
  assert.deepEqual(events, [['open', { syncIntervalMs: 0, derive: 'submitters', prefetch: false, definition: { id: 'd' }, deferHandover: true, imports, topics }], ['setup', true], ['finishHandover'], ['close']]);
  assert.equal(result.dataInitialized, true);
});

test('a setup that fails still closes the session without handing over ownership, and without one the session hands over before closing', async () => {
  events.length = 0;
  await assert.rejects(initializePageData(context(), { imports: {}, topics: {}, withOwner: async () => { throw new Error('setup failed'); } }), /setup failed/);
  assert.deepEqual(events.map(([kind]) => kind), ['open', 'close']);
  events.length = 0;
  await initializePageData(context(), { imports: {}, topics: {} });
  assert.deepEqual(events, [['open', { syncIntervalMs: 0, gather: true, imports: {}, topics: {} }], ['finishHandover'], ['close']]);
});

test('a new log is handed to the host once, with what its caller adds, after the handover and before the session closes', async () => {
  const handIn = { current: async (options: unknown): Promise<void> => { events.push(['handIn', options]); } };
  (globalThis as { __pageDataHandIn?: typeof handIn }).__pageDataHandIn = handIn;
  const add = async (): Promise<void> => { events.push(['more']); };
  try {
    events.length = 0;
    await initializePageData(context(), { imports: {}, topics: {}, beforeHandIn: add });
    assert.deepEqual(events.slice(1), [['more'], ['finishHandover'], ['handIn', { closes: true }], ['close']]);
    // What it adds is not needed for the page to be there
    events.length = 0;
    await initializePageData(context(), { imports: {}, topics: {}, beforeHandIn: async () => { throw new Error('no build'); } });
    assert.deepEqual(events.slice(1), [['finishHandover'], ['handIn', { closes: true }], ['close']]);
    // A log that the host did not take is no page that is set up
    handIn.current = async () => { throw new Error('refused'); };
    const page = context();
    await assert.rejects(initializePageData(page, { imports: {}, topics: {} }), /refused/);
    assert.equal(await page.readPrivate('initialized.json', true), null);
  } finally { delete (globalThis as { __pageDataHandIn?: typeof handIn }).__pageDataHandIn; }
});

test('a log is made while its caller gets ready, and none of it is at the host before that', async () => {
  const handIn = { current: async (): Promise<void> => { events.push(['handIn']); } }, on = globalThis as { __pageDataHandIn?: typeof handIn };
  const ready = async (): Promise<void> => { events.push(['ready']); };
  const kinds = () => events.map(([kind]) => kind);
  const opened = () => events[0]?.[1] as { beforeOpen?: () => Promise<unknown> };
  try {
    on.__pageDataHandIn = handIn;
    events.length = 0;
    await initializePageData(context(), { imports: {}, topics: {}, ready });
    assert.deepEqual(kinds(), ['open', 'finishHandover', 'ready', 'handIn', 'close']);
    events.length = 0;
    const page = context();
    await assert.rejects(initializePageData(page, { imports: {}, topics: {}, ready: async () => { throw new Error('nobody listens'); } }), /nobody listens/);
    assert.equal(kinds().includes('handIn'), false);
    assert.equal(await page.readPrivate('initialized.json', true), null);
    // The opening itself waits with a log that goes to the host as it is made (`openLogPage`), and nothing is written to one that is there already
    delete on.__pageDataHandIn;
    events.length = 0;
    await initializePageData(context(), { imports: {}, topics: {}, withOwner: async () => { events.push(['setup']); }, ready });
    assert.deepEqual(kinds(), ['open', 'ready', 'setup', 'finishHandover', 'close']);
    assert.equal(opened().beforeOpen, ready);
  } finally { delete on.__pageDataHandIn; }
});

test('settings that take the creator\'s rights on the page are written to a log that the host has', async () => {
  for (const settings of [{ paranoid: true }, { ownerGrant: 'writer' }, { access: 'read' }]) {
    events.length = 0;
    await initializePageData(context(), { imports: {}, topics: {}, ...settings }).catch(() => {}); // the stub has no log to set them on
    assert.equal((events[0]?.[1] as { gather?: boolean }).gather, undefined, JSON.stringify(settings));
  }
});
