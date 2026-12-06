import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acknowledge, readOwnerInbox } from '../../../docs/tutorial/consumers/owner-chat-inbox.mjs';

// A synthetic host boundary. The reader, its receipt filtering, and the
// durable checkpoint are the real starter implementations.
const [mode, arg] = process.argv.slice(2);
const checkpoint = join(process.cwd(), 'checkpoint');
const projection = () => readFile('projection.json', 'utf8').then(JSON.parse);
const session = {
  async query(topic) {
    if (topic === 'agentFeed') return { value: { messages: (await projection()).messages } };
    if (topic !== '$admission') throw Error('Unexpected query');
    return { value: { members: { shard: { key: { publicKey: 'key', writer: true, attested: {
      subject: 'device', accountId: 'owner', attestation: { payload: { publicKey: 'key' } },
    } } } } } };
  },
  async *changes({ signal }) {
    // No local change event: a truly empty process window must reconcile
    // retained history again before treating it as successful and silent.
    await delay(5000, undefined, { signal });
  },
};
const workspace = {
  async pageContext() {
    return { page: { id: 'page', applicationId: 'app', slug: 'test-page' }, host: {
      async info() {
        if (!(await projection()).ownerAvailable)
          throw Object.assign(Error('owner unavailable'), { code: 'INBOX_IDENTITY_UNAVAILABLE' });
        return { id: 'page', owner_account_id: 'owner' };
      },
    } };
  },
  async pageModule() {
    return { async openPage() { return { session, async close() {} }; } };
  },
};
try {
  if (mode === 'ack') acknowledge(checkpoint, arg);
  else {
    const limit = Number(process.env.TENDRIL_LISTENER_DEADLINE_EPOCH) * 1000;
    const value = await readOwnerInbox({
      workspace, page: 'page', checkpoint, mode: mode === 'crash-after-read' ? 'check' : mode,
      waitMs: mode === 'wait' ? Math.min(Number(arg) * 1000, 100) : 0,
      ...(limit > 0 ? { deadline: limit } : {}),
      synchronizeHost: async () => ({ control: { converged: true }, mailbox: { converged: true } }),
      trace: phase => console.error(phase),
    });
    console.log(JSON.stringify(value));
    if (mode === 'crash-after-read') await delay(30_000);
  }
} catch (error) {
  console.error(error?.code ?? 'INBOX_UNAVAILABLE');
  process.exitCode = 1;
}
