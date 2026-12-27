import { describe, expect, it } from 'vitest';
import { hostedSourceSession } from '../src/mcp-participant';

// A public page with a key group: `source` sits in the public root, the group's topics are sealed for it. The page log counts as private (`source.meta` `privateLog`), so no source of it is public content.
const GROUP = 'ab'.repeat(32);
const PUBLIC_APP = { '/': { readers: 'public' } };
const GROUP_TOPIC = { staff: { readers: { group: GROUP } } };
const PRIVATE_APP = { '/': { readers: { group: GROUP } } };

async function storedAs(settings: object, registeredGroups: string[] = []) {
  const stored: object[] = [];
  const session = hostedSourceSession({
    genesis: { settings }, admissionMode: 'open', publicKeyHex: 'key', can: () => true,
    session: {
      authority: { latest: () => ({ registers: { groups: new Map(registeredGroups.map(g => [g, {}])), bindings: new Map() } }) },
      publishContent: async () => {},
    },
    content: { store: async () => ({ put: async (_bytes: Uint8Array, options: object) => { stored.push(options); return { hash: 'cd'.repeat(32) }; } }) },
  } as unknown as Parameters<typeof hostedSourceSession>[0]);
  const meta = await session.extensions.call('source.meta') as { privateLog: boolean };
  await session.extensions.call('source.put', ['source', [{ bytes: new Uint8Array([1]), mediaType: 'text/plain' }]]);
  return { privateLog: meta.privateLog, options: stored };
}

describe('hosted MCP source storage', () => {
  it('stores public content only on a log with nothing private', async () => {
    expect(await storedAs(PUBLIC_APP)).toEqual({ privateLog: false, options: [{ visibility: 'public', mediaType: 'text/plain' }] });
  });
  it('stores private content under the source topic\'s group on a private page', async () => {
    expect(await storedAs(PRIVATE_APP)).toEqual({ privateLog: true, options: [{ visibility: 'private', group: GROUP, deduplicate: true, mediaType: 'text/plain' }] });
  });
  it('never stores source as public content on a public page with a key group', async () => {
    expect(await storedAs({ ...PUBLIC_APP, ...GROUP_TOPIC })).toEqual({ privateLog: true, options: [{ visibility: 'private', deduplicate: true, mediaType: 'text/plain' }] });
    expect(await storedAs(PUBLIC_APP, [GROUP])).toEqual({ privateLog: true, options: [{ visibility: 'private', deduplicate: true, mediaType: 'text/plain' }] });
  });
});
