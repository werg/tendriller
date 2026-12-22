// `tendril page paranoid|access`: change a page admission setting and confirm it.
//
// The page owner's admission extension applies the administrator's change and returns whatever the
// log reads afterwards. The CLI reads the setting back after every change and fails when the page
// did not take it, instead of reporting a change that never happened.
const SETTINGS = {
  paranoid: { call: 'admission.paranoid', field: 'paranoid', code: 'paranoid_unsupported', label: 'paranoid mode' },
  access: { call: 'admission.access', field: 'access', code: 'access_unsupported', label: 'page access' },
};

/**
 * Change one admission setting and confirm it. `call(name, ...input)` runs a page-owner extension.
 * Returns the extension's result with `confirmed: true`, or throws a coded error
 * (`paranoid_unsupported`, …) when the page still reads the old value. A rejection by the
 * page keeps its own error.
 */
/**
 * @param {{ setting: keyof typeof SETTINGS, slug: string, value: string,
 *   call: (name: string, ...input: unknown[]) => Promise<Record<string, unknown> | null | undefined> }} change
 * @returns {Promise<Record<string, unknown>>}
 */
export async function setAdmissionSetting({ setting, slug, value, call }) {
  const spec = SETTINGS[setting];
  if (!spec) throw Error(`Unknown admission setting ${setting}`);
  const requested = setting === 'paranoid' ? value === 'on' : value;
  const result = await call(spec.call, requested);
  const current = (await call(spec.call, null))?.[spec.field];
  if (current !== requested) {
    throw Object.assign(Error(`The page did not take the ${spec.label} change (requested ${JSON.stringify(requested)}, the page still reads ${JSON.stringify(current)}).`), {
      code: spec.code, exit: 1, details: { requested, current } });
  }
  return { page: slug, ...result, [spec.field]: current, confirmed: true };
}
