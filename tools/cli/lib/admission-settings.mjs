// `tendril page snapshot-trust|signals|paranoid`: set a `$admission` setting and confirm it.
//
// The page owner's admission extension submits the administrator action and returns whatever the
// log reads afterwards. A page created with an older kit pins an older `chronolog/admission`
// module: it rejects the action (`unknown_action`) or ignores it, and the extension still returns
// normally. The CLI therefore reads the setting back after every change and fails when the page
// did not take it, instead of reporting a change that never happened.
const SETTINGS = {
  'snapshot-trust': { call: 'admission.snapshotTrust', field: 'snapshotTrust', code: 'snapshot_trust_unsupported', label: 'snapshot trust', action: 'setSnapshotTrust' },
  signals: { call: 'admission.signalPolicy', field: 'signalPolicy', code: 'signal_policy_unsupported', label: 'signal policy', action: 'setSignalPolicy' },
  paranoid: { call: 'admission.paranoid', field: 'paranoid', code: 'paranoid_unsupported', label: 'paranoid mode', action: 'setMode paranoid' },
  'min-client-version': { call: 'admission.minClientVersion', field: 'minClientVersion', code: 'min_client_version_unsupported', label: 'minimum client version', action: 'setMinClientVersion' },
};
const MODULE = 'chronolog/admission';

/** The `cas:sha256-…` ref of the installed kit's standard admission module, or null when unavailable. */
export async function standardAdmissionRef() {
  try {
    const [{ STANDARD_MODULE_SOURCES }, { computeCasHash }] = await Promise.all([import('@chronolog/peer-session'), import('@chronolog/peer-session/kernel')]);
    const source = STANDARD_MODULE_SOURCES?.[MODULE];
    return typeof source === 'string' ? `cas:sha256-${computeCasHash(new TextEncoder().encode(source), [])}` : null;
  } catch { return null; }
}

function unsupported(setting, slug, { requested, current, rejectionCode, pinned, standard }) {
  const spec = SETTINGS[setting];
  const target = standard ?? '<the standard module ref>';
  const hint = `Re-pin the page's ${MODULE} import to the installed kit's standard module with one administrator-signed $reducers update, `
    + `then run this command again: tendril --page ${slug} reducers set '{"imports":{"${MODULE}":"${target}"}}'. `
    + 'Earlier $admission ops keep the outcome they had; only later ops use the new module.';
  return Object.assign(Error(`The page did not take the ${spec.label} change (requested ${JSON.stringify(requested)}, the page still reads ${JSON.stringify(current)}`
    + `${rejectionCode ? `; rejected: ${rejectionCode}` : ''}). Its pinned ${MODULE} module predates the ${spec.label} setting (${spec.action}), so it rejects or ignores the action.`), {
    code: spec.code, exit: 1, hint,
    details: { requested, current, ...(rejectionCode ? { rejectionCode } : {}), admissionModule: { pinned: pinned ?? null, current: standard ?? null } } });
}

/**
 * Change one `$admission` setting and confirm it. `call(name, ...input)` runs a page-owner
 * extension; `pinned()` reads the page's pinned admission module ref. Returns the extension's
 * result with `confirmed: true`, or throws a coded error (`snapshot_trust_unsupported`, …) when
 * the page rejected the change or still reads the old value.
 */
export async function setAdmissionSetting({ setting, slug, value, call, pinned = () => null, standard = standardAdmissionRef }) {
  const spec = SETTINGS[setting];
  if (!spec) throw Error(`Unknown admission setting ${setting}`);
  const requested = setting === 'paranoid'
    ? value === 'on'
    : setting === 'min-client-version' && (value === 'clear' || value === '')
      ? null
      : value;
  const wireArg = setting === 'min-client-version' && requested === null ? 'clear' : requested;
  let result;
  try { result = await call(spec.call, wireArg); }
  catch (error) {
    // A rejection by the page's reducer arrives with its code; only `unknown_action` means an older module.
    if (error?.rejectionCode !== 'unknown_action') throw error;
    throw unsupported(setting, slug, { requested, current: (await call(spec.call, null))?.[spec.field], rejectionCode: error.rejectionCode, pinned: await pinned(), standard: await standard() });
  }
  const current = (await call(spec.call, null))?.[spec.field];
  if (current !== requested) throw unsupported(setting, slug, { requested, current, pinned: await pinned(), standard: await standard() });
  return { page: slug, ...result, [spec.field]: current, confirmed: true };
}
