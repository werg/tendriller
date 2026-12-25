// A public page an agent made and opened before anyone claimed it: its owner claims it while the
// agent runs. The owner's device must join (never write as a guest), and the agent's device gives
// the owner's account its role without reopening.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountRoleOf, registersOf } from '../../session/log-grants.mjs';
import { LogService, MemoryBytesStore, createLogIdentity, createBuiltinRuntime, createLogServiceHandler, decodeLogValue } from '@chronolog/peer-session/log-service';
import { openLogPage, watchAccountRoles } from '../../session/log-page.mjs';
import { admissionExtensions } from '../../session/log-admission.mjs';

const BASE = 'https://page.test/';
const AGENT = 'agent:ag_creator', OWNER = 'acct:owner', VISITOR = 'acct:visitor';
const book = { 'app/book': `export default {
  reduce(state, tx) { return { ok: true, state: [...state, { text: tx.payload.text, by: tx.guest === undefined ? 'member' : (tx.guest.account ?? 'anyone') }] }; },
  query(state) { return state; },
};` };
const topics = { book: { module: 'app/book', initialState: [] } };

/** The page host: `claim(account)` sets the owner its `log/page` answers name from then on. */
function pageHost() {
  const identity = createLogIdentity();
  const service = new LogService({ identity, origins: [new URL(BASE).origin], store: new MemoryBytesStore() });
  const handler = createLogServiceHandler({ call: async (method, args) => Reflect.apply(Reflect.get(service, method), service, args) }, { prefix: '/_tendril/log' });
  let logId = null, owner = null;
  const fetch = async (input, init = {}) => {
    const request = new Request(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url, init);
    const res = await handler(request);
    if (new URL(request.url).pathname === '/_tendril/log/openLog' && res.ok) logId = (/** @type {{ result?: { logId?: string } }} */ (decodeLogValue(new Uint8Array(await res.clone().arrayBuffer())))).result?.logId ?? logId;
    return res;
  };
  const builtins = createBuiltinRuntime();
  // As server/src/log-service.ts answers `log/page`: the agent learns the owner, a browser its own role
  const pageInfo = account => async () => account === AGENT
    ? { logId, issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex, finality: /** @type {const} */ ('host'), accountId: AGENT, role: 'agent', mayCreate: logId === null, agents: [{ accountId: AGENT, role: /** @type {const} */ ('admin') }], ...(owner ? { owner } : {}) }
    : { logId, issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex, finality: /** @type {const} */ ('host'), accountId: account, role: account === owner ? 'owner' : 'guest' };
  return {
    claim(account) { owner = account; },
    open(account) {
      return openLogPage({
        base: BASE, store: new MemoryBytesStore(), imports: book, topics, privateLog: false, fetch, signals: false, syncIntervalMs: 0, builtins,
        pageInfo: (pageInfo(account)),
        attest: async deviceHex => service.issueJoinAttestation(logId, { deviceHex, accountId: account, issuedAtMs: Date.now() }),
        fetchName: async () => ({ confirmed: null, suggested: null, choice: null }),
        homeSeal: async () => null, inviteEmail: async () => null, stateDefinition: async () => {},
      });
    },
  };
}

async function until(check, what, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`timed out: ${what}`);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

test('the owner of a public page claimed while its agent runs joins and gets the owner role, while a visitor stays a guest', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const agent = await host.open(AGENT);
  assert.equal(agent.created, true);
  await admissionExtensions(agent.app).methods['admission.access']('write');
  // The agent keeps account roles in step, as `tendril agent run` does (docs/tutorial/shared/native-page.mjs)
  const stopRoles = watchAccountRoles(agent.app, agent.refreshRoles, { delayMs: 50 });

  host.claim(OWNER);
  const owner = await host.open(OWNER);
  // Before: the owner took the guest path (its account had no role on the log yet), never joined,
  // and the agent, seeing no member without a role, never asked the host who owns the page.
  assert.equal(owner.app.isMember(), true, 'the owner joins');
  await until(async () => { await agent.app.sync(); return accountRoleOf(registersOf(agent.app), OWNER) === 'owner'; }, 'the owner role on the log');
  await until(async () => { await owner.app.sync(); return accountRoleOf(registersOf(owner.app), OWNER) === 'owner' && owner.app.can('write'); }, 'the owner device holds its owner account role and writes as a member');
  await owner.app.write('book', 'add', { text: 'from the owner' });

  // A signed-in visitor the page names nowhere still writes as a guest and never joins
  const visitor = await host.open(VISITOR);
  assert.equal(visitor.app.isMember(), false);
  await visitor.app.write('book', 'add', { text: 'from a visitor' });
  await until(async () => { await agent.app.sync(); return /** @type {unknown[]} */ (await agent.app.query('book', null)).length === 2; }, 'both notes on the log');
  assert.deepEqual(await agent.app.query('book', null), [{ text: 'from the owner', by: 'member' }, { text: 'from a visitor', by: VISITOR }]);
  assert.equal((await agent.app.members()).some(m => m.principalHex === visitor.app.id), false);
  stopRoles();
  await Promise.all([visitor.app.close(), owner.app.close(), agent.app.close()]);
});
