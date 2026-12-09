// `tendril page signals|paranoid|access|min-client-version`: change a page admission setting and confirm it.
//
// The page owner's admission extension applies the administrator's change and returns whatever the
// log reads afterwards. The CLI reads the setting back after every change and fails when the page
// did not take it, instead of reporting a change that never happened.
const SETTINGS = {
  signals: { call: 'admission.signalPolicy', field: 'signalPolicy', code: 'signal_policy_unsupported', label: 'signal policy' },
  paranoid: { call: 'admission.paranoid', field: 'paranoid', code: 'paranoid_unsupported', label: 'paranoid mode' },
  access: { call: 'admission.access', field: 'access', code: 'access_unsupported', label: 'page access' },
  'min-client-version': { call: 'admission.minClientVersion', field: 'minClientVersion', code: 'min_client_version_unsupported', label: 'minimum client version' },
};

/**
 * Change one admission setting and confirm it. `call(name, ...input)` runs a page-owner extension.
 * Returns the extension's result with `confirmed: true`, or throws a coded error
 * (`signal_policy_unsupported`, …) when the page still reads the old value. A rejection by the
 * page keeps its own error.
 */
export async function setAdmissionSetting({ setting, slug, value, call }) {
  const spec = SETTINGS[setting];
  if (!spec) throw Error(`Unknown admission setting ${setting}`);
  const requested = setting === 'paranoid'
    ? value === 'on'
    : setting === 'min-client-version' && (value === 'clear' || value === '')
      ? null
      : value;
  const wireArg = setting === 'min-client-version' && requested === null ? 'clear' : requested;
  const result = await call(spec.call, wireArg);
  const current = (await call(spec.call, null))?.[spec.field];
  if (current !== requested) {
    throw Object.assign(Error(`The page did not take the ${spec.label} change (requested ${JSON.stringify(requested)}, the page still reads ${JSON.stringify(current)}).`), {
      code: spec.code, exit: 1, details: { requested, current } });
  }
  return { page: slug, ...result, [spec.field]: current, confirmed: true };
}
