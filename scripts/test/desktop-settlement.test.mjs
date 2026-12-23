// A Desktop's log has Chronolog OS's settlement whoever creates it: the agent (`tendril page
// create`, setup.mjs's page-data session), the agent's own open (agent.mjs) or the owner's first
// browser (worker.mjs). Each path's session is a stub here, which records the options it is opened
// with and stops; the settlement each one would create the log with is then compared, as the page
// computes it (`pageSettlement`), for a host-anchored page and for one whose owners keep the host out.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { fake } from './helpers/fake.mjs';

const ROOT = join(import.meta.dirname, '../..');
const SHARED = join(ROOT, 'docs/tutorial/shared');
const opened = [];
globalThis.__desktopSettlementOpened = opened;
const stub = source => ({ url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true });
// The session a creator opens: records its options, then stops the setup there
const NATIVE_PAGE = `export async function openNativePage(context, options) {
  globalThis.__desktopSettlementOpened.push(['agent', options]);
  throw Object.assign(new Error('stopped'), { code: 'stub_stopped' });
}`;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@tendriller/kit/native-page' || (specifier === '../native-page.mjs' && context.parentURL?.endsWith('/helpers/page-data.mjs'))) return stub(NATIVE_PAGE);
    if (specifier === '@tendriller/kit/helpers/page-worker') return stub("export function servePageWorker(options) { globalThis.__desktopSettlementOpened.push(['browser', options]) }");
    if (specifier === '@tendriller/kit/helpers/prepare-host') return stub('export async function prepareHost() { return {} }');
    if (specifier === '@chronolog/peer-session/sequence-verifier.wasm') return stub("export default 'sequence-verifier.wasm'");
    if (specifier === '@chronolog/wasm-os/zk-verifier') return stub('export const zkVerifierLoader = () => async () => null');
    // As the kit and a page's application import them: this checkout's helpers and session modules
    if (specifier === '@tendriller/tools/templates') return { url: pathToFileURL(join(ROOT, 'tools/cli/lib/page-publish.mjs')).href, shortCircuit: true };
    const kit = /^@tendriller\/kit\/(.+)$/u.exec(specifier);
    if (kit && existsSync(join(SHARED, `${kit[1]}.mjs`))) return { url: pathToFileURL(join(SHARED, `${kit[1]}.mjs`)).href, shortCircuit: true };
    const core = /^@tendriller\/core\/(.+)$/u.exec(specifier);
    if (core) {
      const session = join(ROOT, 'session', `${core[1]}.mjs`);
      return { url: pathToFileURL(existsSync(session) ? session : join(ROOT, 'contract', `${core[1]}.mjs`)).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { pageSettlement } = await import('../../session/log-page.mjs');
const { osSettlement } = await import('../../docs/tutorial/shared/helpers/os-settlement.mjs');

function context() {
  const saved = {};
  return {
    workspace: ROOT, page: { slug: 'settlement-test', applicationId: 'desktop' }, signer: { publicKey: 'key' },
    readPrivate: async name => saved[name] ?? null, savePrivate: async (name, value) => { saved[name] = value; },
    // No log yet: the agent creates it
    host: { request: async () => ({}) },
  };
}

test('an agent-created and a browser-created Desktop log carry the same settlement, Chronolog OS\'s', async () => {
  opened.length = 0;
  const setup = await import('../../docs/tutorial/templates/desktop/setup.mjs');
  await assert.rejects(setup.initializePage(fake(context())), { code: 'stub_stopped' });
  const agent = await import('../../docs/tutorial/templates/desktop/agent.mjs');
  await assert.rejects(agent.openPage(fake(context())), { code: 'stub_stopped' });
  const desktopManifest = JSON.parse(readFileSync(join(ROOT, 'docs/tutorial/templates/desktop/tendril.json'), 'utf8'));
  assert.equal(desktopManifest.worker?.settlement, 'os', 'Desktop tendril.json declares settlement: "os" for the universal browser Worker');
  opened.push(['browser', { settlement: desktopManifest.worker.settlement === 'os' ? osSettlement : undefined }]);
  assert.deepEqual(opened.map(([who]) => who), ['agent', 'agent', 'browser']);
  assert.deepEqual(opened.map(([, options]) => options.syncIntervalMs), [0, undefined, undefined],
    'only the one-shot setup session disables periodic polling');
  const pages = [
    { anchorKeyHex: 'ab'.repeat(32) },
    { anchorKeyHex: 'ab'.repeat(32), settlementWindows: { slackMs: 2_000, intervalMs: 0 } },
    { finality: /** @type {const} */ ('owners'), anchorKeyHex: 'ab'.repeat(32) },
  ];
  for (const page of pages) {
    const expected = pageSettlement(fake(page), osSettlement);
    // Not the default a page without its own policy gets
    if (page.finality !== 'owners') assert.notDeepEqual(pageSettlement(fake(page), undefined), expected);
    for (const [who, options] of opened) assert.deepEqual(pageSettlement(fake(page), options.settlement), expected, `${who}: ${JSON.stringify(page)}`);
  }
});
