// What a page says while it opens. Each step on the way in may take long, fail or get no answer:
// the person then reads what is slow or what failed, in plain words, with a way to go on, and the
// failure is kept with the page's errors (`tendril page errors`). No message shows what a host or an
// error said beyond a short code: that text could hold an address, a key or somebody's name.
import type { ServiceWait } from '@tendriller/core/browser-owner';

/** What the card shows. `action` is a button under the text. */
export interface OpeningCard {
  readonly heading: string;
  readonly detail: string;
  /** What is slow or failed, under the detail. */
  readonly trouble?: string;
  readonly action?: { readonly label: string; run(): void };
  /** The way in ended: this stays. */
  readonly final?: true;
}

export interface OpeningWatchOptions {
  show(card: OpeningCard): void;
  /** Keep a failure where the page's makers read it. */
  report(error: Error & { code: string }, context: string): void;
  /** What the button does (default: load the page again). */
  again?: () => void;
  /** After how long a step is said to take long, and when that is kept as an error, in ms. */
  readonly slowMs?: number;
  readonly stuckMs?: number;
}

export interface OpeningWatch {
  /** The page is at `name` now. A step that waits for a person (`waits`) may take any time. */
  step(name: string, heading: string, detail: string, options?: { readonly waits?: boolean }): void;
  /** The Worker's word on how the page's host answers. */
  service(wait: ServiceWait): void;
  /** Something on the way in went wrong and is tried again by itself. */
  trouble(error: unknown): void;
  /** The page's session failed and starts over: what the old one still asked gets no answer any more. */
  restarted(error: unknown): void;
  /** The way in ends here, unless the person tries again. */
  failed(error: unknown): void;
  /** The page is open, or left: nothing is shown any more. */
  done(): void;
}

/** What each question to the page's host is for. */
const ASKED: Readonly<Record<string, string>> = {
  page: 'finding this page',
  attest: 'checking your sign-in',
  selfAdmit: 'letting this device in',
  genesisOf: 'finding this page’s data',
  boot: 'reading this page’s data',
  standing: 'checking this device’s access',
  keys: 'checking who wrote this page',
  lockboxPresence: 'sharing this page’s keys',
  listLockboxes: 'getting this page’s keys',
  fetchLockbox: 'getting this page’s keys',
  pullAfter: 'reading the latest changes',
  getContent: 'downloading the app',
  holdsContent: 'saving this page’s data',
};

/**
 * A code made of words (`host_timeout`, `QuotaExceededError`, `http_503`). A key, a token or an id
 * is none, whoever put it there: its letters and digits mix, or it has no end of a word.
 */
const isCode = (text: string): boolean => text.length <= 64
  && /^[A-Za-z]/u.test(text)
  && text.split(/[_-]/u).every(word => /^(?:[A-Z]{1,24}|[a-z]{1,24}|(?:[A-Z][a-z]{1,15}){1,5}|[0-9]{1,3})$/u.test(word));

/** A short code that is safe to show and to keep, or null. */
export function codeOfFailure(error: unknown): string | null {
  const { code, message, name } = (typeof error === 'object' && error !== null ? error : { message: error }) as { code?: unknown; message?: unknown; name?: unknown };
  for (const candidate of [code, /^([A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+)(?::|$)/u.exec(String(message ?? ''))?.[1], name]) {
    if (typeof candidate === 'string' && candidate !== 'Error' && isCode(candidate)) return candidate;
  }
  return null;
}

/** What went wrong, in plain words. */
export function failureWords(error: unknown): string {
  const code = codeOfFailure(error) ?? '';
  if (code === 'host_timeout' || code === 'LOG_SERVICE_TIMEOUT') return 'The page service did not answer.';
  if (code === 'host_unreachable' || code === 'TypeError' || code === 'NetworkError') return 'This device could not reach the page service. Check your connection.';
  if (code === 'host_unavailable' || code === 'LOG_SERVICE_UNREACHABLE' || /^http_5/u.test(code)) return 'The page service is busy or had a fault.';
  if (code === 'rate_limited' || code === 'LOG_SERVICE_RATE_LIMITED') return 'This device asked the page service too often. Wait a minute.';
  if (code === 'session_expired' || code === 'browser_account_required' || code === 'unauthorized') return 'Your sign-in ended. Load the page again to sign in.';
  if (code === 'session_closed') return 'This page’s connection to your saved data ended.';
  if (code === 'PAGE_LOG_MISSING') return 'This page is not set up yet. Its owner has to open it once first.';
  if (code === 'WORKER_LOAD_FAILED') return 'A part of this page did not load. Check your connection.';
  if (code === 'BOOT_TIMEOUT' || code === 'CONNECT_TIMEOUT') return 'This browser took too long to start the page.';
  if (code === 'QuotaExceededError') return 'This device has no storage left for the page.';
  if (/^private_content_(?:missing|mismatch)$/u.test(code)) return 'A file of this page did not arrive whole.';
  if (/CONTENT_KEY_MISSING/u.test(code)) return 'This device does not have the key for this version of the page yet.';
  return code ? `Something went wrong (${code}).` : 'Something went wrong.';
}

const SLOW_MS = 12_000, STUCK_MS = 45_000;

export function createOpeningWatch({ show, report, again = () => location.reload(), slowMs = SLOW_MS, stuckMs = STUCK_MS }: OpeningWatchOptions): OpeningWatch {
  let at: { readonly name: string; readonly heading: string; readonly detail: string } | null = null;
  /** What is wrong with the step itself, and with the host's answers: an answer ends only the second. */
  let own: string | null = null, hosts: string | null = null, ended = false;
  let slow: ReturnType<typeof setTimeout> | undefined, stuck: ReturnType<typeof setTimeout> | undefined;
  /** The questions the host has not answered yet, by what they are for. */
  const waiting = new Set<string>();
  const kept = new Set<string>();
  const action = { label: 'Try again', run: () => again() };
  const stop = (): void => { clearTimeout(slow); clearTimeout(stuck); };
  const keep = (code: string, message: string): void => {
    const context = `opening:${at?.name ?? 'start'}`;
    if (kept.has(context + code)) return;
    kept.add(context + code);
    try { report(Object.assign(new Error(message), { code }), context); } catch { /* A page that cannot keep it still says it. */ }
  };
  const draw = (): void => {
    const trouble = own ?? hosts;
    if (at && !ended) show({ heading: at.heading, detail: at.detail, ...(trouble ? { trouble, action } : {}) });
  };
  const say = (words: string): void => { if (words !== own) { own = words; draw(); } };
  const sayOfHost = (words: string | null): void => { if (words !== hosts) { hosts = words; draw(); } };
  const troubled = (error: unknown): void => {
    const code = codeOfFailure(error) ?? '', words = failureWords(error);
    // A missing answer is the host's trouble: it ends with the next answer
    (/^(?:host_|http_|LOG_SERVICE_)/u.test(code) ? sayOfHost : say)(`${words} The page goes on trying.`);
    keep(code || 'opening_trouble', words);
  };
  return {
    step(name, heading, detail, { waits = false } = {}) {
      if (ended) return;
      const moved = at?.name !== name;
      if (!moved && at?.heading === heading && at.detail === detail) return;
      at = { name, heading, detail };
      if (moved) {
        stop();
        own = null;
        if (waiting.size === 0) hosts = null;
        if (!waits) {
          slow = setTimeout(() => { if (!own && !hosts) say('This takes longer than usual. The page goes on trying.'); }, slowMs);
          stuck = setTimeout(() => {
            say('This step has not finished. You can wait, or load the page again.');
            keep('opening_stalled', `Opening the page did not get past “${name}” in ${Math.round(stuckMs / 1000)} s`);
          }, stuckMs);
        }
      }
      draw();
    },
    service(wait) {
      if (ended) return;
      const what = ASKED[wait.step];
      if (wait.state === 'answered') {
        waiting.delete(wait.step);
        if (waiting.size === 0) sayOfHost(null);
        return;
      }
      waiting.add(wait.step);
      if (wait.state === 'slow') return sayOfHost(`The page service is slow to answer${what ? ` (${what})` : ''}. Asking again…`);
      const words = failureWords({ code: wait.code });
      sayOfHost(`${words} It was asked for: ${what ?? 'this page'}. The page goes on trying.`);
      keep(codeOfFailure({ code: wait.code }) ?? 'host_unavailable', `${words} (${wait.step}, ${Math.round(wait.waitedMs / 1000)} s)`);
    },
    trouble(error) {
      if (!ended) troubled(error);
    },
    restarted(error) {
      if (ended) return;
      waiting.clear();
      hosts = null;
      troubled(error);
    },
    failed(error) {
      if (ended) return;
      stop();
      const words = failureWords(error);
      keep(codeOfFailure(error) ?? 'opening_failed', words);
      ended = true;
      show({ heading: 'This page could not open', detail: words, action, final: true });
    },
    done() { ended = true; stop(); },
  };
}
