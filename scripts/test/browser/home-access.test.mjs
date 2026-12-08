// Home's access views over the page logs (helpers/home-access.mjs), against a mock Home session.
import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from '@playwright/test';
import {createServer} from 'node:http';
import {build} from 'esbuild';

const helperBundle = () => build({ entryPoints: [new URL('../../../docs/tutorial/shared/helpers/home-access.mjs', import.meta.url).pathname], bundle: true, format: 'esm', platform: 'browser', write: false }).then(r => r.outputFiles[0].text);

test('Home shows who holds access to each page, removes a device and switches central access with honest copy; and offers N-of-M approvals', async () => {
  const module = await helperBundle();
  const server = createServer((req, res) => { res.setHeader('content-type', req.url === '/access.mjs' ? 'text/javascript' : 'text/html'); res.end(req.url === '/access.mjs' ? module : '<!doctype html><title>Home access</title><main></main>'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.evaluate(async () => {
      const { mountCentralAccess, mountConnectedPageAccess, mountGovernance } = await import('/access.mjs');
      const key = c => c.repeat(3904);
      window.calls = [];
      const state = { central: 'on', members: [
        { publicKey: key('a'), role: 'owner', accountId: 'me@example.test', keyring: null, keyReady: true, creator: true },
        { publicKey: key('e'), role: 'owner', accountId: 'me@example.test', keyring: null, keyReady: true },
        { publicKey: key('b'), role: 'writer', accountId: 'friend2@example.test', keyring: null, keyReady: true },
        { publicKey: key('c'), role: 'owner', accountId: 'keyring:home', keyring: 'home', keyReady: true },
      ], quorum: null };
      const session = { extensions: { call: async (name, args) => {
        window.calls.push([name, ...args]);
        if (name === 'homeDevices.roster') return { accounts: [{ accountId: 'me@example.test', homeRole: 'owner', pageRole: 'owner', devices: [key('f')] }], pages: [] };
        if (name === 'homeCentral.status') return { state: state.central, centralOnLog: state.central === 'on' };
        if (name === 'homeCentral.set') { state.central = args[0] ? 'on' : 'off'; return {}; }
        if (name === 'homePages.access') return { logId: 'f'.repeat(64), admissionMode: 'attested', managedByHome: true, central: { state: state.central, onLog: true },
          requests: [{ publicKey: key('d'), accountId: 'friend@example.test' }], members: state.members };
        if (name === 'homePages.remove') { state.members = state.members.filter(m => m.publicKey !== args[1]); return true; }
        if (name === 'homePages.central') { state.central = args[1] ? 'on' : 'off'; return {}; }
        if (name === 'homePages.approve' || name === 'homePages.decline') return true;
        if (name === 'governance.state') return { quorum: state.quorum, approvers: state.quorum ? ['account:me@example.test', 'account:boss@example.test'] : [], approver: true, canManage: true, proposals: [] };
        if (name === 'admission.state') return { members: [{ accountId: 'me@example.test', subject: 'device', administrator: true }, { accountId: 'boss@example.test', subject: 'device', administrator: true }, { accountId: 'agent:x', subject: 'agent', administrator: true }] };
        if (name === 'governance.setQuorum') { state.quorum = args[0]; return { proposed: null }; }
        throw Error(`unexpected ${name}`);
      } } };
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
    assert.deepEqual(await page.evaluate(() => window.calls.find(c => c[0] === 'homeCentral.set')), ['homeCentral.set', false]);

    // A connected page: its members by account, a request, a removable device (not the creator, not
    // Home's keyring, not a device of an account Home manages)
    await page.getByText('Notes', { exact: true }).click();
    await page.getByText('Waiting to join (1)').waitFor();
    await page.getByText('Your Home', { exact: true }).waitFor();
    await page.getByText('Device EEEE…EEEE · managed in Home', { exact: true }).waitFor();
    assert.equal(await page.locator('[data-action="remove-page-device"]').count(), 1);
    await page.locator('[data-action="remove-page-device"]').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByText('Removed.').waitFor();
    assert.deepEqual(await page.evaluate(() => window.calls.find(c => c[0] === 'homePages.remove')), ['homePages.remove', 'abcdefghijkl', 'b'.repeat(3904)]);
    await page.getByRole('button', { name: 'Decline', exact: true }).click();
    await page.getByText('Declined.').waitFor();

    // Approvals: two of the two managers; agents are not approvers
    await page.getByText('Require approval from several managers').click();
    assert.equal(await page.getByLabel('agent:x').count(), 0);
    await page.getByLabel('Approvals needed').fill('2');
    await page.getByRole('button', { name: 'Require these approvals' }).click();
    await page.getByText('2 of 2 approvers must agree', { exact: false }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.calls.find(c => c[0] === 'governance.setQuorum')), ['governance.setQuorum', { threshold: 2, roles: [], accounts: ['boss@example.test', 'me@example.test'] }]);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(overflow, false, 'fits a phone screen');
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});
