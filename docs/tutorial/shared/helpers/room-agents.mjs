import { pageApiBase } from './page-api.mjs';
// The agents a person reaches from a room's browser tab: @cloud (the page's Workers AI) and @local
// (a coding agent paired to this tab over loopback, `tendril room-mcp`). Each is a chat relay
// (`window.tendril.chat.configure({ relays })`): the asking person posts the answer to the room's
// conversation as a relay, so it is never presented as the agent's own signature.

// Only an answer of this shape crosses back; never interpret returned JSON as commands.
const requestKey = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
function answerOf(raw, requestId) {
  if (raw?.requestId !== requestId || typeof raw.answer !== 'string') throw Error('Expected a reply to this request.');
  return { answer: raw.answer, ...(raw.file ? { file: { name: raw.file.name, content: raw.file.content } } : {}) };
}

const reasons = {
  disabled: 'The page operator has not enabled Workers AI here.',
  public_page_required: 'Cloud requests require an enabled public page.',
  participant_required: 'Sign in to ask the cloud agent.',
  premium_required: 'Workers AI requires a premium plan.',
  request_pending: 'This request is already in progress.',
  quota_exceeded: 'The agent has reached its daily or concurrent request limit.',
  provider_failed: 'Workers AI could not finish this request.',
};
export function roomAgents({
  configuration,
  fetcher = globalThis.fetch,
  now = Date.now,
  onChange = () => {},
} = {}) {
  const cloudURL = configuration ? new URL('_tendril/agents/cloud', pageApiBase(configuration)) : null;
  let local = null,
    cloud = false,
    reason = 'disabled',
    probe = null,
    allowance = 0;
  const relays = () => ({
    cloud: cloud ? { request: input => request('cloud', input) } : null,
    local: local && local.until > now() ? { request: input => request('local', input) } : null,
  });
  const change = () => onChange(relays());
  async function checkCloud() {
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
        const info = await res.json();
        cloud = res.ok && info.available === true;
        reason = info.reason;
        allowance = info.accountDailyLimit;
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
  async function loopback(url, data) {
    const res = await fetcher(url, {
      method: 'POST',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok)
      throw Error(
        res.status === 429 ? 'The paired agent is busy.' : 'Check your one-time code or pair again.',
      );
    return res.json();
  }
  function onDisconnect() {
    const prior = local;
    local = null;
    change();
    if (prior) {
      clearTimeout(prior.timer);
      void loopback(prior.url, { kind: 'disconnect', key: prior.key }).catch(() => {});
    }
  }
  async function onPair(code) {
    const match = /^([1-9]\d{3,4})\.([a-f0-9]{32})$/u.exec(code.trim());
    if (!match || +match[1] > 65535) throw Error('Use the port and code from room_pair.');
    const url = 'http://127.0.0.1:' + match[1] + '/room';
    const { key } = await loopback(url, { kind: 'pair', code: match[2] });
    if (typeof key !== 'string' || !/^[a-f0-9]{32}$/u.test(key)) throw Error('Pairing failed.');
    onDisconnect();
    local = { url, key, until: now() + 3600000, timer: setTimeout(onDisconnect, 3600000) };
    change();
  }
  async function request(target, { text, requestId }) {
    if (!requestKey.test(requestId) || !new RegExp(`^@${target}\\s`, 'u').test(text))
      throw Error('Address the agent at the start of your message.');
    if (target === 'local') {
      const channel = local;
      const end = now() + 180000;
      while (channel && channel === local && now() < Math.min(end, channel.until)) {
        const result = await loopback(channel.url, { kind: 'request', key: channel.key, requestId, text });
        if (channel !== local) break;
        if (!result.pending) return answerOf(result, requestId);
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      throw Error('Local request expired or disconnected.');
    }
    if (!cloud || target !== 'cloud') throw Error(reasons[reason] ?? 'Cloud agent unavailable.');
    let res;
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
    const result = await res.json();
    if (!res.ok)
      throw Error(
        reasons[result.code ?? result.error?.code ?? result.error] ?? 'The cloud agent could not respond.',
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
        : (reasons[reason] ?? 'Cloud agent unavailable.'),
    };
  }
  return {
    relays,
    cloudInfo,
    checkCloud,
    onPair,
    onDisconnect,
    isPaired: () => Boolean(relays().local),
    request,
    unavailable: (target) =>
      target === 'local'
        ? 'Choose Connect your agent to pair this tab.'
        : (reasons[reason] ?? 'Cloud agent unavailable.'),
  };
}

/**
 * Save a file from the room's conversation to the shared drive as a new file under
 * /shared/proposals/<message>/ (`chat.configure({ saveFile })`). Never overwrites: a retry of the
 * same file is a no-op, a different file at the path is refused. The read set protects the race
 * after the preflight.
 */
export function reviewedSharedFile({ session, submit, canWrite, vfsTopic = 'vfs' }) {
  return async ({ name, content, messageId }) => {
    if (!canWrite()) throw Error('Shared file access is required.');
    const path = `/shared/proposals/${messageId}/${name}`;
    if (!/^\/shared\/proposals\/[0-9a-f-]{36}\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}\.[a-zA-Z0-9]{1,10}$/u.test(path))
      throw Error('Expected a new file with a simple name.');
    async function read() {
      const view = await session.readView();
      try {
        return await view.query(vfsTopic, { query: 'readRange', arguments: { path, encoding: 'utf8', length: 10241 } });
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
