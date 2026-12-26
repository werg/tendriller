// A shared window's input counts as saved as soon as this device holds it; the shared log confirms
// it in the background and nothing waits for that. The title bar says nothing while confirmation is
// quick, and a quiet "Saving…" only once it takes noticeably long (SLOW_CONFIRM_MS). A failure is not
// this indicator's to show: the window's status pill says what went wrong (deliveryProblem).
import type { ControllerStatus } from './process-views.ts';

export const SLOW_CONFIRM_MS = 1500;

export type SlowConfirmationTimer = number | ReturnType<typeof setTimeout>;

export interface SlowConfirmationOptions {
  delayMs?: number;
  setTimer?: (run: () => void, ms: number) => SlowConfirmationTimer;
  clearTimer?: (timer: SlowConfirmationTimer) => void;
}

/** `onChange(shown)` runs when "Saving…" should appear or go; `update(confirming)` reports each status. */
export function slowConfirmation(
  onChange: (shown: boolean) => unknown,
  { delayMs = SLOW_CONFIRM_MS, setTimer = setTimeout, clearTimer = clearTimeout }: SlowConfirmationOptions = {},
) {
  let timer: SlowConfirmationTimer | null = null;
  let shown = false;
  const show = (next: boolean) => { if (shown !== next) { shown = next; onChange(next); } };
  const cancel = () => { if (timer !== null) { clearTimer(timer); timer = null; } };
  return {
    update(confirming: unknown) {
      if (!confirming) { cancel(); show(false); return; }
      if (shown || timer !== null) return;
      timer = setTimer(() => { timer = null; show(true); }, delayMs);
    },
    get shown() { return shown; },
    dispose() { cancel(); },
  };
}

/** Plain words for a status pill whose input could not be confirmed, else null (the pill's own text stands). */
export function deliveryProblem(st: Partial<ControllerStatus & { awaitingConfirmation: boolean }> | null | undefined) {
  if (!st) return null;
  if (st.receiptUnknown) return { text: 'Not saved yet · Retry', title: 'This input may not have reached the Shared VM. Click to send it again; it is never applied twice.' };
  return null;
}
