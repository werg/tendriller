// `tendril` as a package of a page's OS: a script for its shell (contract/os-tendril.ts).
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import { casRef, parseCasRef, putBlobDag, putPackageDag } from '@chronolog/peer-session/kernel';
import { TENDRIL_SCRIPT } from '../contract/os-tendril.ts';

const NAME = 'tendril';
/** A package has a program, and this one's never starts: `(module (memory (export "memory") 1) (func (export "_start")))`. */
const NOTHING = new Uint8Array([
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 5, 3, 1, 0, 1,
  7, 0x13, 2, 6, ...new TextEncoder().encode('memory'), 2, 0, 6, ...new TextEncoder().encode('_start'), 0, 0, 0x0a, 4, 1, 2, 0, 0x0b,
]);

type Cas = LogApplicationSession['cas'];

export async function putTendrilPackage(cas: Cas): Promise<string> {
  const put = async (bytes: Uint8Array) => casRef((await putBlobDag(cas, bytes, 'public')).hash), entry = `bin/${NAME}.wasm`, script = `bin/${NAME}`;
  return (await putPackageDag(cas, {
    name: NAME, version: '1.0.0', runtime: 'wasi-proc-v3',
    fileRefs: { [entry]: await put(NOTHING), [script]: await put(new TextEncoder().encode(TENDRIL_SCRIPT)) },
    wasm: { entry, abi: 'wasi-proc-v3' },
    tool: { bin: { [NAME]: script }, description: 'The page’s commands: its source, data, chat, people and programs. tendril help lists them.' },
  }, 'public')).ref;
}

type App = Pick<LogApplicationSession, 'cas' | 'query' | 'submit'>;

/** The command that installs it in the OS at `topic`, or brings it up to date; null where it is there. */
export async function tendrilUpdate(app: App, topic: string) {
  const ref = await putTendrilPackage(app.cas), { packages = {} } = await app.query(topic, null) as { packages?: Record<string, string | { ref?: string }> };
  const had = packages[NAME];
  return (typeof had === 'string' ? had : had?.ref) === ref ? null : { topic, command: 'installPackage', input: { name: NAME, ref } };
}

/** Install it, or bring it up to date. Answers whether it had to. */
export async function ensureTendrilProgram(app: App, topic: string): Promise<boolean> {
  const update = await tendrilUpdate(app, topic);
  if (!update) return false;
  const op = await app.submit({ content: [parseCasRef(update.input.ref)], operationId: `pkg.${NAME}.${crypto.randomUUID()}`, updates: [update] });
  const done = await op.materialized();
  if (done.outcome !== 'accepted') throw new Error(`TENDRIL_INSTALL_REFUSED:${done.rejectionCode ?? done.outcome}`);
  return true;
}
