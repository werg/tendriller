import { expect, it } from 'vitest';
import { create, inDO } from './helpers';
import { resolveBranchDeliveryForAnonymous, type LogBranchState } from '../src/branch-delivery';

const stateWith = (read: 'all' | 'members'): LogBranchState => ({
  kind: 'log',
  pub: { defaultBranch: 'main', branches: { main: { policy: { kind: 'shared', read: { mode: read } } } }, routes: {} },
  admission: { isAdministrator: () => false, member: () => undefined, visit: () => {} } as unknown as LogBranchState['admission'],
  accountKeys: () => [],
});

// A transitory room copies only what its anonymous creator may read (tendril.ts `remixSource`)
it('an anonymous visitor reads a branch open to all, and is refused a members-only one', async () => {
  const h = await create();
  const [open, members] = await inDO(h.id, t => [
    resolveBranchDeliveryForAnonymous(t, stateWith('all')),
    resolveBranchDeliveryForAnonymous(t, stateWith('members')),
  ]);
  expect(open).toMatchObject({ allowed: true, branch: 'main' });
  expect(members).toMatchObject({ allowed: false });
});
