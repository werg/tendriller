import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setAdmissionSetting } from '../lib/admission-settings.mjs';

// A fake page owner: `admission.*` extensions over a mutable setting, with the old-module behaviours.
const owner = ({ initial, mode }) => {
  const state = { ...initial }, calls = [];
  const call = async (name, ...input) => {
    calls.push([name, ...input]);
    const field = {
      'admission.signalPolicy': 'signalPolicy',
      'admission.paranoid': 'paranoid',
      'admission.minClientVersion': 'minClientVersion',
    }[name];
    const [value] = input;
    if (value !== null && value !== undefined) {
      if (mode === 'rejects') throw Object.assign(Error('refused'), { code: 'ADMISSION_POLICY_REJECTED', rejectionCode: 'unknown_action' });
      if (mode === 'other-rejection') throw Object.assign(Error('refused'), { code: 'ADMISSION_POLICY_REJECTED', rejectionCode: 'paranoid_downgrade_forbidden' });
      const normalized = name === 'admission.minClientVersion' && value === 'clear' ? null : value;
      // `ignores`: the extension answers the requested value but the log never changed.
      if (mode === 'ignores') return { [field]: normalized };
      state[field] = normalized;
    }
    return { [field]: state[field] };
  };
  return { call, calls, state };
};
const common = { slug: 'notes', pinned: () => 'cas:sha256-7fc79f51', standard: async () => 'cas:sha256-9c4ae737' };

test('removed snapshot trust cannot be configured or invoke an owner extension', async () => {
  const { call, calls } = owner({ initial: {} });
  await assert.rejects(setAdmissionSetting({ ...common, setting: 'snapshot-trust', value: 'administrators', call }), /Unknown admission setting/);
  assert.deepEqual(calls, []);
});

test('signals and paranoid are confirmed the same way', async () => {
  const signals = owner({ initial: { signalPolicy: 'writers' }, mode: 'ignores' });
  await assert.rejects(setAdmissionSetting({ ...common, setting: 'signals', value: 'open', call: signals.call }), { code: 'signal_policy_unsupported' });
  const paranoid = owner({ initial: { paranoid: false }, mode: 'ignores' });
  await assert.rejects(setAdmissionSetting({ ...common, setting: 'paranoid', value: 'on', call: paranoid.call }), { code: 'paranoid_unsupported' });
  const ok = owner({ initial: { paranoid: false } });
  assert.deepEqual(await setAdmissionSetting({ ...common, setting: 'paranoid', value: 'on', call: ok.call }), { page: 'notes', paranoid: true, confirmed: true });
  assert.equal(ok.state.paranoid, true);
});

test('any other rejection keeps its own error', async () => {
  const { call } = owner({ initial: { paranoid: true }, mode: 'other-rejection' });
  await assert.rejects(setAdmissionSetting({ ...common, setting: 'paranoid', value: 'off', call }), { code: 'ADMISSION_POLICY_REJECTED', rejectionCode: 'paranoid_downgrade_forbidden' });
});

test('min-client-version confirms SemVer sets, clear, and older-module rejections', async () => {
  const ok = owner({ initial: { minClientVersion: null } });
  assert.deepEqual(await setAdmissionSetting({ ...common, setting: 'min-client-version', value: '0.2.0', call: ok.call }), {
    page: 'notes', minClientVersion: '0.2.0', confirmed: true,
  });
  assert.equal(ok.state.minClientVersion, '0.2.0');
  assert.deepEqual(await setAdmissionSetting({ ...common, setting: 'min-client-version', value: 'clear', call: ok.call }), {
    page: 'notes', minClientVersion: null, confirmed: true,
  });
  assert.equal(ok.state.minClientVersion, null);
  const old = owner({ initial: { minClientVersion: null }, mode: 'rejects' });
  await assert.rejects(setAdmissionSetting({ ...common, setting: 'min-client-version', value: '0.2.0', call: old.call }), {
    code: 'min_client_version_unsupported',
  });
});
