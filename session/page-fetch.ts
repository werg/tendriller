// How a page session asks its host. An answer that never comes must not stop the page: on a phone a
// connection can die with a request on it (it changed networks, or slept), and nothing tells the
// request. A question that may be asked twice is asked again, without giving up the first; one that
// nobody answers fails, so whoever asked can say so and try again.
import { mark } from './timeline.ts';

/** One wait for the page's host, as it goes (`onServiceWait`). It names the step asked for, never what was asked. */
export interface ServiceWait {
  /** The route asked, such as `keys` or `getContent` (`_tendril/log/<step>`). */
  readonly step: string;
  readonly state: 'slow' | 'answered' | 'failed';
  readonly waitedMs: number;
  /** Why it failed: `host_timeout` (nobody answered), `host_unreachable` (no connection), or `http_<status>`. */
  readonly code?: string;
}

const listeners = new Set<(wait: ServiceWait) => void>();

/** Hear of questions to the page's host that take long, that then got their answer, and that got none. */
export function onServiceWait(listener: (wait: ServiceWait) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function tell(wait: ServiceWait): void {
  if (wait.state === 'failed') mark('page-fetch:failed', { step: wait.step, code: wait.code, waitedMs: wait.waitedMs });
  for (const listener of listeners) {
    try { listener(wait); } catch { /* Whoever listens does not change what is asked. */ }
  }
}

/**
 * What may be asked twice: it changes nothing, or (`selfAdmit`, `attest`) the same question has the
 * same outcome. Everything else is sent once, and its sender decides what a missing answer means.
 */
const ASK_AGAIN = new Set([
  'page', 'attest', 'selfAdmit', 'genesisOf', 'boot', 'standing', 'info', 'keys', 'lockboxPresence', 'listLockboxes',
  'fetchLockbox', 'pullAfter', 'getContent', 'holdsContent', 'ice',
]);

/** Timings of a question that may be asked twice, in ms. */
export interface PageFetchTimings {
  /** Silence after which the page says that it waits. */
  readonly slowMs: number;
  /** Silence after which the question is asked once more, for each time it may be. */
  readonly againMs: readonly number[];
  /** Silence after which it failed, once it was asked for the last time. */
  readonly giveUpMs: number;
  /** The pauses before it is asked again after a refusal that may pass (a 5xx, no connection). */
  readonly pauseMs: readonly number[];
}

export const PAGE_FETCH_TIMINGS: PageFetchTimings = Object.freeze({ slowMs: 4_000, againMs: [6_000, 10_000], giveUpMs: 20_000, pauseMs: [300, 1_200] });

export interface PageFetchOptions {
  readonly fetch: typeof fetch;
  /** The session's: once it aborts, nothing is asked any more. */
  readonly signal?: AbortSignal | undefined;
  readonly timings?: Partial<PageFetchTimings>;
}

const stepOf = (input: string | URL | Request): string | null => {
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  return /\/_tendril\/(?:account\/)?(?:log|peers)\/([A-Za-z-]+)(?:[?#]|$)/u.exec(href)?.[1] ?? null;
};

const mayPass = (status: number): boolean => status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 530);
const offline = (): boolean => typeof navigator !== 'undefined' && navigator.onLine === false;

/** `response` with its body read; `heard` is called for each part that came. */
async function whole(response: Response, heard: () => void): Promise<Response> {
  if (response.body === null) return response;
  const parts: Uint8Array<ArrayBuffer>[] = [];
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    heard();
    parts.push(value as Uint8Array<ArrayBuffer>);
  }
  const bare = response.status === 204 || response.status === 205 || response.status === 304;
  return new Response(bare ? null : new Blob(parts), { status: response.status, statusText: response.statusText, headers: response.headers });
}

/**
 * `fetch` as a page session uses it. Both the caller's signal and the session's end a request.
 * A question that may be asked twice (`ASK_AGAIN`) is asked again when nothing is heard for a while
 * or when the host says it is busy; the first full answer counts. With no answer at all it throws
 * `host_timeout`, which `openBrowserOwner` takes as a passing fault.
 */
export function createPageFetch({ fetch: doFetch, signal: session, timings }: PageFetchOptions): typeof fetch {
  const { slowMs, againMs, giveUpMs, pauseMs } = { ...PAGE_FETCH_TIMINGS, ...timings };
  return (input, init = {}) => {
    const step = stepOf(input);
    const given = [init.signal, session].filter((s): s is AbortSignal => Boolean(s));
    const ends = given.length > 1 ? AbortSignal.any(given) : given[0];
    if (step === null || !ASK_AGAIN.has(step)) return doFetch(input, { ...init, ...(ends ? { signal: ends } : {}) });
    return new Promise<Response>((resolve, reject) => {
      const begun = Date.now(), requests = new Set<AbortController>();
      let asked = 0, slow = false, settled = false, final = false;
      let quiet: ReturnType<typeof setTimeout> | undefined, notice: ReturnType<typeof setTimeout> | undefined, pause: ReturnType<typeof setTimeout> | undefined;
      const settle = (end: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(quiet); clearTimeout(notice); clearTimeout(pause);
        ends?.removeEventListener('abort', ended);
        for (const request of requests) request.abort();
        end();
      };
      const ended = (): void => settle(() => reject(ends?.reason ?? new DOMException('The operation was aborted.', 'AbortError')));
      const failed = (code: string, end: () => void): void => settle(() => { tell({ step, state: 'failed', waitedMs: Date.now() - begun, code }); end(); });
      const answered = (response: Response): void => settle(() => {
        if (slow) tell({ step, state: 'answered', waitedMs: Date.now() - begun });
        resolve(response);
      });
      const sayAfter = (): void => {
        clearTimeout(notice);
        notice = setTimeout(() => { slow = true; tell({ step, state: 'slow', waitedMs: Date.now() - begun }); }, slowMs);
      };
      const heard = (): void => {
        clearTimeout(quiet);
        const last = asked > againMs.length;
        quiet = setTimeout(() => {
          if (!last) return ask();
          failed('host_timeout', () => reject(Object.assign(Error('The page service did not answer. Check the connection and try again.'), { code: 'host_timeout', step, transient: true })));
        }, last ? giveUpMs : againMs[asked - 1]);
        if (!slow) sayAfter();
      };
      /** The host refused for good: its answer counts, without its words if they do not come. */
      const finish = async (refusal: Response, from: AbortController): Promise<void> => {
        final = true;
        clearTimeout(pause);
        for (const request of requests) if (request !== from) request.abort();
        const wordless = (): void => answered(new Response(null, { status: refusal.status, statusText: refusal.statusText, headers: refusal.headers }));
        const wait = (): void => { clearTimeout(quiet); quiet = setTimeout(wordless, giveUpMs); };
        wait();
        try { answered(await whole(refusal, wait)); } catch { wordless(); }
      };
      const ask = (): void => {
        if (settled || final) return;
        const request = new AbortController(), turn = asked++;
        requests.add(request);
        heard();
        const refused = (code: string, end: () => void): void => {
          requests.delete(request);
          if (settled || final || requests.size > 0) return;
          // Without a connection an open goes on from what this device holds: it is not kept waiting
          if (turn >= pauseMs.length || asked > againMs.length || (code === 'host_unreachable' && offline())) return failed(code, end);
          clearTimeout(quiet);
          pause = setTimeout(ask, pauseMs[turn]);
        };
        void (async () => {
          // Again past the HTTP cache: a browser holds a second request for an address back until the first has its answer
          const began = await doFetch(input, { ...init, ...(turn > 0 ? { cache: 'no-store' as const } : {}), signal: request.signal });
          if (settled) return;
          // One that says when to come back is the caller's to follow
          const passes = mayPass(began.status) && !began.headers.has('Retry-After');
          // What the host says for good is not asked again, however long its words take
          if (!began.ok && !passes) return finish(began, request);
          const response = await whole(began, heard);
          if (passes) refused(`http_${response.status}`, () => resolve(response));
          else answered(response);
        })().catch(error => { if (!settled) refused('host_unreachable', () => reject(error)); });
      };
      if (ends?.aborted) return ended();
      ends?.addEventListener('abort', ended, { once: true });
      ask();
    });
  };
}
