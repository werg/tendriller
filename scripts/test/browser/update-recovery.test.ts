import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../../lib/esbuild.ts';
import { chromium } from '@playwright/test';

interface UpdateWindow extends Window {
  panel: unknown;
  updated?: boolean;
  attempts?: number;
  emitUpdate: (state: unknown) => void;
  nextUpdate: unknown;
}

test('updates explain connection and verification failures and allow safe retry on a phone', async () => {
  const bundle = await build({
    entryPoints: [new URL('../../../docs/tutorial/shared/helpers/upstream-upgrade.ts', import.meta.url).pathname],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
    plugins: [{
      name: 'upstream-fixture',
      setup(b) {
        b.onResolve({ filter: /^@tendriller\/core\/upstream$/ }, () => ({ path: 'upstream', namespace: 'fixture' }));
        b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          contents: `
            export const detectActivePreviewBranch=()=>null;
            export const markUpgradeHealthy=()=>{};
            export const readUpgradeWatchdog=()=>null;
            export const listRollbackTargets=async()=>[];
            export const discardPreviewBranch=async()=>{};
            export const inspectPreviewBranch=async()=>({});
            export const promotePreviewBranch=async()=>{};
            export const rollbackToRelease=async()=>{};
            export const verifyPinnedUpstream=async()=>{throw Error('unused here');};
            export function createUpstreamWatcher(session,{onState}) { window.emitUpdate=onState; queueMicrotask(()=>onState({phase:'error'})); return {stop(){},pullHostHints:async()=>{},async checkNow(){onState({phase:'checking'});onState(window.nextUpdate);}}; }
            export async function applyFastForwardUpgrade(){window.attempts=(window.attempts||0)+1;if(window.attempts===1)throw Error('NETWORK_INTERNAL_DETAIL');return {};}
          `,
        }));
      },
    }],
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 780 } });
    await page.goto('about:blank');
    await page.evaluate(async code => {
      const { mountUpstreamUpdateBanner } = await import(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
      const win = window as unknown as UpdateWindow;
      win.panel = mountUpstreamUpdateBanner(document.body, {
        session: {},
        pageBaseUrl: 'https://notes.example/',
        onUpgraded: () => { win.updated = true; },
      });
      win.nextUpdate = { phase: 'current', verified: { digest: 'one', payload: { remote: { version: '2' }, blockedReason: 'artifact_pin_required' } } };
    }, bundle.outputFiles[0].text);
    await page.getByText('We could not check for updates.', { exact: false }).waitFor();
    await page.getByRole('button', { name: 'Check again', exact: true }).click();
    await page.getByText('Update by hand (developers)', { exact: true }).waitFor();
    assert.equal(await page.getByText('Update available', { exact: false }).count(), 0, 'a Home that follows no release log is offered nothing');
    assert.equal(await page.getByRole('textbox', { name: 'Release manifest SHA-256' }).isVisible(), false);
    await page.getByText('Update by hand (developers)', { exact: true }).click();
    assert.equal(await page.getByRole('textbox', { name: 'Release manifest SHA-256' }).isVisible(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.evaluate(() => (window as unknown as UpdateWindow).emitUpdate({
      phase: 'update-available',
      verified: { digest: 'two', payload: { remote: { version: '3' }, fastForwardEligible: true, verified: true } },
    }));
    assert.equal(await page.getByText('release log', { exact: false }).count(), 0);
    await page.evaluate(() => (window as unknown as UpdateWindow).emitUpdate({
      phase: 'update-available',
      verified: {
        digest: 'three',
        payload: {
          remote: { version: '3' },
          fastForwardEligible: true,
          verified: true,
          adoptsReleaseChannel: true,
          upstream: { url: 'https://service.example/_tendril/home-bundle/manifest.json', releaseChannel: { logId: 'a'.repeat(64) } },
        },
      },
    }));
    await page.getByText(`your Home starts to follow the release log ${'a'.repeat(12)}…, which service.example names`, { exact: false }).waitFor();
    assert.equal(await page.getByText('null', { exact: true }).count(), 0, 'absent release notes never become literal null text');
    await page.getByRole('button', { name: 'Update page', exact: true }).click();
    await page.getByText('We could not confirm the update.', { exact: false }).waitFor();
    assert.equal(await page.getByText('NETWORK_INTERNAL_DETAIL', { exact: false }).count(), 0);
    await page.getByRole('button', { name: 'Update page', exact: true }).click();
    await page.waitForFunction(() => (window as unknown as UpdateWindow).updated === true);
    assert.equal(await page.evaluate(() => (window as unknown as UpdateWindow).attempts), 2);
  } finally {
    await browser.close();
  }
});
