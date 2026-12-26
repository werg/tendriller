// A file-backed page log with a `source` topic, for tests whose `git-remote-tendril` subprocesses
// share one page: the log service's store and identity, the owner's identity, the genesis and the
// owner's log store live in `stateDir`. Each call opens the owner's session over the page owner's
// port, runs `fn(session)` and closes everything, so the next subprocess opens the same log.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import {
  LogApplicationSession, LogService, createLog, createLogIdentity, decodeLogWire, encodeLogWire, serveLogApplication,
  type LogOwnerPort,
} from '@chronolog/peer-session/log-service';
import { NativeBytesStore } from '@chronolog/peer-session/native';
import { pageOwnerExtensions } from '@tendriller/core/log-admission';
import { connectPageOwner } from '@tendriller/core/native-owner';
import { fake } from '../../../../scripts/test/helpers/fake.ts';

export type OwnerPort = MessagePort & LogOwnerPort;
type PageOwnerSession = Awaited<ReturnType<typeof connectPageOwner>>;

const retained = (file: string, make: () => unknown): unknown => {
  if (!existsSync(file)) writeFileSync(file, encodeLogWire(make()), { mode: 0o600 });
  return decodeLogWire(readFileSync(file, 'utf8'));
};

export async function withSourcePageLog<T>(
  stateDir: string,
  fn: (session: PageOwnerSession) => Promise<T> | T,
  { create = false }: { create?: boolean } = {},
): Promise<T> {
  const genesisFile = join(stateDir, 'genesis');
  if (!create && !existsSync(genesisFile)) throw Error(`No page log in ${stateDir}`);
  const hostStore = await NativeBytesStore.open(join(stateDir, 'service.sqlite'));
  const store = await NativeBytesStore.open(join(stateDir, 'owner.sqlite'));
  let app: LogApplicationSession | undefined;
  let stop: (() => void) | undefined;
  let session: PageOwnerSession | undefined;
  let port1: OwnerPort | undefined;
  let port2: OwnerPort | undefined;
  try {
    const host = new LogService({
      identity: retained(join(stateDir, 'service.identity'), () => createLogIdentity()) as NonNullable<ConstructorParameters<typeof LogService>[0]>['identity'],
      store: hostStore,
    });
    const identity = retained(join(stateDir, 'owner.identity'), () => createLogIdentity());
    const genesis = existsSync(genesisFile)
      ? decodeLogWire(readFileSync(genesisFile, 'utf8'))
      : await createLog(host, {
        creator: fake(identity as Parameters<typeof createLog>[1]['creator']),
        domains: [{ domain: 'app', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['source'] }],
      });
    writeFileSync(genesisFile, encodeLogWire(genesis), { mode: 0o600 });
    app = await LogApplicationSession.open({
      genesis: fake(genesis as Parameters<typeof LogApplicationSession.open>[0]['genesis']),
      identity: fake(identity as Parameters<typeof LogApplicationSession.open>[0]['identity']),
      host,
      store,
      syncIntervalMs: 0,
    });
    await app.sync();
    ({ port1, port2 } = new MessageChannel() as unknown as { port1: OwnerPort; port2: OwnerPort });
    stop = serveLogApplication(app, port1, { access: 'admin', extensions: pageOwnerExtensions(app) });
    session = await connectPageOwner(port2, { applicationId: 'source-app' });
    return await fn(session);
  } finally {
    session?.close?.();
    stop?.();
    port1?.close();
    port2?.close();
    await app?.close();
    await store.close?.();
    await hostStore.close?.();
  }
}
