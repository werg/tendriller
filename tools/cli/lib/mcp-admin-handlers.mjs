// Page admission, moderation, verified observation, and seal inspection handlers for `tendril mcp-stdio`.
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

/** @param {string} message */
const invalid = (message) => Object.assign(new Error(message), { code: 'invalid_arguments' });

/**
 * RISC Zero's prover server (`r0vm`, pinned by Chronolog's tools/install-proof-toolchain.sh), which
 * the page provers start: RISC0_SERVER_PATH, else `r0vm` on PATH, else cargo's bin folder.
 */
export function findR0vm(env = process.env, home = homedir()) {
  if (env.RISC0_SERVER_PATH) return existsSync(env.RISC0_SERVER_PATH) ? env.RISC0_SERVER_PATH : null;
  const candidates = [
    ...String(env.PATH ?? '').split(delimiter).filter(Boolean).map(dir => join(dir, 'r0vm')),
    join(env.CARGO_HOME ?? join(home, '.cargo'), 'bin', 'r0vm'),
  ];
  return candidates.find(path => existsSync(path)) ?? null;
}

/** @typedef {import('./agent.mjs').AttachedSession} AttachedSession */
/** @typedef {import('./mcp-stdio.mjs').ToolArguments} ToolArguments */
/** @param {AttachedSession} session @param {ToolArguments} args @param {AbortSignal | undefined} signal */
async function provePageExport(session, args, signal) {
  const prover = args.prover ?? process.env.CHRONOLOG_PAGE_PROVER;
  if (!prover) throw invalid('Proving runs Chronolog\'s tools/prove-page-observation.mjs: pass `prover` (its path in a Chronolog checkout with built proof artifacts) or set CHRONOLOG_PAGE_PROVER, or pass a `bundle` proven elsewhere.');
  const r0vm = findR0vm();
  if (!r0vm) throw Object.assign(new Error('Proving needs RISC Zero\'s r0vm (3.1.0): install it with Chronolog\'s tools/install-proof-toolchain.sh, then set RISC0_SERVER_PATH or put r0vm on PATH.'), { code: 'page_prover_unavailable' });
  signal?.throwIfAborted();
  const witnesses = await session.extensions.call('observations.witnesses', [args.name]);
  const dir = await mkdtemp(join(tmpdir(), 'tendril-prove-'));
  try {
    const input = join(dir, 'witnesses.json'), output = join(dir, 'bundle.json');
    await writeFile(input, JSON.stringify(witnesses), { mode: 0o600 });
    const child = spawn(process.execPath, [prover, input, output, join(dir, 'work')], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, RISC0_SERVER_PATH: r0vm } });
    let tail = '';
    const keep = (/** @type {Buffer} */ chunk) => { process.stderr.write(chunk); tail = (tail + chunk).slice(-4000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => child.kill('SIGTERM'), (args.timeoutMinutes ?? 720) * 60_000);
    // The prover runs for hours: it stops when the call is cancelled, the client disconnects or the call's own lifetime ends
    const stop = () => { child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 5_000).unref(); };
    if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
    const [code] = await once(child, 'close').finally(() => { clearTimeout(timer); signal?.removeEventListener('abort', stop); });
    if (signal?.aborted) throw Object.assign(new Error('Proving was cancelled: the client went away or the call ended.'), { code: 'page_proof_cancelled' });
    const lines = tail.trim().split('\n'), cause = lines.find(line => /^\s*Error\b/u.test(line));
    if (code !== 0) throw Object.assign(new Error(`The prover failed (exit ${code}): ${[cause, ...lines.slice(-2)].filter(Boolean).join(' ')}`), { code: 'page_proof_failed' });
    return await readFile(output, 'utf8');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const MCP_ADMIN_TOOL_NAMES = new Set([
  'page_devices', 'page_access', 'page_guests', 'page_retention', 'page_moderate',
  'device_approve', 'device_remove', 'account_remove', 'account_let_back_in',
  'page_observations', 'page_observation_export', 'page_observation_consent',
  'page_observation_prove', 'page_observation_share', 'page_observation_verify',
  'page_observation_connect', 'reducers_inspect',
]);

/** @param {string} name */
export const isMcpAdminTool = (name) => MCP_ADMIN_TOOL_NAMES.has(name);

/** @param {{ name: string, args: ToolArguments, session: AttachedSession, signal?: AbortSignal }} call */
export async function handleMcpAdminTool({ name, args, session, signal }) {
  if (name === 'page_devices') {
    const state = /** @type {import('@tendriller/core/log-admission').AdmissionState} */ (await session.extensions.call('admission.state', []));
    return {
      page: args.page,
      phase: state.phase,
      paranoid: state.paranoid,
      access: state.access,
      administrator: state.administrator,
      members: state.members,
      removed: state.removed,
      pending: state.pending,
      invites: state.invites,
    };
  }
  if (name === 'page_access') {
    const { access, openRole, signedInRole, guests } = /** @type {Record<'access' | 'openRole' | 'signedInRole' | 'guests', unknown>} */ (await session.extensions.call('admission.access', [args.access ?? null]));
    return { page: args.page, access, openRole, signedInRole, ...(guests !== undefined ? { guests } : {}) };
  }
  if (name === 'page_guests') {
    const input = args.topics !== undefined || args.limits !== undefined
      ? { ...(args.topics !== undefined ? { topics: args.topics } : {}), ...(args.limits !== undefined ? { limits: args.limits } : {}) }
      : null;
    const { guests } = /** @type {{ guests: unknown }} */ (await session.extensions.call('admission.guests', [input]));
    return { page: args.page, guests };
  }
  if (name === 'page_retention') {
    const input = args.keep === undefined
      ? null
      : { keep: args.keep, ...(args.minAgeDays !== undefined ? { minAgeDays: args.minAgeDays } : {}), ...(args.minEntries !== undefined ? { minEntries: args.minEntries } : {}) };
    const { history } = /** @type {{ history: unknown }} */ (await session.extensions.call('admission.history', [input]));
    return { page: args.page, history };
  }
  if (name === 'page_moderate') {
    /** @type {Record<string, unknown>} */
    const out = { page: args.page };
    if (args.ban !== undefined) Object.assign(out, await session.extensions.call('admission.ban', [{ subject: args.ban, banned: args.lift !== true }]));
    if (args.withdraw !== undefined) Object.assign(out, await session.extensions.call('admission.withdraw', [args.withdraw]));
    if (args.withdrawBy !== undefined) Object.assign(out, await session.extensions.call('admission.withdraw', [{ by: args.withdrawBy }]));
    if (args.ban === undefined && args.withdraw === undefined && args.withdrawBy === undefined) Object.assign(out, await session.extensions.call('admission.ban', [null]));
    delete out.state;
    return out;
  }
  if (name === 'device_approve') {
    const role = args.role === 'admin' ? { writer: true, administrator: true } : args.role === 'writer' ? { writer: true } : args.role === 'reader' ? { writer: false } : {};
    return session.extensions.call('admission.approve', [args.publicKey, role]);
  }
  if (name === 'device_remove') return session.extensions.call('admission.remove', [args.publicKey]);
  if (name === 'account_remove') return session.extensions.call('admission.removeAccount', [args.accountId]);
  if (name === 'account_let_back_in') return session.extensions.call('admission.letBackIn', [args.accountId, args.role ?? 'writer']);
  if (name === 'page_observations') {
    const call = (/** @type {string} */ method, /** @type {unknown[]} */ list = []) => session.extensions.call(method, list);
    const connections = /** @type {{ name: string }[]} */ (await call('observations.connections'));
    return {
      page: args.page,
      exports: await call('observations.exports'),
      connections: await Promise.all(connections.map(async c => ({ ...c, state: await call('observations.get', [c.name]) }))),
      evidence: await call('observations.evidence'),
    };
  }
  if (name === 'page_observation_export') {
    if (args.withdraw) {
      await session.extensions.call('observations.withdrawExport', [args.name]);
      return { page: args.page, withdrawn: args.name };
    }
    if (typeof args.topic !== 'string' && !(args.program && args.domain)) throw invalid('An export names its topic');
    const spec = {
      name: args.name,
      ...(typeof args.topic === 'string' ? { topic: args.topic } : {}),
      ...(args.program ? { projection: { kind: 'page-sequence', program: args.program } } : Object.hasOwn(args, 'query') ? { query: args.query } : { path: args.path ?? [] }),
      ...(args.domain ? { domain: args.domain } : {}),
    };
    return { page: args.page, export: await session.extensions.call('observations.defineExport', [spec]) };
  }
  if (name === 'page_observation_consent') {
    if (args.withdraw) return { page: args.page, .../** @type {object} */ (await session.extensions.call('observations.withdrawConsent', [args.name])) };
    if (args.to === undefined) return { page: args.page, consent: await session.extensions.call('observations.consentOf', [args.name]) };
    return { page: args.page, consent: await session.extensions.call('observations.consent', [args.name, args.to]) };
  }
  if (name === 'page_observation_prove') {
    const bundle = args.bundle ?? await provePageExport(session, args, signal);
    const out = { page: args.page, verdict: await session.extensions.call('observations.attachProof', [args.name, bundle]) };
    if (args.to) Object.assign(out, { delivered: await session.extensions.call('outbox.send', [args.name, args.to, { evidence: 'proof' }]) });
    return out;
  }
  if (name === 'page_observation_share') {
    const shared = /** @type {Record<'name' | 'certificate' | 'source' | 'result' | 'packet', unknown>} */ (await session.extensions.call('observations.share', [args.name, {}]));
    const out = {
      page: args.page,
      name: shared.name,
      certificate: shared.certificate,
      source: shared.source,
      result: shared.result,
      ...(args.includePacket === false ? {} : { packet: shared.packet }),
    };
    if (args.to) {
      if (args.install) Object.assign(out, { outbox: await session.extensions.call('outbox.install', []) });
      Object.assign(out, { delivered: await session.extensions.call('outbox.send', [args.name, args.to, {}]) });
    }
    return out;
  }
  if (name === 'page_observation_verify') {
    return { page: args.page, kept: args.keep === true, verdict: await session.extensions.call(args.keep ? 'observations.receive' : 'observations.verify', [args.packet]) };
  }
  if (name === 'page_observation_connect') {
    if (args.disconnect) {
      await session.extensions.call('observations.disconnect', [args.name]);
      return { page: args.page, disconnected: args.name };
    }
    if (args.source === undefined || typeof args.topic !== 'string') throw invalid('A connection names its source log id and topic');
    const connection = await session.extensions.call('observations.connect', [{
      name: args.name,
      source: args.source,
      topic: args.topic,
      ...(Object.hasOwn(args, 'query') ? { query: args.query } : { path: args.path ?? [] }),
      ...(args.sourcePage ? { page: args.sourcePage } : {}),
      ...(args.domain ? { domain: args.domain } : {}),
    }]);
    return { page: args.page, connection, state: await session.extensions.call('observations.get', [args.name]) };
  }
  if (name === 'reducers_inspect') {
    const { logBindings } = await import('./reducer-publish.mjs');
    const { sealed, topics } = await logBindings(session);
    return { page: args.page, sealed, programs: Object.fromEntries(Object.entries(/** @type {Record<string, { programHash?: unknown }>} */ (topics)).map(([topic, b]) => [topic, b.programHash])) };
  }
  throw Object.assign(new Error(`Unknown admin MCP tool: ${name}`), { code: 'unknown_tool' });
}
