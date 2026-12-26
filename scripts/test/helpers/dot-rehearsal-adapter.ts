import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acknowledge, readOwnerInbox } from '../../../docs/tutorial/consumers/owner-chat-inbox.ts';
import { fake } from './fake.ts';

interface Projection {
  messages: unknown;
  ownerAvailable?: boolean;
}

type InboxParams = Parameters<typeof readOwnerInbox>[0];
type InboxWorkspace = InboxParams['workspace'];
type InboxMode = InboxParams['mode'];

// A synthetic host boundary. The reader, its receipt filtering, and the
// durable checkpoint are the real starter implementations.
const [mode, arg] = process.argv.slice(2);
const checkpoint = join(process.cwd(), 'checkpoint');
const projection = (): Promise<Projection> => readFile('projection.json', 'utf8').then(text => JSON.parse(text) as Projection);

const session = {
  async sync(): Promise<void> {},
  async caughtUp(): Promise<void> {},
  async query(topic: string): Promise<{ value: { messages: unknown } }> {
    if (topic !== 'agentFeed') throw Error('Unexpected query');
    return { value: { messages: (await projection()).messages } };
  },
  // The page log's member list: the owner account's one writing device
  members() {
    return [{ principalHex: 'key', role: 'writer', accountId: 'owner', capabilities: ['read', 'write'] }];
  },
  async *changes({ signal = undefined }: { signal?: AbortSignal } = {}): AsyncGenerator<never, void, void> {
    // No local change event: a truly empty process window must reconcile
    // retained history again before treating it as successful and silent.
    await delay(5000, undefined, { signal });
  },
};

const workspace = fake<InboxWorkspace>({
  async pageContext() {
    return {
      page: { id: 'page', applicationId: 'app', slug: 'test-page' },
      host: {
        async request() {
          if (!(await projection()).ownerAvailable) {
            throw Object.assign(Error('owner unavailable'), { code: 'INBOX_IDENTITY_UNAVAILABLE' });
          }
          return { id: 'page', owner_account_id: 'owner' };
        },
      },
    };
  },
  pageModule: (async () => ({ async openPage() { return { session, async close() {} }; } })) as unknown as InboxWorkspace['pageModule'],
});

try {
  if (mode === 'ack') {
    acknowledge(checkpoint, arg);
  } else {
    const limit = Number(process.env.TENDRIL_LISTENER_DEADLINE_EPOCH) * 1000;
    const value = await readOwnerInbox({
      workspace,
      page: 'page',
      checkpoint,
      mode: (mode === 'crash-after-read' ? 'check' : mode) as InboxMode,
      waitMs: mode === 'wait' ? Math.min(Number(arg) * 1000, 100) : 0,
      ...(limit > 0 ? { deadline: limit } : {}),
      trace: (phase: string) => console.error(phase),
    });
    console.log(JSON.stringify(value));
    if (mode === 'crash-after-read') await delay(30_000);
  }
} catch (error) {
  const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
  console.error(code ?? 'INBOX_UNAVAILABLE');
  process.exitCode = 1;
}
