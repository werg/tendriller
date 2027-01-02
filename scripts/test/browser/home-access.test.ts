// Home's access views over the page logs (helpers/home-access.mjs), against a mock Home session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { build } from '../../lib/esbuild.ts';

interface AccessWindow extends Window {
  calls: Array<[string, ...unknown[]]>;
  coversNext?: boolean;
  answer: (() => void) | null;
}

const helperBundle = (): Promise<string> =>
  build({
    entryPoints: [new URL('../../../docs/tutorial/shared/helpers/home-access.ts', import.meta.url).pathname],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
  }).then(r => r.outputFiles[0].text);

test('Home shows who holds access to each page, removes a device and switches central access with honest copy; and offers N-of-M approvals', async () => {
  const module = await helperBundle();
  const server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/access.mjs' ? 'text/javascript' : 'text/html');
    res.end(req.url === '/access.mjs' ? module : '<!doctype html><title>Home access</title><main></main>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    await page.evaluate(async () => {
      const url: string = '/access.mjs';
      const { mountCentralAccess, mountConnectedPageAccess, mountGovernance } = await import(url);
      const win = window as unknown as AccessWindow;
      const key = (c: string): string => c.repeat(3904);
      win.calls = [];
      const state: {
        central: string;
        members: Array<Record<string, unknown>>;
        requests: Array<Record<string, unknown>>;
        quorum: { threshold: number; renewOwnKeyrings?: boolean } | null;
        covers?: boolean;
        follows: Record<string, unknown> | null;
      } = {
        central: 'on',
        members: [
          { publicKey: key('a'), role: 'owner', accountId: 'me@example.test', keyring: null, keyReady: true, creator: true },
          { publicKey: key('e'), role: 'owner', accountId: 'me@example.test', keyring: null, keyReady: true },
          { publicKey: key('b'), role: 'writer', accountId: 'friend2@example.test', keyring: null, keyReady: true },
          { publicKey: key('c'), role: 'owner', accountId: 'keyring:home', keyring: 'home', keyReady: true },
        ],
        requests: [
          // On Home's list: approved, it inherits the role Home gives it; not on it: nothing names it
          { publicKey: key('d'), accountId: 'friend@example.test', role: null, throughHome: true },
          { publicKey: key('9'), accountId: 'stranger@example.test', role: null },
        ],
        quorum: null,
        follows: { sourceLogId: 'e'.repeat(64), maxRole: 'admin', cutTimeMs: 1796000000000, grants: 2, homeCutTimeMs: 1796000001000, current: false },
      };
      const session = {
        extensions: {
          call: async (name: string, args: unknown[]) => {
            win.calls.push([name, ...args]);
            if (name === 'homeDevices.roster') return { accounts: [{ accountId: 'me@example.test', homeRole: 'owner', pageRole: 'admin', devices: [key('f')] }], pages: [] };
            if (name === 'homeCentral.status') return { state: state.central, centralOnLog: state.central === 'on' };
            if (name === 'homeCentral.set') { state.central = args[0] ? 'on' : 'off'; return {}; }
            if (name === 'homePages.access') return {
              logId: 'f'.repeat(64),
              approvesNewcomers: null,
              managedByHome: true,
              central: { state: state.central, onLog: true },
              requests: state.requests,
              members: state.members,
              followsHome: state.follows,
            };
            if (name === 'homePages.follow') {
              state.follows = args[1]
                ? { sourceLogId: 'e'.repeat(64), maxRole: 'admin', cutTimeMs: 1796000001000, grants: 2, homeCutTimeMs: 1796000001000, current: true }
                : null;
              return { following: args[1] };
            }
            if (name === 'homePages.remove') { state.members = state.members.filter(m => m.publicKey !== args[1]); return true; }
            if (name === 'homePages.central') { state.central = args[1] ? 'on' : 'off'; return {}; }
            if (name === 'homePages.approve' || name === 'homePages.decline') { state.requests = state.requests.filter(r => r.publicKey !== args[1]); return true; }
            if (name === 'governance.state') return {
              quorum: state.quorum && { need: state.quorum.threshold, renewOwnKeyrings: state.quorum.renewOwnKeyrings === true },
              settings: state.quorum,
              coversAdministrators: state.covers !== false,
              approvers: state.quorum ? ['acct:me@example.test', 'acct:boss@example.test'] : [],
              approver: true,
              canManage: true,
              proposals: [],
            };
            if (name === 'admission.state') return {
              members: [
                { accountId: 'me@example.test', subject: 'device', administrator: true },
                { accountId: 'boss@example.test', subject: 'device', administrator: true },
                { accountId: 'agent:x', subject: 'agent', administrator: true },
              ],
            };
            if (name === 'governance.setQuorum') { state.quorum = args[0] as typeof state.quorum; state.covers = win.coversNext ?? true; return { proposed: null }; }
            throw Error(`unexpected ${name}`);
          },
        },
      };
      const main = document.querySelector('main');
      mountCentralAccess(session, { root: main });
      mountConnectedPageAccess(session, { root: main, pages: () => [{ id: 'abcdefghijkl', title: 'Notes', url: 'https://notes.test/' }] });
      mountGovernance(session, { root: main, organization: true });
    });
    // Home's own central access, with its trade-off stated
    await page.getByText('the host could read it', { exact: false }).first().waitFor();
    await page.locator('[data-action="central-off"]').click();
    await page.getByText('the host forgets its copy', { exact: false }).waitFor();
    await page.getByRole('button', { name: 'Turn off', exact: true }).click();
    await page.locator('[data-action="central-on"]').waitFor();
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as AccessWindow).calls.find(c => c[0] === 'homeCentral.set')),
      ['homeCentral.set', false],
    );

    // A connected page: its members by account, a request, a removable device (not the creator, not
    // Home's keyring, not a device of an account Home manages)
    await page.getByText('Notes', { exact: true }).click();
    await page.getByText('Waiting to join (2)').waitFor();
    await page.getByText("friend@example.test · device DDDD…DDDD · on your Home's list: gets the role Home gives it", { exact: true }).waitFor();
    await page.getByText("stranger@example.test · device 9999…9999 · not on your Home's list: joins as Can edit if you let it in", { exact: true }).waitFor();
    await page.getByText('Your Home', { exact: true }).waitFor();
    await page.getByText('Device EEEE…EEEE · managed in Home', { exact: true }).waitFor();
    assert.equal(await page.locator('[data-action="remove-page-device"]').count(), 1);
    await page.locator('[data-action="remove-page-device"]').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByText('Removed.').waitFor();
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as AccessWindow).calls.find(c => c[0] === 'homePages.remove')),
      ['homePages.remove', 'abcdefghijkl', 'b'.repeat(3904)],
    );
    await page.locator(`[data-request="${'9'.repeat(3904)}"]`).getByRole('button', { name: 'Review', exact: true }).click();
    await page.getByText('Let in.').waitFor();
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as AccessWindow).calls.find(c => c[0] === 'homePages.approve')),
      ['homePages.approve', 'abcdefghijkl', '9'.repeat(3904)],
    );
    await page.getByRole('button', { name: 'Decline', exact: true }).click();
    await page.getByText('Declined.').waitFor();

    // Whether the page follows Home's list, as of which cut, and turning it off and on
    await page.getByText("Follows your Home's list: on").waitFor();
    const cut = await page.evaluate(() => new Date(1796000000000).toLocaleString());
    await page.getByText(`List as of ${cut}`, { exact: false }).waitFor();
    await page.getByText('an older list', { exact: false }).waitFor();
    await page.locator('[data-action="page-follow-off"]').click();
    await page.getByText("Follows your Home's list: off").waitFor();
    await page.locator('[data-action="page-follow-on"]').click();
    await page.getByText("Follows your Home's list: on").waitFor();
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as AccessWindow).calls.filter(c => c[0] === 'homePages.follow')),
      [['homePages.follow', 'abcdefghijkl', false], ['homePages.follow', 'abcdefghijkl', true]],
    );

    // Approvals: two of the two managers; agents are not approvers
    await page.getByText('Require approval from several managers').click();
    assert.equal(await page.getByLabel('agent:x').count(), 0);
    await page.getByLabel('Approvals needed').fill('2');
    await page.getByRole('button', { name: 'Require these approvals' }).click();
    await page.getByText('2 of 2 approvers must agree', { exact: false }).waitFor();
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as AccessWindow).calls.find(c => c[0] === 'governance.setQuorum')),
      ['governance.setQuorum', { threshold: 2, roles: [], accounts: ['boss@example.test', 'me@example.test'] }],
    );
    await page.getByText('must agree to change owners, administrators, approval rules', { exact: false }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Require approval for administrators too' }).count(), 0);

    // Approvals that cover owners alone: one click asks for the same ones, administrators included
    await page.evaluate(() => {
      const win = window as unknown as AccessWindow;
      win.coversNext = false;
      win.calls.length = 0;
    });
    await page.getByRole('button', { name: 'Require these approvals' }).click();
    const extend = page.getByRole('button', { name: 'Require approval for administrators too' });
    await extend.waitFor();
    await page.getByText('must agree to change owners, approval rules', { exact: false }).waitFor();
    const settings = await page.evaluate(() => {
      const win = window as unknown as AccessWindow;
      win.coversNext = true;
      return win.calls.find(c => c[0] === 'governance.setQuorum')?.[1];
    });
    await extend.click();
    await extend.waitFor({ state: 'detached' });
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as AccessWindow).calls.filter(c => c[0] === 'governance.setQuorum').at(-1)),
      ['governance.setQuorum', settings],
    );
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(overflow, false, 'fits a phone screen');
  } finally {
    await browser.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('central access says it is saving until the host holds the keys, and keeps a failure on screen', async () => {
  const module = await helperBundle();
  const server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/access.mjs' ? 'text/javascript' : 'text/html');
    res.end(req.url === '/access.mjs' ? module : '<!doctype html><title>Home access</title><main></main>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    await page.evaluate(async () => {
      const url: string = '/access.mjs';
      const { mountCentralAccess } = await import(url);
      const win = window as unknown as AccessWindow;
      let central = 'off';
      let attempts = 0;
      // homeCentral.set resolves once the host holds the keyring's keys: the first attempt waits, then fails
      win.answer = null;
      const session = {
        extensions: {
          call: async (name: string, args: unknown[]) => {
            if (name === 'homeCentral.status') return { state: central, centralOnLog: central === 'on' };
            if (name === 'homeCentral.set') {
              attempts += 1;
              if (attempts === 1) await new Promise<void>(resolve => { win.answer = resolve; });
              if (attempts === 1) throw Object.assign(Error('The host does not hold the page keys for it yet.'), { code: 'MEMBER_KEYS_NOT_STORED' });
              central = args[0] ? 'on' : 'off';
              return {};
            }
            throw Error(`unexpected ${name}`);
          },
        },
      };
      mountCentralAccess(session, { root: document.querySelector('main') });
    });
    await page.locator('[data-action="central-on"]').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Turn on', exact: true }).click();
    await page.getByText('Turning central access on: saving the keys with the host…', { exact: true }).waitFor();
    assert.equal(await page.locator('.ds-badge').innerText(), 'Turning on…');
    await page.waitForFunction(() => typeof (window as unknown as AccessWindow).answer === 'function');
    await page.evaluate(() => (window as unknown as AccessWindow).answer?.());
    // The refresh after the failure keeps the error, and the switch to try again
    await page.getByText('Could not turn central access on', { exact: false }).waitFor();
    assert.equal(await page.locator('.ds-badge').innerText(), 'Off');
    await page.locator('[data-action="central-on"]').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Turn on', exact: true }).click();
    await page.locator('[data-action="central-off"]').waitFor();
    assert.equal(await page.locator('.ds-badge').innerText(), 'On');
    assert.equal(await page.getByText('Could not turn central access on', { exact: false }).count(), 0);
  } finally {
    await browser.close();
    server.close();
  }
});

test('an agent asks to publish and read a page: Home says what it would read, keeps a failure on screen, and one click allows or declines it', async () => {
  const module = await helperBundle();
  const server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/access.mjs' ? 'text/javascript' : 'text/html');
    res.end(req.url === '/access.mjs' ? module : '<!doctype html><title>Home access</title><main></main>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    await page.evaluate(async () => {
      const url: string = '/access.mjs';
      const { mountConnectedPageAccess } = await import(url);
      const win = window as unknown as AccessWindow;
      const ask = {
        group: 'a'.repeat(64),
        label: 'owner',
        name: null,
        publishes: true,
        reads: ['settings', 'agent/message', 'source'],
        closed: ['private'],
        declined: false,
        answerable: true,
        unchecked: false,
      };
      let asks = [
        { ...ask, member: 'account:agent:one', accountId: 'agent:one' },
        { ...ask, member: 'account:agent:two', accountId: 'agent:two' },
      ];
      let attempts = 0;
      win.calls = [];
      const session = {
        extensions: {
          call: async (name: string, args: unknown[]) => {
            win.calls.push([name, ...args]);
            if (name === 'homeDevices.roster') return { accounts: [], pages: [] };
            if (name === 'homePages.access') return { logId: 'f'.repeat(64), approvesNewcomers: null, managedByHome: true, central: { state: 'off' }, requests: [], members: [] };
            if (name === 'homePages.asks') return asks;
            if (name === 'homePages.answerAsk') {
              attempts += 1;
              if (attempts === 1) throw Object.assign(Error('This request is no longer waiting.'), { code: 'GROUP_ASK_UNKNOWN' });
              asks = asks.filter(a => a.member !== args[2]);
              return { allowed: args[3] };
            }
            throw Error(`unexpected ${name}`);
          },
        },
      };
      mountConnectedPageAccess(session, {
        root: document.querySelector('main'),
        pages: () => [{ id: 'abcdefghijkl', title: 'Daily Anchor', url: 'https://anchor.test/' }],
        agentName: (id: string) => (id === 'agent:one' ? 'anchor-dev' : null),
      });
    });
    await page.getByText('Daily Anchor', { exact: true }).click();
    const first = page.locator('[data-ask="account:agent:one"]');
    await first.getByText('@anchor-dev wants to publish and read “Daily Anchor”', { exact: true }).waitFor();
    await first.getByText('settings, the conversation on the page and the page’s source code in the private area “owner”. That includes everything already there', { exact: false }).waitFor();
    await first.getByText('Still closed to it: “private”.', { exact: true }).waitFor();
    // A failure stays, and the request can be answered again
    await first.getByRole('button', { name: 'Allow', exact: true }).click();
    await first.getByText('Could not allow this: This request is no longer waiting.', { exact: true }).waitFor();
    await first.getByRole('button', { name: 'Allow', exact: true }).click();
    await page.getByText('Allowed. @anchor-dev can publish and read “Daily Anchor” now.', { exact: true }).waitFor();
    await page.locator('[data-ask="account:agent:two"]').getByRole('button', { name: 'Decline', exact: true }).click();
    await page.getByText('Declined. An agent on this page still cannot publish and read “Daily Anchor”.', { exact: true }).waitFor();
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as AccessWindow).calls.filter(c => c[0] === 'homePages.answerAsk')),
      [
        ['homePages.answerAsk', 'abcdefghijkl', 'a'.repeat(64), 'account:agent:one', true],
        ['homePages.answerAsk', 'abcdefghijkl', 'a'.repeat(64), 'account:agent:one', true],
        ['homePages.answerAsk', 'abcdefghijkl', 'a'.repeat(64), 'account:agent:two', false],
      ],
    );
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, 'fits a phone screen');
  } finally {
    await browser.close();
    server.close();
  }
});
