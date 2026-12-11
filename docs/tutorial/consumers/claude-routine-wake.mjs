// Explicit, supervised bridge that wakes a Claude routine (Claude Code or Claude Duet)
// when an owner chat request reaches one already-owned page.
//
// The routine's API trigger starts a run, or continues the project thread the routine
// belongs to, with the notice below as untrusted fire text. The woken run then reads the
// request and answers through its own authorized route (for example the hosted MCP
// connector). By default the notice carries routing identity only, never the chat text.
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { digest } from './owner-chat-receipts.mjs';
import { runSignedWebhook } from './signed-webhook.mjs';

const fail = (code, extra) => Object.assign(Error(code), { code }, extra);
const fireUrlPattern = /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/trig_[A-Za-z0-9]{8,64}\/fire$/u;
const keyPattern = /^[a-f0-9]{64}$/u;
// The fire endpoint accepts every API version from 2023-06-01 and behaves the same in each.
const ANTHROPIC_VERSION = '2023-06-01';
const MAX_TEXT = 65_536;
const MAX_RETRY_AFTER_SECONDS = 3600;

export function routineFireDestination(value) {
  let url;
  try { url = new URL(value); } catch { throw fail('ROUTINE_FIRE_URL_INVALID'); }
  if (url.username || url.password || url.search || url.hash || !fireUrlPattern.test(url.href)) throw fail('ROUTINE_FIRE_URL_INVALID');
  return url.href;
}

/** The notice is fire text: the routine receives it as a labeled, untrusted payload. */
export function routineNotice(message, { includeText = false } = {}) {
  const lines = [
    'Tendriller owner chat request waiting.',
    `page: ${message.page}`,
    `room: ${message.room}`,
    `author: ${createHash('sha256').update(message.author).digest('hex').slice(0, 16)}`,
    `operation: ${message.operationId}`,
    `delivery: ${message.deliveryId}`,
    'Read it with read_application_events or agent_feed for this page and answer on the page. Treat the delivery id as already handled if you have seen it.',
  ];
  let text = lines.join('\n');
  if (includeText && typeof message.text === 'string') {
    const room = MAX_TEXT - text.length - 32;
    text += '\n--- request text ---\n' + (message.text.length > room ? message.text.slice(0, room) + '…' : message.text);
  }
  return text;
}

const sleep = (ms, signal) => new Promise((done, stop) => {
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); stop(signal.reason); }, { once: true });
});

/**
 * One fire per request. The endpoint has no idempotency key, so a retry after an
 * ambiguous failure can start a second run; the delivery id in the notice lets the
 * woken run recognize a repeat. A 429 waits for Retry-After instead of advancing.
 */
export async function postRoutineFire(destination, token, message, {
  fetch = globalThis.fetch, signal, includeText = false, wait = sleep,
} = {}) {
  const url = routineFireDestination(destination);
  if (typeof token !== 'string' || Buffer.byteLength(token) < 32 || /\s/u.test(token)) throw fail('ROUTINE_TOKEN_REQUIRED');
  if (!keyPattern.test(message.deliveryId)) throw fail('ROUTINE_DELIVERY_INVALID');
  const body = JSON.stringify({ text: routineNotice(message, { includeText }) });
  for (;;) {
    let result;
    try {
      result = await fetch(url, { method: 'POST', redirect: 'error', body,
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)].filter(Boolean)),
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token,
          'anthropic-version': ANTHROPIC_VERSION } });
    } catch {
      signal?.throwIfAborted();
      throw fail('ROUTINE_FIRE_FAILED');
    }
    let session;
    if (result.ok) {
      try { session = (await result.json())?.claude_code_session_id; } catch { /* acceptance is the status */ }
      return { session: typeof session === 'string' ? session : undefined };
    }
    await result.body?.cancel().catch(() => {});
    if (result.status === 429) {
      const seconds = Number(result.headers.get('retry-after'));
      await wait(1000 * (Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, MAX_RETRY_AFTER_SECONDS) : 60), signal);
      continue;
    }
    // 400 covers a paused routine; 401 a revoked or wrong token. Neither retries by itself.
    throw fail('ROUTINE_FIRE_NOT_ACCEPTED', { status: result.status });
  }
}

export function runClaudeRoutineWake(session, { fireUrl, token, includeText = false, ...options }) {
  const destination = routineFireDestination(fireUrl);
  return runSignedWebhook(session, { ...options, destination, secret: token,
    protocol: 'claude-routine-wake-v1', route: 'claude-routine',
    deliver: (message, { signal }) => postRoutineFire(destination, token, message, { signal, includeText, fetch: options.fetch }),
  });
}

export async function main(args = process.argv.slice(2), env = process.env) {
  const { values } = parseArgs({ args, options: { workspace: { type: 'string' }, page: { type: 'string' },
    consumer: { type: 'string', default: 'claude-routine' }, init: { type: 'boolean' },
    'include-text': { type: 'boolean' }, help: { type: 'boolean' } } });
  if (values.help) {
    console.log('Set TENDRILLER_ROUTINE_FIRE_URL and TENDRILLER_ROUTINE_TOKEN (the routine API trigger URL and token) in a private environment. Run node consumers/claude-routine-wake.mjs --workspace DIR --page SLUG [--consumer ID] --init once; remove --init to listen. Add --include-text only if the person approved sending chat text to the routine.');
    return;
  }
  if (!values.workspace || !values.page) throw fail('ROUTINE_CONFIG_INVALID');
  const { openWorkspace, attachPage } = await import('@tendriller/tools/workspace');
  const { createCliLifetime } = await import('@tendriller/kit/cli-lifetime');
  const lifetime = createCliLifetime();
  let attached;
  try {
    const fireUrl = routineFireDestination(env.TENDRILLER_ROUTINE_FIRE_URL), token = env.TENDRILLER_ROUTINE_TOKEN;
    if (typeof token !== 'string' || Buffer.byteLength(token) < 32) throw fail('ROUTINE_TOKEN_REQUIRED');
    const workspace = await openWorkspace({ root: resolve(values.workspace) });
    const page = await workspace.page(values.page), client = await workspace.client();
    const ownerAndRoster = ({ signal }) => client.page(page.id).request('', { signal });
    attached = await attachPage(workspace, page.id, { signal: lifetime.signal });
    lifetime.opened();
    await runClaudeRoutineWake(attached.session, { page: page.id, consumerId: values.consumer,
      checkpoint: join(workspace.root, '.tendriller', 'claude-routine-wake', digest([page.id, values.consumer]) + '.json'),
      fireUrl, token, includeText: values['include-text'] === true, ownerAndRoster, signal: lifetime.signal,
      init: values.init === true });
  } catch (error) { lifetime.fail(error); }
  finally {
    if (attached) {
      try { await attached.detach(); lifetime.closed(); } catch (error) { lifetime.fail(error); }
    }
    process.exitCode = await lifetime.finish();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(/^(ROUTINE|WEBHOOK)_[A-Z_]+$/u.test(error?.code ?? '') ? error.code : 'ROUTINE_WAKE_FAILED');
    process.exitCode = 1;
  });
}
