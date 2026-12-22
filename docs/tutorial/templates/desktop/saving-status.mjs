// A shared window's input counts as saved as soon as this device holds it; the shared log confirms
// it in the background and nothing waits for that. The title bar says nothing while confirmation is
// quick, and a quiet "Saving…" only once it takes noticeably long (SLOW_CONFIRM_MS). A failure is not
// this indicator's to show: the window's status pill says what went wrong (deliveryProblem).

export const SLOW_CONFIRM_MS = 1500;

/** `onChange(shown)` runs when "Saving…" should appear or go; `update(confirming)` reports each status. */
/**
 * @param {(shown: boolean) => unknown} onChange
 * @param {{ delayMs?: number, setTimer?: (run: () => void, ms: number) => number | ReturnType<typeof setTimeout>, clearTimer?: (timer: number | ReturnType<typeof setTimeout>) => void }} [options]
 */
export function slowConfirmation(onChange, { delayMs = SLOW_CONFIRM_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  /** @type {number | ReturnType<typeof setTimeout> | null} */
  let timer = null;
  let shown = false;
  const show = (/** @type {boolean} */ next) => { if (shown !== next) { shown = next; onChange(next); } };
  const cancel = () => { if (timer !== null) { clearTimer(timer); timer = null; } };
  return {
    update(/** @type {unknown} */ confirming) {
      if (!confirming) { cancel(); show(false); return; }
      if (shown || timer !== null) return;
      timer = setTimer(() => { timer = null; show(true); }, delayMs);
    },
    get shown() { return shown; },
    dispose() { cancel(); },
  };
}

/** Plain words for a status pill whose input could not be confirmed, else null (the pill's own text stands). */
export function deliveryProblem(/** @type {Partial<import('./process-views.mjs').ControllerStatus & { awaitingConfirmation: boolean }> | null | undefined} */ st) {
  if (!st) return null;
  if (st.receiptUnknown) return { text: 'Not saved yet · Retry', title: 'This input may not have reached the Shared VM. Click to send it again; it is never applied twice.' };
  return null;
}
