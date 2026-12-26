import { describe, expect, it } from 'vitest';
import { hostedSourceSession } from '../src/mcp-participant';

// A public page with a key group: `source` sits in the public `app` domain, the group's topics in a domain of
// their own. The page log counts as private (`source.meta` `privateLog`), so no source of it is public content.
const GROUP = 'ab'.repeat(32);
const PUBLIC_APP = { domain: 'app', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['notes', 'source'] };
const GROUP_DOMAIN = { domain: 'group', privacy: { content: { group: GROUP } }, isDefaultDomain: false, topics: ['staff'] };
const PRIVATE_APP = { ...PUBLIC_APP, privacy: { content: { group: GROUP } } };

async function storedAs(domains: object[], registeredGroups: string[] = []) {
  const stored: object[] = [];
  const session = hostedSourceSession({
    genesis: { domains }, admissionMode: 'open', publicKeyHex: 'key', can: () => true,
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
    expect(await storedAs([PUBLIC_APP])).toEqual({ privateLog: false, options: [{ visibility: 'public', mediaType: 'text/plain' }] });
  });
  it('stores private content under the source domain\'s group on a private page', async () => {
    expect(await storedAs([PRIVATE_APP])).toEqual({ privateLog: true, options: [{ visibility: 'private', group: GROUP, deduplicate: true, mediaType: 'text/plain' }] });
  });
  it('never stores source as public content on a public page with a key group', async () => {
    expect(await storedAs([PUBLIC_APP, GROUP_DOMAIN])).toEqual({ privateLog: true, options: [{ visibility: 'private', deduplicate: true, mediaType: 'text/plain' }] });
    expect(await storedAs([PUBLIC_APP], [GROUP])).toEqual({ privateLog: true, options: [{ visibility: 'private', deduplicate: true, mediaType: 'text/plain' }] });
  });
});
