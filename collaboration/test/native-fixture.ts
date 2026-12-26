// A page owner on the log, as `tendril agent run` opens one: a file-backed log service (standing in
// for the page host), the device's file-backed store and identity, and a log application session
// that serves attached terminals through the owner port. Everything lives in files under `root`,
// so a successor process reopens the same signer, log and stored writes.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@chronolog/peer-session';
import * as log from '@chronolog/peer-session/log-service';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import { NativeBytesStore } from '@chronolog/peer-session/native';
import { bindApplicationSession } from '@chronolog/peer-session/browser';
import { pageOwnerExtensions } from '../../session/log-admission.ts';
import { pageSession } from '../../session/page-session.ts';

export { p };

/** Keeps the last 128 notes. */
const EVENTS_REDUCER = `
export default {
  reduce(state, tx) {
    const { command, arguments: args } = tx.payload ?? {};
    const notes = Array.isArray(state?.notes) ? state.notes : [];
    if (command === 'add' && typeof args === 'string') return { ok: true, state: { notes: [...notes, { text: args }].slice(-128) } };
    return { ok: false, code: 'BAD_EVENT' };
  },
  query(state, input) {
    const notes = Array.isArray(state?.notes) ? state.notes : [];
    return input?.query === 'allNotes' ? notes : notes.slice(-32);
  },
};`;

export const definition = p.defineApplication({
  id: 'native-owner-check',
  version: '3',
  commands: {
    add: p.defineCommand({ description: 'Add one attributed observation', input: { type: 'string' }, topic: 'events', command: 'add' }),
  },
  queries: {
    notes: p.defineQuery({ description: 'Read the latest accepted observations', input: { type: 'null' }, topic: 'events', query: 'notes' }),
    allNotes: p.defineQuery({ description: 'Read every kept observation (a large reply)', input: { type: 'null' }, topic: 'events', query: 'allNotes' }),
  },
});

/** What `make` returned when `file` was first written. */
const retained = <T>(file: string, make: () => T): T => {
  if (!existsSync(file)) writeFileSync(file, log.encodeLogWire(make()), { mode: 0o600 });
  return log.decodeLogWire(readFileSync(file, 'utf8')) as T;
};

/** What an attached binding may call on the owner port. */
export function attachAccess(policy?: { capabilities?: unknown } | null): 'admin' | 'write' | 'read' {
  const caps = policy?.capabilities;
  if (!Array.isArray(caps)) return 'admin';
  if (caps.includes('admission')) return 'admin';
  return caps.includes('commands') ? 'write' : 'read';
}

type LogIdentity = ReturnType<typeof log.createLogIdentity>;
type LogGenesis = Awaited<ReturnType<typeof log.createLog>>;

/**
 * The page's identity and log, made once under `root`: `{ applicationId, publicKeyHex }`.
 * `signingSeed`/`wrapSeed` share one agent key across pages (the workspace's managed signer).
 */
export async function preparePage(
  root: string,
  { identity: given }: { identity?: LogIdentity } = {},
): Promise<{ applicationId: string; publicKeyHex: string }> {
  const identity = given ?? retained(join(root, 'owner.identity'), () => log.createLogIdentity());
  const genesisFile = join(root, 'genesis');
  if (existsSync(genesisFile)) {
    return {
      applicationId: (log.decodeLogWire(readFileSync(genesisFile, 'utf8')) as LogGenesis).logId,
      publicKeyHex: identity.publicKeyHex,
    };
  }
  const host = await serviceFor(root);
  const store = await NativeBytesStore.open(join(root, 'device.sqlite'));
  try {
    const created = await log.createLog(host.service, {
      creator: identity,
      domains: [{ domain: 'app', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['events'] }],
    });
    const cas = new log.ContentAddressedStore({ store });
    const setup = new log.LogSession({
      logId: created.logId, identity, host: host.service, domains: created.domains,
      modules: { cas, sandbox: new QuickJsSandbox() },
    });
    await setup.bootFromHost();
    const module = 'cas:sha256-' + await cas.put(new TextEncoder().encode(EVENTS_REDUCER), [], 'public');
    if (!(await setup.bindTopic({ domain: 'app', topic: 'events', module, initialState: { notes: [] } })).ok) {
      throw Error('FIXTURE_BIND_FAILED');
    }
    writeFileSync(genesisFile, log.encodeLogWire(created), { mode: 0o600 });
    return { applicationId: created.logId, publicKeyHex: identity.publicKeyHex };
  } finally {
    await store.close?.();
    await host.close();
  }
}

async function serviceFor(root: string) {
  const store = await NativeBytesStore.open(join(root, 'service.sqlite'));
  const service = new log.LogService({ identity: retained(join(root, 'service.identity'), () => log.createLogIdentity()), store });
  return { service, close: async () => { await store.close?.(); } };
}

/** Open the page owner under `root` (after `preparePage`): `{ session, attach, close }`. */
export async function openLogOwner(root: string, { identity: given }: { identity?: LogIdentity } = {}) {
  const host = await serviceFor(root);
  const identity = given ?? (log.decodeLogWire(readFileSync(join(root, 'owner.identity'), 'utf8')) as LogIdentity);
  const genesis = log.decodeLogWire(readFileSync(join(root, 'genesis'), 'utf8')) as LogGenesis;
  const store = await NativeBytesStore.open(join(root, 'device.sqlite'));
  const app = await log.LogApplicationSession.open({ genesis, identity, host: host.service, store, syncIntervalMs: 0 });
  try { await app.sync(); } catch (error) { await app.close(); await store.close?.(); await host.close(); throw error; }
  const extensions = pageOwnerExtensions(app, { definition });
  const session = bindApplicationSession(pageSession(app, { applicationId: genesis.logId, definition }), definition);
  return {
    session,
    attach: (port: Parameters<typeof log.serveLogApplication>[1], policy?: { capabilities?: unknown } | null) =>
      log.serveLogApplication(app, port, { access: attachAccess(policy), extensions }),
    close: async () => { await app.close(); await store.close?.(); await host.close(); },
  };
}
