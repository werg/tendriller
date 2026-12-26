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
}

/** A reply from the cloud route, as far as it is read. */
export interface CloudReply {
  requestId?: unknown;
  answer?: unknown;
  file?: { name?: unknown; content?: unknown };
  code?: string;
  error?: string | { code?: string };
}

function answerOf(raw: CloudReply | null | undefined, requestId: string): CloudAnswer {
  if (raw?.requestId !== requestId || typeof raw.answer !== 'string') throw Error('Expected a reply to this request.');
  return { answer: raw.answer, ...(raw.file ? { file: { name: raw.file.name, content: raw.file.content } } : {}) };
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

export interface CloudRequest {
  text: string;
  requestId: string;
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
  async function request(target: 'cloud', { text, requestId }: CloudRequest): Promise<CloudAnswer> {
    if (!requestKey.test(requestId) || !new RegExp(`^@${target}\\s`, 'u').test(text))
      throw Error('Address the agent at the start of your message.');
    if (!cloud || !cloudURL || target !== 'cloud') throw Error(reasons[reason ?? ''] ?? 'Cloud agent unavailable.');
    let res: Response;
    try {
      res = await fetcher(cloudURL, {
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId, text }),
        signal: AbortSignal.timeout(75000),
      });
    } catch {
      // A lost response may have already spent the allowance. Only read the original result.
      const lookup = new URL(cloudURL);
      lookup.searchParams.set('requestId', requestId);
      res = await fetcher(lookup, {
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
    }
    const result = (await res.json()) as CloudReply;
    if (!res.ok)
      throw Error(
        reasons[String(result.code ?? (typeof result.error === 'object' ? result.error?.code ?? result.error : result.error))] ?? 'The cloud agent could not respond.',
      );
    return answerOf(result, requestId);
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
