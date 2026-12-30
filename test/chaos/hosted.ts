import { commandLineFor } from '../../contract/tendril-commands.ts';
import { createSigningIdentity, createWrapKeyPair, exportSigningIdentity } from '@chronolog/peer-session';
import { sealKeyEnvelope } from '../../contract/key-envelope.ts';
// Executors and heal check of the hosted MCP actions (hosted-actions.ts). The harness mints its own
// OAuth grant and access token in the isolated host (the synthetic client is configured with the
// application scopes by openWorld), with the grant's ML-KEM-768 wrap key sealed into the token's `wk`
// claim exactly as the host's token endpoint does, then connects a fresh hosted identity to the
// open page from an owner tab, as the page owner would.
import { createHash, randomUUID, webcrypto } from 'node:crypto';
import type { ExecException } from 'node:child_process';
import { EXECUTORS, gotoLikeAPerson, poll, readAgentRows, sample, watchPage, type TabResult } from './driver.ts';
import { launchProfile, OWNER_PROFILE } from './environment.ts';
import { checkCpuBudgetReply, checkMcpRead } from './hosted-actions.ts';
import type { Violation } from './invariants.ts';
import type { ChaosExecutor, ChaosRuntime, ChaosWorld } from './types.ts';
import type { Model } from './model.ts';
import { closedOpenNotes } from './open-actions.ts';
import { tokenOf } from './text.ts';

const { subtle } = webcrypto;
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const b64u = (bytes: Uint8Array | Buffer): string => Buffer.from(bytes).toString('base64url');
const hex = (bytes: Uint8Array | Buffer): string => Buffer.from(bytes).toString('hex');
const encoder = new TextEncoder();
const ACCOUNT = 'e2e-owner', CLIENT = 'first-app-test';
const SCOPE = 'tendrils:list applications:read applications:write';

/** sealTokenWrapKey (server/src/mcp-crypto.ts): AES-GCM under sha256("tendriller-oauth-wk-v1:" + OAUTH_SIGNING_JWK), AAD wk:<grant>. */
async function sealTokenWrapKey(secretMaterial: string, context: string, raw32: Uint8Array): Promise<string> {
  const key = await subtle.importKey('raw', await subtle.digest('SHA-256', encoder.encode(`tendriller-oauth-wk-v1:${secretMaterial}`)), 'AES-GCM', false, ['encrypt']);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(`wk:${context}`) }, key, raw32 as BufferSource));
  return b64u(Buffer.concat([iv, ct]));
}

/** Seal the revocable hosted signing seed to the grant's ML-KEM-768 key. */
async function sealHostedKeys(
  wrapPublicKeyHex: string,
  material: { signingSeedHex: string; signingPublicKey: string },
  aadContext: string,
): Promise<Uint8Array> {
  return encoder.encode(JSON.stringify(await sealKeyEnvelope(wrapPublicKeyHex, material, 'tendriller-mcp-keys/v1', aadContext)));
}

/** A fresh grant (with a wrap key pair) and an access token whose `wk` claim carries the sealed wrap private key. */
async function mintGrant(world: ChaosWorld): Promise<{ grantId: string; token: string; wrapPublic: string }> {
  const host = world.host, now = Date.now(), service = host.service;
  const grantId = randomUUID(), jti = randomUUID();
  const wrap = await createWrapKeyPair();
  const wrapPublic = wrap.publicKey, wrapPrivate = wrap.privateKey;
  const wk = await sealTokenWrapKey(JSON.stringify(host.oauthJwk), grantId, wrapPrivate);
  const part = (value: unknown): string => b64u(Buffer.from(JSON.stringify(value)));
  const input = part({ alg: 'RS256', typ: 'JWT', kid: host.oauthJwk.kid }) + '.' + part({
    iss: service, aud: service + '/mcp', sub: ACCOUNT, client_id: CLIENT, sid: grantId, jti,
    scope: SCOPE, wk, exp: Math.floor((now + 86_400_000) / 1000),
  });
  const signingKey = await subtle.importKey('jwk', host.oauthJwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const token = input + '.' + b64u(new Uint8Array(await subtle.sign({ name: 'RSASSA-PKCS1-v1_5' }, signingKey, encoder.encode(input))));
  const accounts = host.accounts;
  if (!accounts) throw Error('Packed host did not expose an accounts database');
  await accounts.batch([
    accounts.prepare('INSERT INTO integration_oauth_grants(id,account_id,client_id,resource,scope,wrap_public_key,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?)')
      .bind(grantId, ACCOUNT, CLIENT, service + '/mcp', SCOPE, wrapPublic, now, now + 86_400_000),
    accounts.prepare('INSERT INTO integration_oauth_access(hash,grant_id,jti,scope,created_at,expires_at) VALUES(?,?,?,?,?,?)')
      .bind(sha256(token), grantId, jti, SCOPE, now, now + 86_400_000),
  ]);
  return { grantId, token, wrapPublic };
}

interface McpJsonRpcReply {
  result?: { isError?: boolean; structuredContent?: unknown };
  error?: unknown;
  status?: number;
}

interface McpStructuredContent {
  applications?: Array<{ applicationId: string }>;
  materialized?: { outcome?: string | null };
  operationId?: string;
  value?: { events?: unknown[] } | Array<{ text?: string; operationId?: string | null }>;
  [key: string]: unknown;
}

/** One operation, as the line of `tendril` for it; returns { reply, value, error } (error: what was refused, in words). */
export async function mcpCall(
  world: ChaosWorld,
  token: string,
  operation: string,
  { applicationId: _applicationId, page, ...args }: Record<string, unknown> = {},
): Promise<{ reply: McpJsonRpcReply; status: number; value?: McpStructuredContent; error?: unknown }> {
  const command = commandLineFor(operation, args);
  if (!command) throw Error(`No command does ${operation}`);
  const response = await fetch(world.host.service + '/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: command.does, arguments: { command: command.line, ...(page === undefined ? {} : { page }) } } }),
  });
  const reply = await response.json().catch(() => ({ status: response.status })) as McpJsonRpcReply;
  const ran = reply?.result?.structuredContent as { exitCode?: number; stdout?: string; stderr?: string } | undefined;
  if (!response.ok || reply?.error || reply?.result?.isError || ran?.exitCode !== 0) {
    const said = ran?.stderr && { message: ran.stderr, code: /\(([a-z][a-z0-9_]*)\)\s*$/u.exec(ran.stderr)?.[1] };
    return { reply, status: response.status, error: said || (reply?.error ?? { status: response.status }) };
  }
  return { reply, status: response.status, value: JSON.parse(ran.stdout ?? 'null') as McpStructuredContent };
}

const notesOf = (value: McpStructuredContent | undefined) =>
  (Array.isArray(value?.value) ? value.value : []).map(note => ({ text: note.text, operationId: note.operationId ?? null }));

/** The connection, connecting again when an earlier mcp.connect failed (the model already counts the page as connected). */
async function connected(world: ChaosWorld, runtime: ChaosRuntime, slug: string) {
  if (!runtime.mcp) await HOSTED_EXECUTORS['mcp.connect'](world, runtime, { slug });
  return runtime.mcp;
}

export const HOSTED_EXECUTORS: Record<string, ChaosExecutor> = {
  async 'mcp.connect'(world, runtime, params) {
    const { grantId, token, wrapPublic } = await mintGrant(world);
    const page = world.golden.open![params.slug];
    // A fresh hosted ML-DSA-65 identity, its seed sealed to the grant's ML-KEM-768 wrap key.
    const identity = await createSigningIdentity();
    const exported = await exportSigningIdentity(identity);
    const seed = Buffer.from(exported.privateKey, 'hex'), pk = Buffer.from(exported.publicKey, 'hex');
    const owner = await launchProfile(world, OWNER_PROFILE, { trace: false });
    try {
      const tab = owner.pages()[0] ?? await owner.newPage();
      watchPage(runtime, tab, `${OWNER_PROFILE}/${params.slug}`);
      const key = /\/s\/([^/]+)\//.exec(new URL(page.page_url).pathname)?.[1];
      await gotoLikeAPerson(runtime, tab, key ? `${world.host.service}/auth/page?tendril=${page.id}&key=${key}` : page.page_url);
      await poll(async () => tab.url(), url => typeof url === 'string' && url.startsWith(new URL(page.page_url).origin), { timeoutMs: 30_000, intervalMs: 500 });
      const doctor = await world.tendril<{ identity?: { applicationId?: string }; scope?: { applicationId?: string } }>(['--page', params.slug, 'doctor'], { timeoutMs: 60_000 });
      const appId = doctor.identity?.applicationId ?? doctor.scope?.applicationId ?? null;
      if (!appId || !/^[a-f0-9]{64}$/.test(appId)) throw Error(`No application ID for ${params.slug}: ${JSON.stringify(doctor).slice(0, 300)}`);
      const aad = `${page.id}:${appId}:${grantId}`;
      const wrapped = await sealHostedKeys(wrapPublic, { signingSeedHex: hex(seed), signingPublicKey: hex(pk) }, aad);
      const connectedRes = await tab.evaluate(async body => {
        const response = await fetch(new URL('_tendril/mcp/connect', location.href), { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { status: response.status, body: await response.json().catch(() => null) };
      }, { grantId, handle: 'chaosmcp', publicKey: hex(pk), wrappedKeysBase64: b64u(wrapped) });
      if (connectedRes.status !== 201) throw Error(`mcp/connect: ${connectedRes.status} ${JSON.stringify(connectedRes.body).slice(0, 400)}`);
      runtime.mcp = { token, grantId, applicationId: appId, slug: params.slug, publicKey: hex(pk), confirmed: new Set<string>() };
      runtime.knownDevices.add(hex(pk));
      const listed = await mcpCall(world, token, 'list_tendrils');
      return { grantId, applicationId: appId, publicKey: hex(pk), listed: ((listed.value?.applications ?? []) as Array<{ applicationId: string }>).map(item => item.applicationId) };
    } finally { await owner.close().catch(() => {}); }
  },

  async 'mcp.write'(world, runtime, params) {
    const mcp = await connected(world, runtime, params.slug);
    if (!mcp) throw Error(`MCP connection failed for ${params.slug}`);
    const at = Date.now();
    const write = mcpCall(world, mcp.token, 'call_application_command', {
      page: world.golden.open![mcp.slug].id, command: 'putNote',
      input: { noteId: params.operation, text: params.text }, operationId: params.operation,
    });
    const visitor = params.visitorNote ? EXECUTORS['browser.addNote'](world, runtime, { ...params.visitorNote, waitMs: 10_000 })
      .catch((error: Error): TabResult => ({ error: String(error.message).slice(0, 300) })) : null;
    const [written, visited] = await Promise.all([write, visitor]);
    const violations: Violation[] = checkCpuBudgetReply(written.reply);
    sample(runtime, 'mcp.write', Date.now() - at);
    const outcome = written.value?.materialized?.outcome ?? null;
    if (outcome === 'accepted') mcp.confirmed.add(params.token);
    const hasErrorCode = Boolean(written.error && typeof written.error === 'object' && 'code' in written.error && written.error.code);
    return {
      outcome,
      uncertain: !written.value && !hasErrorCode,
      operationId: written.value?.operationId ?? params.operation,
      error: written.error ?? null,
      at,
      ...(visited ? { visitor: (({ violations: _v, ...rest }) => rest)(visited) } : {}),
      violations: [...violations, ...(visited?.violations ?? [])],
    };
  },

  async 'mcp.read'(world, runtime, params, model) {
    const mcp = await connected(world, runtime, params.slug);
    if (!mcp) throw Error(`MCP connection failed for ${params.slug}`);
    const started = Date.now();
    const read = await mcpCall(world, mcp.token, 'query_application', { page: world.golden.open![mcp.slug].id, query: 'notes', input: null });
    const violations: Violation[] = checkCpuBudgetReply(read.reply);
    let events: Record<string, unknown> | null = null;
    if (params.events) {
      const history = await mcpCall(world, mcp.token, 'read_application_events', { page: world.golden.open![mcp.slug].id, topics: ['note.put'] });
      violations.push(...checkCpuBudgetReply(history.reply));
      const historyVal = history.value?.value;
      const historyEvents = historyVal && !Array.isArray(historyVal) ? historyVal.events : undefined;
      events = history.error ? { error: history.error } : { count: historyEvents?.length ?? null };
    }
    if (read.error) return { error: read.error, events, ms: Date.now() - started, violations };
    sample(runtime, 'mcp.read', Date.now() - started);
    const rows = notesOf(read.value);
    const notes = model!.open?.notes?.[params.slug] ?? [];
    violations.push(...checkMcpRead({
      slug: params.slug,
      rows,
      known: new Set(notes.map(note => String(note.token))),
      closedOperationIds: new Set(closedOpenNotes(model!, params.slug).map(note => note.operationId)),
      confirmed: [...mcp.confirmed],
    }));
    return { notes: rows.length, events, ms: Date.now() - started, violations };
  },

  async 'open.fill'(world, _runtime, params) {
    const at = Date.now();
    const batch = (params.items as Array<{ operation: string; text: string }>).map(item => ({ operationId: item.operation, command: 'putNote', input: { noteId: item.operation, text: item.text } }));
    try {
      const reply = await world.tendril(['--page', params.slug, 'data', 'load', JSON.stringify(batch)], { timeoutMs: 180_000 });
      const results = ((reply.results ?? []) as Array<{ result?: { materialized?: { outcome?: string } }; operationId?: string }>).map(item => ({
        operationId: item.operationId,
        outcome: item.result?.materialized?.outcome ?? null,
      }));
      return { at, results, accepted: results.filter(item => item.outcome === 'accepted').length };
    } catch (error) {
      return { at, uncertain: true, error: String((error as ExecException).stderr || (error as Error).message).slice(-600) };
    }
  },
};
Object.assign(EXECUTORS, HOSTED_EXECUTORS);

/** Heal: a hosted MCP read of the open page converges on exactly the agent program's notes. */
export async function hostedHeal({
  world,
  runtime,
  model,
  deadlineMs,
  count,
}: {
  world: ChaosWorld;
  runtime: ChaosRuntime;
  model: Model;
  deadlineMs: number;
  count: (invariant: string) => void;
}): Promise<{ ok?: boolean; violations: Violation[] }> {
  if (!model.mcp?.connected) return { violations: [] };
  if (!runtime.mcp) await connected(world, runtime, model.mcp.slug).catch(() => {});
  const mcp = runtime.mcp;
  if (!mcp) return { ok: false, violations: [] };
  count('mcp-converges');
  const observed: {
    last: { agentError: unknown; mcpError: unknown; missing: string[] | null; extra: string[] | null } | null;
  } = { last: null };
  const started = Date.now();
  const settled = await poll(async () => {
    const agent = await readAgentRows(world, mcp.slug).catch((error: { stderr?: unknown; message?: unknown }) => ({ error: String(error.stderr || error.message).slice(0, 300) }));
    const read = await mcpCall(world, mcp.token, 'query_application', { page: world.golden.open![mcp.slug].id, query: 'notes', input: null });
    const want = 'error' in agent ? null : new Set(agent.map(row => tokenOf(row.text ?? '')).filter((t): t is string => Boolean(t)));
    const have = read.error ? null : new Set(notesOf(read.value).map(row => tokenOf(row.text ?? '')).filter((t): t is string => Boolean(t)));
    const current = {
      agentError: 'error' in agent ? agent.error : null,
      mcpError: read.error ?? null,
      missing: want && have ? [...want].filter(token => !have.has(token)) : null,
      extra: want && have ? [...have].filter(token => !want.has(token)) : null,
    };
    observed.last = current;
    return current;
  }, value => !('error' in value) && !value.agentError && !value.mcpError && value.missing !== null && value.extra !== null && value.missing.length === 0 && value.extra.length === 0, { timeoutMs: deadlineMs, intervalMs: 2_000 });
  if (settled.ok) sample(runtime, 'heal.mcp', Date.now() - started);
  const last = observed.last;
  return {
    ok: settled.ok,
    violations: settled.ok ? [] : [{
      invariant: 'mcp-converges',
      slug: mcp.slug,
      ...(last ?? {}),
      missing: last?.missing?.slice(0, 20),
      extra: last?.extra?.slice(0, 20),
    }],
  };
}
