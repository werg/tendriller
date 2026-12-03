// Executors and heal check of the hosted MCP actions (hosted-actions.mjs). The harness mints its own
// OAuth grant and access token in the isolated host (the synthetic client is configured with the
// application scopes by openWorld), with the grant's X25519 wrap key sealed into the token's `wk`
// claim exactly as the host's token endpoint does, then connects a fresh hosted identity to the
// open page from an owner tab, as the page owner would.
import { createHash, generateKeyPairSync, randomUUID, webcrypto } from 'node:crypto';
import { EXECUTORS, gotoLikeAPerson, poll, readAgentRows, sample, watchPage } from './driver.mjs';
import { launchProfile, OWNER_PROFILE } from './environment.mjs';
import { checkCpuBudgetReply, checkMcpRead } from './hosted-actions.mjs';
import { closedOpenNotes } from './open-actions.mjs';
import { tokenOf } from './text.mjs';

const { subtle } = webcrypto;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const b64u = bytes => Buffer.from(bytes).toString('base64url');
const hex = bytes => Buffer.from(bytes).toString('hex');
const encoder = new TextEncoder();
const ACCOUNT = 'e2e-owner', CLIENT = 'first-app-test';
const SCOPE = 'tendrils:list applications:read applications:write';

/** sealTokenWrapKey (server/src/mcp-crypto.ts): AES-GCM under sha256("tendriller-oauth-wk-v1:" + OAUTH_SIGNING_JWK), AAD wk:<grant>. */
async function sealTokenWrapKey(secretMaterial, context, raw32) {
  const key = await subtle.importKey('raw', await subtle.digest('SHA-256', encoder.encode(`tendriller-oauth-wk-v1:${secretMaterial}`)), 'AES-GCM', false, ['encrypt']);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(`wk:${context}`) }, key, raw32));
  return b64u(Buffer.concat([iv, ct]));
}

/** sealHostedKeys (server/src/mcp-crypto.ts): X25519 + HKDF + AES-GCM of the hosted signing seed to the grant's wrap key. */
async function sealHostedKeys(wrapPublicKeyHex, material, aadContext) {
  const recipient = Buffer.from(wrapPublicKeyHex, 'hex');
  const recipientKey = await subtle.importKey('raw', recipient, { name: 'X25519' }, false, []);
  const ephemeral = await subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
  const ephemeralPublic = new Uint8Array(await subtle.exportKey('raw', ephemeral.publicKey));
  const shared = await subtle.deriveBits({ name: 'X25519', public: recipientKey }, ephemeral.privateKey, 256);
  const salt = new Uint8Array(64); salt.set(ephemeralPublic, 0); salt.set(recipient, 32);
  const aad = encoder.encode(`tendriller-mcp-keys-v1:${aadContext}`);
  const base = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const aesKey = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: aad }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, aesKey, encoder.encode(JSON.stringify(material))));
  return encoder.encode(JSON.stringify({ v: 1, epk: hex(ephemeralPublic), iv: b64u(iv), ct: b64u(ct) }));
}

/** A fresh grant (with a wrap key pair) and an access token whose `wk` claim carries the sealed wrap private key. */
async function mintGrant(world) {
  const host = world.host, now = Date.now(), service = host.service;
  const grantId = randomUUID(), jti = randomUUID();
  const wrap = await subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
  const wrapPublic = hex(new Uint8Array(await subtle.exportKey('raw', wrap.publicKey)));
  const wrapPrivate = Buffer.from((await subtle.exportKey('jwk', wrap.privateKey)).d, 'base64url');
  const wk = await sealTokenWrapKey(JSON.stringify(host.oauthJwk), grantId, wrapPrivate);
  const part = value => b64u(Buffer.from(JSON.stringify(value)));
  const input = part({ alg: 'ES256', typ: 'JWT', kid: host.oauthJwk.kid }) + '.' + part({ iss: service, aud: service + '/mcp', sub: ACCOUNT, client_id: CLIENT, sid: grantId, jti,
    scope: SCOPE, wk, exp: Math.floor((now + 86_400_000) / 1000) });
  const signingKey = await subtle.importKey('jwk', host.oauthJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const token = input + '.' + b64u(new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingKey, encoder.encode(input))));
  const accounts = host.accounts;
  await accounts.batch([
    accounts.prepare('INSERT INTO integration_oauth_grants(id,account_id,client_id,resource,scope,wrap_public_key,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?)')
      .bind(grantId, ACCOUNT, CLIENT, service + '/mcp', SCOPE, wrapPublic, now, now + 86_400_000),
    accounts.prepare('INSERT INTO integration_oauth_access(hash,grant_id,jti,scope,created_at,expires_at) VALUES(?,?,?,?,?,?)')
      .bind(sha256(token), grantId, jti, SCOPE, now, now + 86_400_000),
  ]);
  return { grantId, token, wrapPublic };
}

/** One MCP tools/call; returns { reply, value, error } (error: the structured error code/message). */
export async function mcpCall(world, token, name, args = {}) {
  const response = await fetch(world.host.service + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  const reply = await response.json().catch(() => ({ status: response.status }));
  const result = reply?.result;
  if (!response.ok || reply?.error || result?.isError) return { reply, status: response.status, error: result?.structuredContent ?? reply?.error ?? { status: response.status } };
  return { reply, status: response.status, value: result?.structuredContent };
}

const notesOf = value => (Array.isArray(value?.value) ? value.value : []).map(note => ({ text: note.text, operationId: note.operationId ?? null }));

/** The connection, connecting again when an earlier mcp.connect failed (the model already counts the page as connected). */
async function connected(world, runtime, slug) {
  if (!runtime.mcp) await HOSTED_EXECUTORS['mcp.connect'](world, runtime, { slug });
  return runtime.mcp;
}

export const HOSTED_EXECUTORS = {
  async 'mcp.connect'(world, runtime, params) {
    const { grantId, token, wrapPublic } = await mintGrant(world);
    const page = world.golden.open[params.slug];
    // A fresh hosted Ed25519 identity, its seed sealed to the grant's wrap key.
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const seed = Buffer.from(privateKey.export({ format: 'jwk' }).d, 'base64url');
    const pk = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
    const owner = await launchProfile(world, OWNER_PROFILE, { trace: false });
    try {
      const tab = owner.pages()[0] ?? await owner.newPage();
      watchPage(runtime, tab, `${OWNER_PROFILE}/${params.slug}`);
      // An open-read page serves its base to anyone, so the owner signs in through the service's page
      // sign-in step (the page's open_url), which leaves an owner page session on the page origin.
      const key = /\/s\/([^/]+)\//.exec(new URL(page.page_url).pathname)?.[1];
      await gotoLikeAPerson(runtime, tab, key ? `${world.host.service}/auth/page?tendril=${page.id}&key=${key}` : page.page_url);
      await poll(async () => tab.url(), url => url.startsWith(new URL(page.page_url).origin), { timeoutMs: 30_000, intervalMs: 500 });
      // The page's application ID, from the agent program's own session of it.
      const doctor = await world.tendril(['--page', params.slug, 'doctor'], { timeoutMs: 60_000 });
      const applicationId = { value: doctor.identity?.applicationId ?? doctor.scope?.applicationId ?? null };
      if (!/^[a-f0-9]{64}$/.test(applicationId.value ?? '')) throw Error(`No application ID for ${params.slug}: ${JSON.stringify(doctor).slice(0, 300)}`);
      const aad = `${page.id}:${applicationId.value}:${grantId}`;
      const wrapped = await sealHostedKeys(wrapPublic, { signingSeedHex: hex(seed), signingPublicKey: hex(pk) }, aad);
      const connected = await tab.evaluate(async body => {
        const response = await fetch(new URL('_tendril/mcp/connect', location.href), { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { status: response.status, body: await response.json().catch(() => null) };
      }, { grantId, handle: 'chaosmcp', publicKey: hex(pk), wrappedKeysBase64: b64u(wrapped) });
      if (connected.status !== 201) throw Error(`mcp/connect: ${connected.status} ${JSON.stringify(connected.body).slice(0, 400)}`);
      runtime.mcp = { token, grantId, applicationId: applicationId.value, slug: params.slug, publicKey: hex(pk), confirmed: new Set() };
      runtime.knownDevices.add(hex(pk));
      const listed = await mcpCall(world, token, 'list_tendrils');
      return { grantId, applicationId: applicationId.value, publicKey: hex(pk), listed: (listed.value?.applications ?? []).map(item => item.applicationId) };
    } finally { await owner.close().catch(() => {}); }
  },

  async 'mcp.write'(world, runtime, params) {
    const mcp = await connected(world, runtime, params.slug);
    const at = Date.now();
    const write = mcpCall(world, mcp.token, 'call_application_command', { applicationId: mcp.applicationId, command: 'putNote',
      input: { noteId: params.operation, text: params.text }, operationId: params.operation });
    const visitor = params.visitorNote ? EXECUTORS['browser.addNote'](world, runtime, { ...params.visitorNote, waitMs: 10_000 }).catch(error => ({ error: String(error.message).slice(0, 300) })) : null;
    const [written, visited] = await Promise.all([write, visitor]);
    const violations = checkCpuBudgetReply(written.reply);
    sample(runtime, 'mcp.write', Date.now() - at);
    const outcome = written.value?.materialized?.outcome ?? null;
    if (outcome === 'accepted') mcp.confirmed.add(params.token);
    return { outcome, uncertain: !written.value && !written.error?.code, operationId: written.value?.operationId ?? params.operation, error: written.error ?? null, at,
      ...(visited ? { visitor: (({ violations: _v, ...rest }) => rest)(visited) } : {}), violations: [...violations, ...(visited?.violations ?? [])] };
  },

  async 'mcp.read'(world, runtime, params, model) {
    const mcp = await connected(world, runtime, params.slug);
    const started = Date.now();
    const read = await mcpCall(world, mcp.token, 'query_application', { applicationId: mcp.applicationId, query: 'notes', input: null });
    const violations = checkCpuBudgetReply(read.reply);
    let events = null;
    if (params.events) {
      const history = await mcpCall(world, mcp.token, 'read_application_events', { applicationId: mcp.applicationId, topics: ['note.put'] });
      violations.push(...checkCpuBudgetReply(history.reply));
      events = history.error ? { error: history.error } : { count: history.value?.value?.events?.length ?? null };
    }
    if (read.error) return { error: read.error, events, ms: Date.now() - started, violations };
    sample(runtime, 'mcp.read', Date.now() - started);
    const rows = notesOf(read.value);
    const notes = model.open?.notes?.[params.slug] ?? [];
    violations.push(...checkMcpRead({ slug: params.slug, rows, known: new Set(notes.map(note => note.token)),
      closedOperationIds: new Set(closedOpenNotes(model, params.slug).map(note => note.operationId)), confirmed: [...mcp.confirmed] }));
    return { notes: rows.length, events, ms: Date.now() - started, violations };
  },

  async 'open.fill'(world, runtime, params) {
    const at = Date.now();
    const batch = params.items.map(item => ({ operationId: item.operation, command: 'putNote', input: { noteId: item.operation, text: item.text } }));
    try {
      const reply = await world.tendril(['--page', params.slug, 'command-batch', JSON.stringify(batch), '--wait', 'materialized'], { timeoutMs: 180_000 });
      const results = (reply.results ?? []).map(item => ({ operationId: item.observation?.operationId ?? item.operationId, outcome: item.observation?.materialized?.outcome ?? null }));
      return { at, results, accepted: results.filter(item => item.outcome === 'accepted').length };
    } catch (error) { return { at, uncertain: true, error: String(error.stderr || error.message).slice(-600) }; }
  },
};
Object.assign(EXECUTORS, HOSTED_EXECUTORS);

/** Heal: a hosted MCP read of the open page converges on exactly the agent program's notes. */
export async function hostedHeal({ world, runtime, model, deadlineMs, count }) {
  if (!model.mcp?.connected) return { violations: [] };
  // A connection whose mcp.connect failed (already an action error) is made again here.
  if (!runtime.mcp) await connected(world, runtime, model.mcp.slug).catch(() => {});
  const mcp = runtime.mcp;
  if (!mcp) return { ok: false, violations: [] };
  count('mcp-converges');
  let last = null;
  const started = Date.now();
  const settled = await poll(async () => {
    const agent = await readAgentRows(world, mcp.slug).catch(error => ({ error: String(error.stderr || error.message).slice(0, 300) }));
    const read = await mcpCall(world, mcp.token, 'query_application', { applicationId: mcp.applicationId, query: 'notes', input: null });
    const want = agent.error ? null : new Set(agent.map(row => tokenOf(row.text ?? '')).filter(Boolean));
    const have = read.error ? null : new Set(notesOf(read.value).map(row => tokenOf(row.text ?? '')).filter(Boolean));
    return (last = { agentError: agent.error ?? null, mcpError: read.error ?? null, missing: want && have ? [...want].filter(token => !have.has(token)) : null,
      extra: want && have ? [...have].filter(token => !want.has(token)) : null });
  }, value => !value.agentError && !value.mcpError && !value.missing.length && !value.extra.length, { timeoutMs: deadlineMs, intervalMs: 2_000 });
  if (settled.ok) sample(runtime, 'heal.mcp', Date.now() - started);
  return { ok: settled.ok, violations: settled.ok ? [] : [{ invariant: 'mcp-converges', slug: mcp.slug, ...last, missing: last?.missing?.slice(0, 20), extra: last?.extra?.slice(0, 20) }] };
}
