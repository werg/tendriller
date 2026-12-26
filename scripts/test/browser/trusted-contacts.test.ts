// Trusted contacts in the browser (docs/tutorial/shared/ui/trusted-contacts.mjs) against a fake
// page owner: the owner's contacts and M of N, a pending request with Cancel recovery, a helper's
// approval after the delay, and a recovering device that shows its code and finishes by itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { build } from '../../lib/esbuild.ts';
import { chromium } from '@playwright/test';

interface ContactsWindow extends Window {
  calls: Array<[string, ...unknown[]]>;
  state: {
    contacts: Array<{ id: string; label: string; email: string; state: string; publicKeyHex?: string; onLog: boolean }>;
    incoming: Array<{ id: string; from: string }>;
    guarding: Array<{
      homeId: string;
      owner: string;
      listed: boolean;
      threshold: number;
      requests: Array<{
        device: string;
        label: string;
        matchCode: string;
        requestedAtMs: number;
        readyAtMs: number;
        shares: number;
        threshold: number;
        answered: boolean;
      }>;
    }>;
    recovery: {
      guardians: { threshold: number; delayMs: number; contacts: Array<{ label: string }> } | null;
      requests: Array<Record<string, unknown>>;
    };
  };
  call: (name: string, ...args: unknown[]) => Promise<unknown>;
  mountContacts: () => Promise<unknown>;
  recovered: { role: string; keys: number } | null;
  recover: (name: string) => Promise<unknown>;
  finish: () => void;
  handle: unknown;
}

test('trusted contacts: set up, cancel a request, approve as a helper, recover a device', async t => {
  const bundle = await build({
    entryPoints: [new URL('../../../docs/tutorial/shared/ui/trusted-contacts.ts', import.meta.url).pathname],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    write: false,
  });
  const server = createServer((req, res) => {
    const script = req.url === '/contacts.mjs';
    res.setHeader('content-type', script ? 'text/javascript' : 'text/html');
    res.end(script ? bundle.outputFiles[0].text : '<!doctype html><meta name="viewport" content="width=device-width"><title>Home</title><main id="root"></main>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const browser = await chromium.launch();
  t.after(() => browser.close());

  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
  await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  // The owner: two accepted contacts, one invited, nothing on the log yet; then a request from a device
  await page.evaluate(async () => {
    const contactsUrl: string = '/contacts.mjs';
    const { mountTrustedContacts } = await import(contactsUrl);
    const win = window as unknown as ContactsWindow;
    const hour = 3_600_000;
    const now = Date.now();
    win.calls = [];
    const state: ContactsWindow['state'] = {
      contacts: [
        { id: 'a', label: 'Ana', email: 'ana@example.test', state: 'accepted', publicKeyHex: 'aa', onLog: false },
        { id: 'b', label: 'Ben', email: 'ben@example.test', state: 'accepted', publicKeyHex: 'bb', onLog: false },
        { id: 'c', label: 'Chris', email: 'chris@example.test', state: 'invited', onLog: false },
      ],
      incoming: [{ id: 'i1', from: 'dana@example.test' }],
      guarding: [{
        homeId: 'homedanaabcd',
        owner: 'Dana',
        listed: true,
        threshold: 2,
        requests: [
          { device: 'd1', label: 'Dana’s phone', matchCode: '482913', requestedAtMs: now - 25 * hour, readyAtMs: now - hour, shares: 0, threshold: 2, answered: false },
          { device: 'd2', label: 'Unknown laptop', matchCode: '111111', requestedAtMs: now, readyAtMs: now + 23 * hour, shares: 0, threshold: 2, answered: false },
        ],
      }],
      recovery: { guardians: null, requests: [] },
    };
    win.state = state;
    win.call = async (name: string, ...args: unknown[]) => {
      win.calls.push([name, ...args]);
      if (name === 'homeGuardians.status') return structuredClone(state);
      if (name === 'homeGuardians.setup') {
        state.contacts.forEach(c => { if (c.state === 'accepted') c.onLog = true; });
        const opts = args[0] as { threshold: number };
        state.recovery.guardians = { threshold: opts.threshold, delayMs: 86_400_000, contacts: [{ label: 'Ana' }, { label: 'Ben' }] };
        return state.recovery;
      }
      if (name === 'homeGuardians.invite') return { link: 'https://service.test/home#guardian-invite=abcdefghijklmnopqrstuvwxyzABCDEF' };
      if (name === 'homeGuardian.approve') { state.guarding[0].requests[0].answered = true; return {}; }
      if (name === 'recovery.cancel') { state.recovery.requests = []; return {}; }
      return {};
    };
    win.mountContacts = () => mountTrustedContacts(document.getElementById('root'), win.call);
    await win.mountContacts();
  });
  // The trade-off, M of the accepted contacts, and Turn on
  await page.getByText("Any 2 of your contacts together can restore your Home after a day's wait, during which any of your devices can cancel. They never see your data.").waitFor();
  assert.equal(await page.getByRole('combobox', { name: 'How many must help' }).inputValue(), '2');
  await page.getByRole('button', { name: 'Turn on' }).click();
  await page.getByText('2 of 2 contacts can restore your Home.', { exact: false }).waitFor();
  assert.deepEqual(
    (await page.evaluate(() => (window as unknown as ContactsWindow).calls)).find(c => c[0] === 'homeGuardians.setup'),
    ['homeGuardians.setup', { threshold: 2 }],
  );
  // Inviting shows the link to send
  await page.getByRole('textbox', { name: 'Contact name' }).fill('Eli');
  await page.getByRole('button', { name: 'Invite' }).click();
  await page.getByText('guardian-invite=abcdefghijklmnopqrstuvwxyzABCDEF').waitFor();

  // As a helper: the ready request can be approved, the fresh one waits for its delay
  await page.getByText('Dana asks for your help getting back into their Home').first().waitFor();
  const approves = page.getByRole('button', { name: 'The codes match: approve' });
  assert.equal(await approves.count(), 2);
  assert.equal(await approves.nth(1).isDisabled(), true, 'the delay is not over');
  await page.getByText(/You can approve in 23 h/u).waitFor();
  await approves.first().click();
  await page.getByText('You approved Dana’s request. Waiting for the other contacts.').waitFor();
  await page.getByRole('button', { name: 'Not now' }).click();
  assert.equal(await page.getByText('111111').count(), 0, 'Not now hides the request');

  // A request on the owner's own Home shows prominently, with Cancel recovery
  await page.evaluate(async () => {
    const win = window as unknown as ContactsWindow;
    win.state.recovery.requests = [{ principalHex: 'ff', label: 'Linux computer', matchCode: '905117', readyAtMs: Date.now() + 22 * 3_600_000, shares: 1, threshold: 2, self: false }];
    await win.mountContacts();
  });
  await page.getByText('Linux computer is asking your trusted contacts to get into your Home').waitFor();
  await page.getByRole('button', { name: 'Cancel recovery' }).click();
  await page.getByRole('button', { name: 'Cancel recovery' }).last().click();
  await page.waitForFunction(() => (window as unknown as ContactsWindow).calls.some(c => c[0] === 'recovery.cancel' && c[1] === 'ff'));

  // A device that lost access: ask, show the code and who to ask, then finish once enough approved
  await page.evaluate(async () => {
    const contactsUrl: string = '/contacts.mjs';
    const { mountRecoveryRequest } = await import(contactsUrl);
    const win = window as unknown as ContactsWindow;
    const root = document.getElementById('root');
    root?.replaceChildren();
    const hour = 3_600_000;
    let request: { matchCode: string; requestedAtMs: number; readyAtMs: number; shares: number; threshold: number; self: boolean } | null = null;
    win.recovered = null;
    win.recover = async (name: string) => {
      if (name === 'recovery.status') return {
        guardians: { threshold: 2, delayMs: 86_400_000, contacts: [{ label: 'Ana' }, { label: 'Ben' }, { label: 'Chris' }] },
        requests: request ? [request] : [],
        self: { member: true, request },
      };
      if (name === 'recovery.request') {
        request = { matchCode: '730021', requestedAtMs: Date.now(), readyAtMs: Date.now() + 23 * hour, shares: 0, threshold: 2, self: true };
        return request;
      }
      if (name === 'recovery.complete') return { role: 'admin', keys: 2 };
      return {};
    };
    win.finish = () => {
      if (!request) return;
      request.readyAtMs = Date.now() - 1;
      request.shares = 2;
    };
    win.handle = mountRecoveryRequest(root, win.recover, { pollMs: 200, onRecovered: (result: { role: string; keys: number }) => { win.recovered = result; } });
  });
  await page.getByText('Ask 2 of Ana, Ben and Chris to let this device into your Home.').waitFor();
  await page.getByRole('button', { name: 'Recover with trusted contacts' }).click();
  await page.getByText('730021').waitFor();
  await page.getByText('Ready in 23 h; ask 2 of Ana, Ben and Chris to approve.').waitFor();
  await page.evaluate(() => (window as unknown as ContactsWindow).finish());
  await page.waitForFunction(() => (window as unknown as ContactsWindow).recovered?.role === 'admin');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.equal(overflow, false, 'no horizontal scroll on a phone');
});
