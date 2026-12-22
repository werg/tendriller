import { accountIsPageMember, currentPrincipal, type PagePrincipal } from './access';
import { getAccountEntitlements } from './billing/entitlements';
import { cachedGenesis, openReads, openRolesOf, openWrites } from './log-authority';
import { PLANS } from './billing/plans';
import type { Env } from './env';
import { HttpError, json, readBody } from './http';
import { sha256Hex, TENDRIL_ID_RE } from './ids';
import { logServiceHost, pageLogId } from './log-service';
import type { Tendril } from './tendril';

export const CLOUD_AGENT_MODEL = '@cf/qwen/qwen2.5-coder-32b-instruct';
export const CLOUD_AGENT_PAGE_DAILY = 24;
// Budget for one production service. 24 × (3072 input × .06 + 1200 output × .090909)
// is under 7100 Neurons. Other workloads on the Cloudflare account share the allowance.
const SERVICE_DAILY = 24;
const DAY_MS = 86_400_000;
const PROVIDER_MS = 55_000;
const ACTIVE_MS = 180_000;
const RETAIN_MS = 7 * DAY_MS;
const MAX_PROMPT = 2 * 1024;
const MAX_ANSWER = 1500;
const MAX_FILE = 10 * 1024;
const MAX_RESULT = 14 * 1024;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(?![\s\S])/u;
const FILENAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}\.(?:js|mjs|ts|tsx|jsx|html|css|json|md|txt|py|c|h|rs|wat|svg)(?![\s\S])/u;
const bytes = (value: string) => new TextEncoder().encode(value).byteLength;
const SYSTEM = 'You are @cloud, a coding assistant with no tools. Only the single message below is available. ' +
  'Respond in JSON with an answer string under 1500 UTF-8 bytes and optionally one file object with name and content strings. ' +
  'Propose one new plain-text source file only when requested. Use a simple basename and a conventional source extension, ' +
  'no directories, command execution, external requests, or credential use. Limit file content to 10 KiB. ' +
  'Use the answer for questions, clarifications, and requests that do not fit. Do not claim that changes were applied.';

export interface CloudAgentBinding {
  run(model: typeof CLOUD_AGENT_MODEL, input: {
    messages: { role: 'system' | 'user'; content: string }[];
    response_format: { type: 'json_object' };
    max_tokens: number;
    stream: false;
  }, options: { signal: AbortSignal }): Promise<unknown>;
}

interface AgentResult {
  requestId: string;
  model: typeof CLOUD_AGENT_MODEL;
  answer: string;
  file?: { name: string; content: string };
}
interface Reservation {
  page_id: string;
  prompt_sha256: string;
  status: 'pending' | 'completed' | 'failed';
  created_at: number;
  result: string | null;
}

type Availability = { available: true; accountDailyLimit: number; owner: string; sponsored: boolean } | { available: false; reason: string };
interface PublicPage { owner: string; openWriters: boolean }
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const exact = (object: Record<string, unknown>, fields: readonly string[]) => Object.keys(object).every(key => fields.includes(key));
const validId = (id: unknown): id is string => typeof id === 'string' && UUID.test(id);

function listed(raw: string | undefined, pageId: string): boolean {
  const list = raw ?? '';
  return list.length <= 4096 && TENDRIL_ID_RE.test(pageId) && list.split(',').some(id => id.trim() === pageId);
}

async function publicPage(t: Tendril): Promise<PublicPage | null> {
  const logId = pageLogId(t);
  const owner = t.db.get<string | null>('owner_account', null);
  if (!logId || !owner) return null;
  const { service } = logServiceHost(t);
  const [authority, genesis] = await Promise.all([service.authorityRegisters(logId), cachedGenesis(service, logId)]);
  if (pageLogId(t) !== logId || owner !== t.db.get<string | null>('owner_account', null) || authority.admissionMode === 'approval' ||
      !openReads(openRolesOf(authority)) || !genesis.domains.length || genesis.domains.some(domain => domain.privacy.content !== 'public')) return null;
  return { owner, openWriters: openWrites(openRolesOf(authority)) };
}

function signedIn(t: Tendril, principal: PagePrincipal, key: string | undefined): boolean {
  return Boolean(principal.accountId && principal.sessionHash && principal.role !== 'display' && currentPrincipal(t, principal, key));
}

function participant(t: Tendril, page: PublicPage, principal: PagePrincipal, key: string | undefined): boolean {
  return signedIn(t, principal, key) && (principal.accountId === page.owner ||
    accountIsPageMember(t, principal.accountId) || page.openWriters);
}

async function availability(t: Tendril, principal: PagePrincipal, key: string | undefined): Promise<Availability> {
  if (!signedIn(t, principal, key)) return { available: false, reason: 'participant_required' };
  if (typeof t.env.AI?.run !== 'function' || !listed(t.env.CLOUD_AGENT_PAGE_IDS, t.tid)) return { available: false, reason: 'disabled' };
  const page = await publicPage(t);
  if (!page) return { available: false, reason: 'public_page_required' };
  if (!participant(t, page, principal, key)) return { available: false, reason: 'participant_required' };
  const { quotas } = await getAccountEntitlements(t.env, principal.accountId!, t.now());
  const sponsored = !quotas.cloudAgentDailyRequests && listed(t.env.CLOUD_AGENT_SPONSORED_PAGE_IDS, t.tid) &&
    (await getAccountEntitlements(t.env, page.owner, t.now())).quotas.cloudAgentDailyRequests > 0;
  const trial = listed(t.env.CLOUD_AGENT_TRIAL_PAGE_IDS, t.tid);
  const daily = trial && !quotas.cloudAgentDailyRequests ? 3 : sponsored ? PLANS.pro.quotas.cloudAgentDailyRequests : quotas.cloudAgentDailyRequests;
  if (!daily) return { available: false, reason: 'premium_required' };
  if (!participant(t, page, principal, key) || page.owner !== t.db.get<string | null>('owner_account', null)) {
    return { available: false, reason: 'participant_required' };
  }
  return { available: true, accountDailyLimit: daily, owner: page.owner, sponsored: sponsored || (trial && !quotas.cloudAgentDailyRequests) };
}

async function parseRequest(req: Request): Promise<{ requestId: string; prompt: string }> {
  if (req.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'invalid_request', 'Use application/json.');
  }
  const raw = await readBody(req, 12 * 1024, 5000);
  let body: unknown;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(raw)); }
  catch { throw new HttpError(400, 'invalid_request', 'Expected JSON with requestId and text.'); }
  if (!isRecord(body) || !exact(body, ['requestId', 'text']) || !validId(body.requestId) || typeof body.text !== 'string'
      || bytes(body.text) > MAX_PROMPT || !/^@cloud\s+\S/u.test(body.text)) {
    throw new HttpError(400, 'invalid_request', 'Use a UUID v4 and address @cloud directly in a message of at most 2 KiB.');
  }
  return { requestId: body.requestId, prompt: body.text.replace(/^@cloud\s+/u, '').trimEnd() };
}

/** Ignore all provider metadata, including reasoning, token usage and tool fields. */
export function parseCloudAgentResult(raw: unknown, requestId: string): AgentResult {
  if (!isRecord(raw)) throw new Error('invalid AI result');
  const choice: unknown = Array.isArray(raw.choices) && raw.choices.length === 1 ? raw.choices[0] : null;
  const message = isRecord(choice) ? choice.message : null;
  if (isRecord(choice) && choice.finish_reason !== undefined && choice.finish_reason !== 'stop') throw new Error('incomplete AI result');
  if (isRecord(message) && (message.function_call != null || message.tool_calls != null &&
      (!Array.isArray(message.tool_calls) || message.tool_calls.length !== 0))) throw new Error('unexpected AI tool call');
  const data = isRecord(message) ? message.content : raw.response;
  if (typeof data === 'string' && (data.length > MAX_RESULT || bytes(data) > MAX_RESULT)) throw new Error('oversize AI result');
  const output: unknown = typeof data === 'string' ? JSON.parse(data) : data;
  if (!isRecord(output) || !exact(output, ['answer', 'file']) || typeof output.answer !== 'string' ||
      !output.answer.trim() || bytes(output.answer) > MAX_ANSWER) throw new Error('invalid AI answer');
  const result: AgentResult = { requestId, model: CLOUD_AGENT_MODEL, answer: output.answer };
  if (output.file !== undefined) {
    const file = output.file;
    if (!isRecord(file) || !exact(file, ['name', 'content']) || typeof file.name !== 'string' || !FILENAME.test(file.name) ||
        typeof file.content !== 'string' || !file.content.length || bytes(file.content) > MAX_FILE || file.content.includes('\u0000')) {
      throw new Error('invalid proposed file');
    }
    result.file = { name: file.name, content: file.content };
  }
  if (bytes(JSON.stringify(result)) > MAX_RESULT) throw new Error('oversize AI result');
  return result;
}

function find(db: D1Database, accountId: string, requestId: string): Promise<Reservation | null> {
  return db.prepare('SELECT page_id, prompt_sha256, status, created_at, result FROM cloud_agent_requests WHERE account_id=? AND request_id=?')
    .bind(accountId, requestId).first<Reservation>();
}

// A single write statement on the D1 primary serializes the four shared quotas
// with deduplication, including requests reaching different page Durable Objects.
export async function reserveCloudAgentRequest(db: D1Database, accountId: string, pageId: string,
  requestId: string, digest: string, accountDaily: number, now: number): Promise<boolean> {
  const day = Math.floor(now / DAY_MS);
  const row = await db.prepare(`INSERT INTO cloud_agent_requests
      (account_id, request_id, page_id, prompt_sha256, day, created_at, status)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, 'pending'
    WHERE (SELECT COUNT(*) FROM cloud_agent_requests WHERE account_id=?1 AND day=?5) < ?7
      AND (SELECT COUNT(*) FROM cloud_agent_requests WHERE page_id=?3 AND day=?5) < ?8
      AND (SELECT COUNT(*) FROM cloud_agent_requests WHERE day=?5) < ?9
      AND (SELECT COUNT(*) FROM cloud_agent_requests WHERE account_id=?1 AND status='pending' AND created_at>?10) < 1
      AND (SELECT COUNT(*) FROM cloud_agent_requests WHERE page_id=?3 AND status='pending' AND created_at>?10) < 3
    ON CONFLICT(account_id, request_id) DO NOTHING RETURNING request_id`)
    .bind(accountId, requestId, pageId, digest, day, now, accountDaily, CLOUD_AGENT_PAGE_DAILY, SERVICE_DAILY, now - ACTIVE_MS)
    .first<{ request_id: string }>();
  return row !== null;
}

function savedResult(row: Reservation, now: number): Response {
  if (row.status === 'completed' && row.result !== null) return json(JSON.parse(row.result));
  if (row.status === 'pending' && row.created_at > now - ACTIVE_MS) {
    throw new HttpError(409, 'request_pending', 'This request is already in progress.', undefined, { 'Retry-After': '4' });
  }
  throw new HttpError(502, 'provider_failed', 'This request did not complete. Its reservation is retained.');
}

async function writeResult(db: D1Database, accountId: string, requestId: string, result: AgentResult | null): Promise<void> {
  const updated = await db.prepare("UPDATE cloud_agent_requests SET status=?, result=? WHERE account_id=? AND request_id=? AND status='pending'")
    .bind(result ? 'completed' : 'failed', result ? JSON.stringify(result) : null, accountId, requestId).run();
  if (updated.meta.changes !== 1) throw new HttpError(503, 'temporarily_unavailable', 'Could not retain the coding request result.');
}

async function invoke(ai: CloudAgentBinding, prompt: string, requestId: string): Promise<AgentResult> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { stop.abort(); reject(new Error('AI deadline')); }, PROVIDER_MS);
    });
    const raw = await Promise.race([ai.run(CLOUD_AGENT_MODEL, {
      messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }],
      response_format: { type: 'json_object' }, max_tokens: 1200, stream: false,
    }, { signal: stop.signal }), deadline]);
    return parseCloudAgentResult(raw, requestId);
  } finally { clearTimeout(timer); }
}

export async function handleCloudAgent(t: Tendril, req: Request, url: URL, principal: PagePrincipal, key: string | undefined): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
  const access = await availability(t, principal, key);
  const requestId = url.searchParams.get('requestId');
  if (req.method === 'GET' && requestId === null) {
    return json(access.available ? { available: true, model: CLOUD_AGENT_MODEL, accountDailyLimit: access.accountDailyLimit,
      pageDailyLimit: CLOUD_AGENT_PAGE_DAILY, sponsored: access.sponsored }
      : { ...access, model: CLOUD_AGENT_MODEL });
  }
  if (!access.available) throw new HttpError(access.reason === 'disabled' ? 404 : access.reason === 'premium_required' ? 402 : 403, access.reason);
  const accountId = principal.accountId!;
  const db = t.env.ACCOUNTS;
  const checkCurrent = async () => {
    if (await t.checkPagePolicy(accountId) !== 'active') return false;
    const page = await publicPage(t);
    return page?.owner === access.owner && participant(t, page, principal, key);
  };
  if (req.method === 'GET') {
    if (!validId(requestId)) throw new HttpError(400, 'invalid_request');
    const row = await find(db, accountId, requestId);
    if (!row || row.page_id !== t.tid) throw new HttpError(404, 'request_not_found');
    if (!await checkCurrent()) throw new HttpError(403, 'participant_required');
    return savedResult(row, t.now());
  }
  const { requestId: id, prompt } = await parseRequest(req);
  const digest = await sha256Hex(prompt);
  const now = t.now();
  if (!await reserveCloudAgentRequest(db, accountId, t.tid, id, digest, access.accountDailyLimit, now)) {
    const row = await find(db, accountId, id);
    if (!await checkCurrent()) throw new HttpError(403, 'participant_required');
    if (!row) throw new HttpError(429, 'quota_exceeded', 'The account, page or service is at its coding request limit.',
      { resetsAt: new Date((Math.floor(now / DAY_MS) + 1) * DAY_MS).toISOString() }, { 'Retry-After': '60' });
    if (row.page_id !== t.tid || row.prompt_sha256 !== digest) throw new HttpError(409, 'request_conflict');
    return savedResult(row, now);
  }
  const work = (async () => {
    if (!await checkCurrent()) {
      await writeResult(db, accountId, id, null);
      throw new HttpError(403, 'participant_required');
    }
    let result: AgentResult;
    try { result = await invoke(t.env.AI!, prompt, id); }
    catch {
      await writeResult(db, accountId, id, null);
      throw new HttpError(502, 'provider_failed', 'The coding service did not return a valid result.');
    }
    await writeResult(db, accountId, id, result);
    if (!await checkCurrent()) {
      throw new HttpError(403, 'participant_required');
    }
    return json(result);
  })();
  t.ctx.waitUntil(work.then(() => undefined, () => undefined));
  return work;
}

export async function pruneCloudAgentRequests(env: Env, now = Date.now()): Promise<void> {
  await env.ACCOUNTS.prepare(`DELETE FROM cloud_agent_requests WHERE (account_id, request_id) IN (
    SELECT account_id, request_id FROM cloud_agent_requests WHERE created_at < ? ORDER BY created_at LIMIT 5000
  )`).bind(now - RETAIN_MS).run();
}
