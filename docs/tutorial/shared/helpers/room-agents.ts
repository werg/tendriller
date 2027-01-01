import type { PageSession } from '@tendriller/core/page-session';
import type { BootFetch } from './boot-fetch.ts';
import { pageApiBase } from './page-api.ts';

// The cloud agent a person reaches from a room's browser tab: @cloud (the page's Workers AI).
// Relayed via `window.tendril.chat.configure({ relays })`: the asking person posts the answer to
// the room's conversation as a relay, so it is never presented as the agent's own signature.
// For coding agents (Claude Code, Codex, Antigravity, Cursor), connect directly via remote HTTP
// MCP (`<pageUrl>_tendril/mcp` or `<pageUrl>_tendril/mcp?scope=chat`) or `tendril mcp-stdio`.

// Only an answer of this shape crosses back; never interpret returned JSON as commands.
const requestKey = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

export interface CloudAnswer {
  answer: string;
  file?: { name: unknown; content: unknown };
  interrupted?: boolean;
}

/** A reply from the cloud route, as far as it is read. */
export interface CloudReply {
  requestId?: unknown;
  reply?: unknown;
  file?: { name?: unknown; content?: unknown };
  code?: string;
  error?: string | { code?: string };
}

function answerOf(raw: CloudReply | null | undefined, requestId: string): CloudAnswer {
  const answer = typeof raw?.reply === 'string' ? raw.reply : null;
  if ((raw?.requestId !== undefined && raw.requestId !== requestId) || answer === null) {
    throw Error('Expected a reply to this request.');
  }
  return { answer, ...(raw?.file ? { file: { name: raw.file.name, content: raw.file.content } } : {}) };
}

const reasons: Readonly<Record<string, string>> = {
  disabled: 'The page operator has not enabled Workers AI here.',
  public_page_required: 'Cloud requests require an enabled public page.',
  participant_required: 'Sign in to ask the cloud agent.',
  premium_required: 'Workers AI requires a premium plan.',
  request_pending: 'This request is already in progress.',
  quota_exceeded: 'The agent has reached its daily or concurrent request limit.',
  provider_failed: 'Workers AI could not finish this request.',
};

export interface CloudStreamEvent {
  readonly type: 'start' | 'delta' | 'thinking' | 'tool' | 'done' | 'interrupted' | 'error';
  readonly delta?: string;
  readonly text?: string;
  readonly tool?: string;
  readonly status?: string;
}

export interface CloudRequest {
  text: string;
  requestId: string;
  /** Request SSE streaming (defaults to true). */
  stream?: boolean;
  /** Optional AbortSignal to cancel generation on user speech barge-in or Stop. */
  signal?: AbortSignal;
  /** Optional streaming event callback. */
  onEvent?: (event: CloudStreamEvent) => void;
}

/** The relays `chat.configure` takes. */
export interface RoomRelays {
  cloud: { request: (input: CloudRequest) => Promise<CloudAnswer> } | null;
  local: null;
}

export interface RoomAgentsOptions {
  configuration?: Parameters<typeof pageApiBase>[0] | null;
  fetcher?: BootFetch;
  onChange?: (relays: RoomRelays) => unknown;
}

/** The streamed answer, or null when the stream ended or broke off before the agent said it was done. */
async function consumeSseCloudReply(
  res: Response,
  requestId: string,
  onEvent?: (event: CloudStreamEvent) => void,
  signal?: AbortSignal,
): Promise<CloudAnswer | null> {
  const reader = res.body?.getReader();
  if (!reader) return null;
  const dec = new TextDecoder();
  let buf = '';
  let currentEvent = 'message';
  let fullText = '';
  let donePayload: CloudReply | null = null;
  let interrupted = false;
  try {
    for (;;) {
      if (signal?.aborted) {
        void reader.cancel().catch(() => {});
        return { answer: fullText, interrupted: true };
      }
      const chunk = await reader.read().catch((err: unknown) => {
        if (signal?.aborted) throw err;
        return null;
      });
      if (!chunk || chunk.done) break;
      const { value } = chunk;
      buf += dec.decode(value, { stream: true });
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl).trimEnd();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
        if (!line) { currentEvent = 'message'; continue; }
        if (line.startsWith('event:')) { currentEvent = line.slice(6).trim(); continue; }
        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (!raw) continue;
        let parsed: Record<string, unknown>;
        try { parsed = JSON.parse(raw) as Record<string, unknown>; } catch { continue; }
        if (currentEvent === 'delta') {
          const delta = typeof parsed.delta === 'string' ? parsed.delta : '';
          // `text` is the whole reply so far: a turn that starts a new message replaces what was shown.
          fullText = typeof parsed.text === 'string' ? parsed.text : fullText + delta;
          onEvent?.({ type: 'delta', delta, text: fullText });
        } else if (currentEvent === 'thinking') {
          onEvent?.({ type: 'thinking', delta: typeof parsed.delta === 'string' ? parsed.delta : undefined, text: typeof parsed.text === 'string' ? parsed.text : undefined });
        } else if (currentEvent === 'tool') {
          onEvent?.({ type: 'tool', tool: typeof parsed.tool === 'string' ? parsed.tool : undefined, status: typeof parsed.status === 'string' ? parsed.status : undefined });
        } else if (currentEvent === 'start') {
          onEvent?.({ type: 'start' });
        } else if (currentEvent === 'done') {
          donePayload = parsed as CloudReply;
          const finalText = typeof parsed.reply === 'string' ? parsed.reply : fullText;
          if (finalText) fullText = finalText;
          onEvent?.({ type: 'done', text: fullText });
        } else if (currentEvent === 'interrupted') {
          interrupted = true;
          if (typeof parsed.text === 'string' && parsed.text) fullText = parsed.text;
          onEvent?.({ type: 'interrupted', text: fullText });
        } else if (currentEvent === 'error') {
          const code = typeof parsed.code === 'string' ? parsed.code : '';
          const msg = reasons[code] ?? (typeof parsed.message === 'string' && parsed.message ? parsed.message : 'The cloud agent could not respond.');
          onEvent?.({ type: 'error' });
          throw Error(msg);
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (interrupted) return { answer: fullText, interrupted: true };
  return donePayload ? answerOf(donePayload, requestId) : null;
}

export function roomAgents({
  configuration,
  fetcher = globalThis.fetch,
  onChange = () => {},
}: RoomAgentsOptions = {}) {
  const cloudURL = configuration ? new URL('_tendril/agents/cloud', pageApiBase(configuration)) : null;
  let cloud = false;
  let reason: string | null | undefined = 'disabled';
  let probe: Promise<void> | null = null;
  let allowance = 0;
  const relays = (): RoomRelays => ({
    cloud: cloud ? { request: (input: CloudRequest) => request('cloud', input) } : null,
    local: null,
  });
  const change = () => onChange(relays());
  async function checkCloud(): Promise<void> {
    if (!cloudURL || cloudURL.origin !== globalThis.location?.origin) return;
    if (probe) return probe;
    probe = (async () => {
      try {
        const res = await fetcher(cloudURL, {
          cache: 'no-store',
          credentials: 'same-origin',
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        });
        const info = (await res.json()) as { available?: unknown; reason?: string; accountDailyLimit?: number };
        cloud = res.ok && info.available === true;
        reason = info.reason;
        allowance = info.accountDailyLimit as number;
      } catch {
        cloud = false;
        reason = null;
      } finally {
        change();
      }
    })();
    try {
      await probe;
    } finally {
      probe = null;
    }
  }
  async function request(target: 'cloud', { text, requestId, stream = true, signal, onEvent }: CloudRequest): Promise<CloudAnswer> {
    if (!requestKey.test(requestId) || !new RegExp(`^@${target}\\s`, 'u').test(text))
      throw Error('Address the agent at the start of your message.');
    if (!cloud || !cloudURL || target !== 'cloud') throw Error(reasons[reason ?? ''] ?? 'Cloud agent unavailable.');
    const combinedSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(90000)])
      : AbortSignal.timeout(75000);
    // A lost response may have already spent the allowance. Only read the original result.
    const original = (): Promise<Response> => {
      const lookup = new URL(cloudURL);
      lookup.searchParams.set('requestId', requestId);
      return fetcher(lookup, {
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
    };
    let res: Response;
    try {
      res = await fetcher(cloudURL, {
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        headers: {
          'content-type': 'application/json',
          ...(stream ? { accept: 'text/event-stream, application/json' } : {}),
        },
        body: JSON.stringify({ requestId, text }),
        signal: combinedSignal,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      res = await original();
    }
    const contentType = res.headers?.get?.('content-type') ?? '';
    if (res.ok && contentType.includes('text/event-stream')) {
      const streamed = await consumeSseCloudReply(res, requestId, onEvent, signal);
      if (streamed) return streamed;
      res = await original();
    }
    const result = (await res.json()) as CloudReply;
    if (!res.ok)
      throw Error(
        reasons[String(result.code ?? (typeof result.error === 'object' ? result.error?.code ?? result.error : result.error))] ?? 'The cloud agent could not respond.',
      );
    const ans = answerOf(result, requestId);
    if (onEvent && ans.answer) {
      onEvent({ type: 'delta', delta: ans.answer, text: ans.answer });
      onEvent({ type: 'done', text: ans.answer });
    }
    return ans;
  }
  function cloudInfo() {
    return {
      available: cloud,
      description: cloud
        ? 'Use @cloud in the room chat. Only your addressed message goes to Workers AI. You post its answer to the room.' +
          (Number.isInteger(allowance) && allowance > 0
            ? ' Up to ' + allowance + ' requests per account each day, subject to room limits.'
            : '')
        : (reasons[reason ?? ''] ?? 'Cloud agent unavailable.'),
    };
  }
  return {
    relays,
    cloudInfo,
    checkCloud,
    request,
    unavailable: () => reasons[reason ?? ''] ?? 'Cloud agent unavailable.',
  };
}

export interface ReviewedSharedFileOptions {
  session: Pick<PageSession, 'readView'>;
  submit: (writes: { topic: string; command: string; input: { command: string; arguments: Record<string, unknown> } }[]) => unknown;
  canWrite: () => boolean;
  vfsTopic?: string;
}

/**
 * Save a file from the room's conversation to the shared drive as a new file under
 * /shared/proposals/<message>/ (`chat.configure({ saveFile })`). Never overwrites: a retry of the
 * same file is a no-op, a different file at the path is refused. The read set protects the race
 * after the preflight.
 */
export function reviewedSharedFile({ session, submit, canWrite, vfsTopic = 'vfs' }: ReviewedSharedFileOptions) {
  return async ({ name, content, messageId }: { name: string; content: string; messageId: string }) => {
    if (!canWrite()) throw Error('Shared file access is required.');
    const path = `/shared/proposals/${messageId}/${name}`;
    if (!/^\/shared\/proposals\/[0-9a-f-]{36}\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}\.[a-zA-Z0-9]{1,10}$/u.test(path))
      throw Error('Expected a new file with a simple name.');
    async function read(): Promise<{ text?: string } | null | undefined> {
      const view = await session.readView();
      try {
        return (await view.query(vfsTopic, { query: 'readRange', arguments: { path, encoding: 'utf8', length: 10241 } })) as
          | { text?: string }
          | null
          | undefined;
      } finally {
        view.release?.();
      }
    }
    const existing = await read();
    if (existing?.text === content) return { path };
    if (existing != null) throw Error('A different file already exists at this path. Your edits are safe.');
    const args = { path, text: content, mediaType: 'text/plain', basedOnReads: { [path]: null }, expectedVersion: 0, onConflict: 'reject' };
    await submit([{ topic: vfsTopic, command: 'writeFile', input: { command: 'writeFile', arguments: args } }]);
    if ((await read())?.text !== content) throw Error('The saved file changed. Check the latest shared version.');
    return { path };
  };
}
