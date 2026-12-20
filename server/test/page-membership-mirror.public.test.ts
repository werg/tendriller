import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { create } from './helpers';
import { participantStatements, reconcileMembershipStatements, registersParanoid } from '../src/log-authority';
import { listSharedPages } from '../src/page-lifecycle';

const NOW = Date.now();
async function account(id: string) {
  await env.ACCOUNTS.prepare('INSERT OR IGNORE INTO accounts(id, created_at) VALUES(?, ?)').bind(id, NOW).run();
  return id;
}
const listed = async (page: string) => (await env.ACCOUNTS.prepare('SELECT account_id FROM page_participants WHERE page_id = ? ORDER BY account_id')
  .bind(page).all<{ account_id: string }>()).results.map(r => r.account_id);
const paranoidOf = async (page: string) => (await env.ACCOUNTS.prepare('SELECT paranoid FROM tendrils WHERE id = ?').bind(page).first<{ paranoid: number | null }>())?.paranoid;

it('paranoid mode is the log admitting devices by approval', () => {
  expect(registersParanoid({ admissionMode: 'approval' } as never)).toBe(true);
  expect(registersParanoid({ admissionMode: 'open' } as never)).toBe(false);
});

it('an authority change lists an account that joined under "Shared with you" and unlists one that left', async () => {
  const page = await create();
  const alice = await account('acct_mirror_alice');
  const bob = await account('acct_mirror_bob');
  await env.ACCOUNTS.batch(participantStatements(env.ACCOUNTS, page.id, new Set(), new Set([alice, bob, 'acct_not_an_account']), NOW));
  // Only real accounts are listed
  expect(await listed(page.id)).toEqual([alice, bob]);
  expect((await listSharedPages(env as never, alice)).map(p => p.id)).toContain(page.id);
  // Bob is removed
  await env.ACCOUNTS.batch(participantStatements(env.ACCOUNTS, page.id, new Set([alice, bob]), new Set([alice]), NOW + 1));
  expect(await listed(page.id)).toEqual([alice]);
  expect((await listSharedPages(env as never, bob)).map(p => p.id)).not.toContain(page.id);
});

it("a page object's reconcile writes paranoid and participants, and is a no-op once the Worker moved the mark", async () => {
  const page = await create();
  const carol = await account('acct_mirror_carol');
  const dave = await account('acct_mirror_dave');
  await env.ACCOUNTS.prepare("UPDATE tendrils SET authority_mark = 'm1', paranoid = NULL WHERE id = ?").bind(page.id).run();
  await env.ACCOUNTS.batch(participantStatements(env.ACCOUNTS, page.id, null, new Set([dave]), NOW));
  // Under the current mark: paranoid set, Carol listed, Dave (no longer a member) unlisted
  await env.ACCOUNTS.batch(reconcileMembershipStatements(env.ACCOUNTS, page.id, 'm1', true, new Set([carol]), NOW));
  expect(await paranoidOf(page.id)).toBe(1);
  expect(await listed(page.id)).toEqual([carol]);
  // The Worker committed a change (mark m2: paranoid off, Dave back) after the object read its registers
  await env.ACCOUNTS.prepare("UPDATE tendrils SET authority_mark = 'm2', paranoid = 0 WHERE id = ?").bind(page.id).run();
  await env.ACCOUNTS.batch(participantStatements(env.ACCOUNTS, page.id, new Set([carol]), new Set([carol, dave]), NOW + 1));
  // The lagging object's reconcile under m1 changes nothing
  await env.ACCOUNTS.batch(reconcileMembershipStatements(env.ACCOUNTS, page.id, 'm1', true, new Set([carol]), NOW + 2));
  expect(await paranoidOf(page.id)).toBe(0);
  expect(await listed(page.id)).toEqual([carol, dave]);
});
