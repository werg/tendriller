// `tendril page paranoid|access`: change a page admission setting and confirm it.
//
// The page owner's admission extension applies the administrator's change and returns whatever the
// log reads afterwards. The CLI reads the setting back after every change and fails when the page
// did not take it, instead of reporting a change that never happened.
const SETTINGS = {
  paranoid: { call: 'admission.paranoid', field: 'paranoid', code: 'paranoid_unsupported', label: 'paranoid mode' },
  access: { call: 'admission.access', field: 'access', code: 'access_unsupported', label: 'page access' },
} as const;

export type AdmissionSetting = keyof typeof SETTINGS;
export type AdmissionCall = (name: string, ...input: unknown[]) => Promise<Record<string, unknown> | null | undefined>;

/**
 * What a page that asks for approval of each device lacks to let its owner back in once every
 * approved device and agent is gone. The code is made on the owner's own device, never here: it is theirs alone.
 */
function noWayBack(result: Record<string, unknown>): { warning?: string } {
  const state = result.state as { recoveryCode?: unknown; recovery?: unknown } | undefined;
  if (!state || state.recoveryCode === 'set' || state.recoveryCode === 'used' || state.recovery) return {};
  return { warning: 'If every approved device and agent is gone, nobody gets back into this page, not even the service: it has no recovery code and no trusted contacts. The owner makes a recovery code on the page under Devices and access, Security.' };
}

/**
 * Change one admission setting and confirm it. `call(name, ...input)` runs a page-owner extension.
 * Returns the extension's result with `confirmed: true`, or throws a coded error
 * (`paranoid_unsupported`, …) when the page still reads the old value. A rejection by the
 * page keeps its own error.
 */
export async function setAdmissionSetting({
  setting,
  slug,
  value,
  call,
}: {
  setting: AdmissionSetting;
  slug: string;
  value: string;
  call: AdmissionCall;
}): Promise<Record<string, unknown>> {
  const spec = SETTINGS[setting];
  if (!spec) throw Error(`Unknown admission setting ${setting}`);
  const requested = setting === 'paranoid' ? value === 'on' : value;
  const result = await call(spec.call, requested);
  const current = (await call(spec.call, null))?.[spec.field];
  if (current !== requested) {
    throw Object.assign(
      Error(`The page did not take the ${spec.label} change (requested ${JSON.stringify(requested)}, the page still reads ${JSON.stringify(current)}).`),
      { code: spec.code, exit: 1, details: { requested, current } },
    );
  }
  return {
    page: slug,
    ...result,
    [spec.field]: current,
    confirmed: true,
    ...(setting === 'paranoid' && current === true ? noWayBack(result ?? {}) : {}),
  };
}
