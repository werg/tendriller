// The webhook half of MCP Events (docs/design/MCP_EVENTS.md): callback checks, Standard Webhooks
// signatures and the challenge a callback answers before anything is delivered to it.
import ipaddr from 'ipaddr.js';
import { HttpError } from './http';

const encoder = new TextEncoder();

const DENIED = [
  '0.0.0.0/8', '100.64.0.0/10', '192.0.0.0/24', '192.0.2.0/24',
  '192.88.99.0/24', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '240.0.0.0/4',
  '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20',
].map(value => ipaddr.parseCIDR(value));

const toBase64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
/** `prefix` and 128 random bits, in the characters a `webhook-id` may hold. */
export const randomId = (prefix: string): string =>
  prefix + Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i]! ^ right[i]!;
  return diff === 0;
}

export function publicAddress(address: string): boolean {
  try {
    let parsed = ipaddr.parse(address);
    if (parsed.kind() === 'ipv6' && (parsed as ipaddr.IPv6).isIPv4MappedAddress()) parsed = (parsed as ipaddr.IPv6).toIPv4Address();
    if (parsed.range() !== 'unicast') return false;
    if (DENIED.some(([network, bits]) => parsed.kind() === network.kind() && parsed.match(network, bits))) return false;
    return parsed.kind() === 'ipv4' || parsed.match(ipaddr.parse('2000::'), 3);
  } catch { return false; }
}

const invalid = (code: string, message: string) => new HttpError(400, code, message, { rpcCode: -32602 });

/** An HTTPS callback with no credentials or fragment, and not a private or reserved address. */
export function callbackUrl(value: unknown): URL {
  let url: URL;
  try {
    if (typeof value !== 'string' || value.length > 4096) throw Error();
    url = new URL(value);
  } catch { throw invalid('callback_url_invalid', 'Callback URL must be HTTPS'); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.hash)
    throw invalid('callback_url_invalid', 'Callback URL must be HTTPS without credentials or a fragment');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (ipaddr.isValid(host) && !publicAddress(host)) throw invalid('callback_address_blocked', 'Callback destination must be public');
  return url;
}

/** The bytes of a `whsec_` signing secret (24 to 64 of them, canonical base64). */
export function webhookKey(secret: unknown): Uint8Array {
  const refused = () => invalid('webhook_secret_invalid', 'Expected whsec_ followed by the base64 of 24 to 64 bytes');
  if (typeof secret !== 'string' || !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)) throw refused();
  const encoded = secret.slice(6);
  let key: Uint8Array;
  try { key = Uint8Array.from(atob(encoded), ch => ch.charCodeAt(0)); } catch { throw refused(); }
  if (key.length < 24 || key.length > 64 || toBase64(key) !== encoded) throw refused();
  return key;
}

async function sign(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', webhookKey(secret) as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return `v1,${toBase64(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message))))}`;
}

/** The headers of one POST. Several secrets sign while a rotation is in its grace window. */
export async function signedHeaders(input: { id: string; subscriptionId: string; body: string; secrets: readonly string[]; now: number }): Promise<Record<string, string>> {
  const timestamp = String(Math.floor(input.now / 1000));
  const signatures = await Promise.all([...new Set(input.secrets)].map(secret => sign(secret, `${input.id}.${timestamp}.${input.body}`)));
  return {
    'Content-Type': 'application/json',
    'webhook-id': input.id,
    'webhook-timestamp': timestamp,
    'webhook-signature': signatures.join(' '),
    'X-MCP-Subscription-Id': input.subscriptionId,
  };
}

/** How long a callback has to answer. */
export const CALLBACK_TIMEOUT_MS = 5_000;
const CHALLENGE_ANSWER_MAX = 8_192;

/** One signed POST to a callback. Redirects are not followed. */
export async function postCallback(input: { url: string; id: string; subscriptionId: string; body: string; secrets: readonly string[]; now: number }): Promise<Response> {
  const headers = await signedHeaders(input);
  return fetch(input.url, { method: 'POST', headers, body: input.body, redirect: 'manual', signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS) });
}

/** The first bytes of an answer, never more than `max`: a callback cannot make the host hold a large body. */
async function readAnswer(response: Response, max: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '', size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > max) { await reader.cancel(); throw Error('answer too large'); }
    text += decoder.decode(value, { stream: true });
  }
}

/** Ask the callback to echo a fresh challenge. Null once it did, else why not (`data.reason`). */
export async function challengeCallback(input: { url: string; subscriptionId: string; secret: string; now: number }): Promise<null | 'timeout' | 'connection_refused' | 'http_4xx' | 'http_5xx' | 'challenge_failed'> {
  const challenge = randomId('');
  let response: Response, text: string;
  try {
    response = await postCallback({
      url: input.url, subscriptionId: input.subscriptionId, secrets: [input.secret], now: input.now,
      id: randomId('msg_'), body: JSON.stringify({ type: 'verification', challenge }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return response.status >= 500 ? 'http_5xx' : response.status >= 400 ? 'http_4xx' : 'challenge_failed';
    }
  } catch (error) {
    return ['TimeoutError', 'AbortError'].includes((error as Error)?.name) ? 'timeout' : 'connection_refused';
  }
  try {
    text = await readAnswer(response, CHALLENGE_ANSWER_MAX);
    const echoed = (JSON.parse(text) as { challenge?: unknown }).challenge;
    return typeof echoed === 'string' && constantTimeEqual(encoder.encode(echoed), encoder.encode(challenge)) ? null : 'challenge_failed';
  } catch (error) {
    return (error as Error)?.name === 'TimeoutError' ? 'timeout' : 'challenge_failed';
  }
}

/** What an answer means for the event: taken, not wanted (410, 413), or to be tried again. */
export function deliveryDisposition(status: number): 'accepted' | 'refused' | 'retry' {
  if (status >= 200 && status < 300) return 'accepted';
  return status === 410 || status === 413 ? 'refused' : 'retry';
}
