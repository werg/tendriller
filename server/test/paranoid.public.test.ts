import { describe, expect, it } from 'vitest';
import { endsParanoid, forbiddenDowngrades, isOwnerDevice } from '../src/paranoid';
import { isParanoid, snapshotTrust, type ControlState, type VerifiedControlOp } from '../src/control-state';
import { create, inDO } from './helpers';

const OWNER_DEVICE = 'a1'.repeat(1952), OTHER_ACCOUNT_DEVICE = 'b2'.repeat(1952), AGENT = 'c3'.repeat(1952), WRITER = 'd4'.repeat(1952);

/** A control state with only what the paranoid rules read. */
function state(mode: 'attested' | 'paranoid', trust?: string): ControlState {
  const members = [
    { publicKey: OWNER_DEVICE, subject: 'device' },
    { publicKey: OTHER_ACCOUNT_DEVICE, subject: 'device' },
    { publicKey: AGENT, subject: 'agent' },
    { publicKey: WRITER, subject: 'device' },
  ];
  return {
    control: {
      roster: { members, administrators: [OWNER_DEVICE, OTHER_ACCOUNT_DEVICE, AGENT], admission: { mode } },
      topics: { $admission: { ...(trust ? { snapshotTrust: trust } : {}), admission: { mode } } },
    },
  } as unknown as ControlState;
}

const op = (opId: string, author: string, updates: { topic: string; input: unknown }[]) =>
  ({ opId, author, kernelInput: { core: { updates } } }) as unknown as VerifiedControlOp;

describe('paranoid mode on the host', () => {
  it('reads the mode and effective snapshot trust from the replica', () => {
    expect(isParanoid(state('paranoid'))).toBe(true);
    // Like the std reducer, a stored 'strict' (setMode no longer accepts it) reads as paranoid.
    expect(isParanoid(state('strict' as 'paranoid'))).toBe(true);
    expect(snapshotTrust(state('paranoid', 'administrators'))).toBe('none');
    expect(snapshotTrust(state('attested', 'administrators'))).toBe('administrators');
    expect(snapshotTrust(state('attested'))).toBe('verify');
  });

  it('recognizes the updates that end paranoid mode', () => {
    expect(endsParanoid([{ topic: '$admission', input: { action: 'setMode', mode: 'attested' } }])).toBe(true);
    expect(endsParanoid([{ topic: '$admission', input: { action: 'setSnapshotTrust', mode: 'administrators' } }])).toBe(true);
    expect(endsParanoid([{ topic: '$admission', input: { action: 'setMode', mode: 'paranoid' } }, { topic: '$admission', input: { action: 'setSnapshotTrust', mode: 'none' } }])).toBe(false);
    expect(endsParanoid([{ topic: '$reducers', input: { action: 'setMode', mode: 'attested' } }])).toBe(false);
  });

  it('lets only an owner-account, non-agent administrator device end it', async () => {
    const h = await create();
    await inDO(h.id, t => {
      const owner = t.db.get<string | null>('owner_account', null);
      expect(owner).toBeTruthy();
      t.db.run('INSERT INTO member_accounts(public_key, account_id, recorded_at) VALUES(?, ?, 0)', OWNER_DEVICE, owner);
      t.db.run('INSERT INTO member_accounts(public_key, account_id, recorded_at) VALUES(?, ?, 0)', OTHER_ACCOUNT_DEVICE, 'acct_other');
      // Even an agent key recorded under the owner account is refused.
      t.db.run('INSERT INTO member_accounts(public_key, account_id, recorded_at) VALUES(?, ?, 0)', AGENT, owner);
      t.db.run('INSERT INTO member_accounts(public_key, account_id, recorded_at) VALUES(?, ?, 0)', WRITER, owner);
      const paranoid = state('paranoid', 'none');
      expect(isOwnerDevice(t, paranoid, OWNER_DEVICE)).toBe(true);
      expect(isOwnerDevice(t, paranoid, OTHER_ACCOUNT_DEVICE)).toBe(false);
      expect(isOwnerDevice(t, paranoid, AGENT)).toBe(false);
      expect(isOwnerDevice(t, paranoid, WRITER)).toBe(false);
      const off = [{ topic: '$admission', input: { action: 'setMode', mode: 'attested' } }];
      const ops = [op('1', OWNER_DEVICE, off), op('2', AGENT, off), op('3', OTHER_ACCOUNT_DEVICE, off),
        op('4', AGENT, [{ topic: '$admission', input: { action: 'setMode', mode: 'paranoid' } }])];
      expect([...forbiddenDowngrades(t, paranoid, ops)].sort()).toEqual(['2', '3']);
      // Outside paranoid mode nothing is refused.
      expect(forbiddenDowngrades(t, state('attested'), ops).size).toBe(0);
    });
  });
});
