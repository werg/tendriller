import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

const built = await build({
  entryPoints: [new URL('../src/paranoia-notice.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', globalName: 'Notice', platform: 'browser', write: false,
});
const sandbox = {};
runInNewContext(`${built.outputFiles[0].text}; this.Notice = Notice;`, sandbox);
const { paranoiaNoticeText, scheduleParanoiaNotice } = sandbox.Notice;

test('the notice names what the page trades, and on the viewer\'s own page how to turn paranoid mode on', () => {
  assert.equal(paranoiaNoticeText({ owner: false, trades: ['admin-snapshots', 'auto-admits-devices'] }),
    'This page trusts administrators\' snapshots without checking them and admits signed-in devices automatically. You prefer paranoid pages; this one is not.');
  const own = paranoiaNoticeText({ owner: true, trades: ['verify-snapshots', 'hosted-mcp', 'unmetered-code'] });
  assert.match(own, /^This page shows other members' snapshots before checking them, lets a hosted assistant act through the service and runs page code without a fuel limit\./u);
  assert.match(own, /tendril page paranoid <slug> on/u);
  assert.equal(paranoiaNoticeText({ owner: false, trades: [] }), 'This page is not in paranoid mode. You prefer paranoid pages; this one is not.');
});

test('the runtime takes the host\'s notice out of the page configuration, so tendril.config never carries it', () => {
  const cfg = { base: '/t/x/', viewerRole: 'guest', paranoia: { notice: ['admin-snapshots'] } };
  scheduleParanoiaNotice(cfg);
  assert.equal('paranoia' in cfg, false);
  const plain = { base: '/t/x/', viewerRole: 'owner' };
  scheduleParanoiaNotice(plain);
  assert.deepEqual(Object.keys(plain), ['base', 'viewerRole']);
});
