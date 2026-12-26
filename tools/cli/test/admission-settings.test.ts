import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setAdmissionSetting } from '../lib/admission-settings.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';

// A fake page owner: `admission.*` extensions over a mutable setting that can ignore or reject a change.
const owner = ({ initial, mode }: { initial: Record<string, unknown>; mode?: 'ignores' | 'other-rejection' }) => {
  const state: Record<string, unknown> = { ...initial };
  const calls: [string, ...readonly unknown[]][] = [];
  const call = async (name: string, ...input: readonly unknown[]): Promise<Record<string, unknown>> => {
    calls.push([name, ...input]);
    const field = ({
      'admission.paranoid': 'paranoid',
    } as Record<string, string>)[name];
    const [value] = input;
    if (value !== null && value !== undefined) {
      if (mode === 'other-rejection') throw Object.assign(Error('refused'), { code: 'ADMISSION_POLICY_REJECTED', rejectionCode: 'paranoid_downgrade_forbidden' });
      // `ignores`: the extension answers the requested value but the log never changed.
      if (mode === 'ignores') return { [field]: value };
      state[field] = value;
    }
    return { [field]: state[field] };
  };
  return { call, calls, state };
};
const common = { slug: 'notes' };

test('a setting the page ignores is reported, and one it takes is confirmed', async () => {
  const paranoid = owner({ initial: { paranoid: false }, mode: 'ignores' });
  await assert.rejects(setAdmissionSetting({ ...common, setting: 'paranoid', value: 'on', call: paranoid.call }), { code: 'paranoid_unsupported' });
  const ok = owner(fake({ initial: { paranoid: false } }));
  assert.deepEqual(await setAdmissionSetting({ ...common, setting: 'paranoid', value: 'on', call: ok.call }), { page: 'notes', paranoid: true, confirmed: true });
  assert.equal(ok.state.paranoid, true);
});

test('any other rejection keeps its own error', async () => {
  const { call } = owner({ initial: { paranoid: true }, mode: 'other-rejection' });
  await assert.rejects(setAdmissionSetting({ ...common, setting: 'paranoid', value: 'off', call }), { code: 'ADMISSION_POLICY_REJECTED', rejectionCode: 'paranoid_downgrade_forbidden' });
});
