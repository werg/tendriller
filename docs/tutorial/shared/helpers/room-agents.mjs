import { pageApiBase } from './page-api.mjs';
import { roomResult, directedRequest } from './room-protocol.mjs';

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
  const group = () => ({ replies: true, cloud, local: !!local && local.until > now() });
  const change = () => onChange(group());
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
    if (directedRequest(text)?.target !== target)
      throw Error('Address the agent at the start of your message.');
    if (target === 'local') {
      const channel = local;
      const end = now() + 180000;
      while (channel && channel === local && now() < Math.min(end, channel.until)) {
        const result = await loopback(channel.url, { kind: 'request', key: channel.key, requestId, text });
        if (channel !== local) break;
        if (!result.pending) return roomResult(result, requestId);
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
    return roomResult(result, requestId);
  }
  function cloudInfo() {
    return {
      available: cloud,
      description: cloud
        ? 'Use @cloud in Room Chat. Only your addressed message goes to Workers AI. Replies are public.' +
          (Number.isInteger(allowance) && allowance > 0
            ? ' Up to ' + allowance + ' requests per account each day, subject to room limits.'
            : '')
        : (reasons[reason] ?? 'Cloud agent unavailable.'),
    };
  }
  return {
    group,
    cloudInfo,
    checkCloud,
    onPair,
    onDisconnect,
    isPaired: () => group().local,
    request,
    unavailable: (target) =>
      target === 'local'
        ? 'Choose Connect your agent to pair this tab.'
        : (reasons[reason] ?? 'Cloud agent unavailable.'),
  };
}
