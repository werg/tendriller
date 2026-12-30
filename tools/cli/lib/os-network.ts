// Network access for the programs of a page's OS, as `tendril` and the local MCP server give it: this computer runs the
// program as a job, fetches what it asks for, and the page keeps the answers. The OS's own setting (`policy.network`) says
// what everybody's programs may use; `--network` says it for one command.
import type { NetworkAccess, NetworkQuestion } from '@chronolog/wasm-os/network';
import type { OnlineRun } from '@chronolog/wasm-os/run-online';
import type { HttpApproval } from '@chronolog/wasm-os/http';
import { TENDRIL_FUNCTION, TENDRIL_ORIGIN } from '@tendriller/core/os-tendril';
import { createInterface } from 'node:readline/promises';
import { importWasmOsModule } from './wasm-os-runtime.ts';
import { stripVTControlCharacters } from 'node:util';

const clean = (text: string): string => stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f-\x9f]/gu, '');

type NetworkModule = typeof import('@chronolog/wasm-os/network');
type RunModule = typeof import('@chronolog/wasm-os/run-online');
type App = Parameters<RunModule['runOnline']>[0];
type Service = NonNullable<Parameters<RunModule['runOnline']>[1]['services']>[string];

const networkModule = () => importWasmOsModule('network') as Promise<NetworkModule>;
const runModule = () => importWasmOsModule('run-online') as Promise<RunModule>;

/** The OS library's view of a session: one reached through the workspace's agent goes by the page's application id. */
export function networkApp(session: object): App {
  const own = session as { logId?: string; applicationId?: string; caughtUp?: () => Promise<unknown>; sync(): Promise<unknown> };
  return new Proxy(session, {
    get(target, key) {
      if (key === 'logId') return own.logId ?? own.applicationId;
      if (key === 'caughtUp') return () => own.caughtUp?.() ?? own.sync();
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as App;
}

/** `any`, `ask`, `off`, or sites with commas between them. Undefined: nothing was said; null: without the network. */
export function networkFlag(given: string | readonly string[] | undefined): NetworkAccess | null | undefined {
  if (given === undefined) return undefined;
  if (typeof given !== 'string') return given;
  const text = given.trim();
  if (text === 'off' || text === 'none') return null;
  return text === 'any' || text === 'ask' ? text : text.split(/[\s,]+/u).filter(Boolean);
}

/** The topic of the page's OS, or null for a page without one. An attached session has no authority to ask, only the topics it reads. */
export async function osTopicOf(session: object): Promise<string | null> {
  const { findOsTopic } = await import('@tendriller/core/tool-discovery');
  const found = await findOsTopic(session as Parameters<typeof findOsTopic>[0]);
  if (found !== null) return found;
  const view = await (session as { readView?(): Promise<{ readonly topics?: readonly string[]; release?(): void }> }).readView?.();
  view?.release?.();
  return view?.topics?.find(topic => topic.startsWith('os/')) ?? null;
}

export interface OnlineCommand {
  /** The OS's name, without `os/`. */
  name: string;
  cmd?: string;
  argv?: readonly string[];
  cwd?: string;
  stdin?: string;
  /** What the caller said, as `networkFlag` answers it. */
  network?: NetworkAccess | null;
  signal?: AbortSignal;
  ask?: ((question: NetworkQuestion) => Promise<HttpApproval>) | null;
  onOutput?: (text: string) => void;
  /** Answers `tendril` in the command (contract/os-tendril.ts), which has it then on an OS without that program too. */
  tendril?: Service;
}
export type OnlineResult = OnlineRun & { network: NetworkAccess; refused: string[] };

/** Run a command with the network when the caller or the OS gives it one; null when it is an ordinary command. */
export async function runWithNetwork(session: object, { name, cmd, argv, network, ask = null, tendril, ...rest }: OnlineCommand): Promise<OnlineResult | null> {
  if (network === null) return null;
  const app = networkApp(session);
  const command: { argv?: readonly string[]; cmd?: string } = argv?.length ? { argv } : { cmd: cmd ?? '' };
  const { runOnline, networkForCommand } = await runModule();
  const access = network ?? await networkForCommand(app, { name, ...command });
  if (access === null) return null;
  const refused = new Set<string>();
  const run = await runOnline(app, {
    ...rest, ...(tendril && command.cmd !== undefined ? { cmd: TENDRIL_FUNCTION + command.cmd } : command), ...(tendril ? { services: { [TENDRIL_ORIGIN]: tendril } } : {}), name, access, ask, onRefused: ({ origin }) => { refused.add(origin); },
  });
  return { ...run, network: access, refused: [...refused] };
}

/** Serve one job's requests until `stop()`: the sites the page's OS allows, no others, since its terminal is the program's own. */
export async function serveJob(session: object, { name, topic, proc }: { name: string; topic: string; proc: { pid: string; owner: string } }) {
  const { serveNetwork } = await networkModule();
  const refused = new Set<string>();
  const served = serveNetwork(networkApp(session), { name, topics: [topic], drive: null, owner: proc.owner, onRefused: ({ origin }) => { refused.add(origin); } });
  return { refused, stop: () => { served.stop(); } };
}

/** What the page's OS lets everybody's programs use, and with `access` the change of it. */
export async function osNetwork(session: object, name: string, access?: NetworkAccess): Promise<NetworkAccess> {
  const { networkOf, setNetwork } = await networkModule();
  return access === undefined ? networkOf(networkApp(session), { name }) : setNetwork(networkApp(session), access, { name });
}

/** Asks on the terminal, one site at a time. */
export function askInTerminal(input: NodeJS.ReadStream, err: NodeJS.WriteStream): (question: NetworkQuestion) => Promise<HttpApproval> {
  let last: Promise<unknown> = Promise.resolve();
  const answered = new Map<string, HttpApproval>();
  return question => {
    const asked = last.then(async (): Promise<HttpApproval> => {
      const known = answered.get(question.origin);
      if (known && !question.secrets?.length) return known;
      const lines = createInterface({ input, output: err });
      try {
        const keys = question.secrets?.length ? `, with ${question.secrets.map(secret => secret.label).join(', ')}` : '';
        const answer = (await lines.question(`${clean(question.program ?? 'A program')} wants to use ${clean(question.origin)}${clean(keys)}. Allow? [y/N] `)).trim().toLowerCase();
        const approval = answer === 'y' || answer === 'yes' ? 'origin' : 'denied';
        answered.set(question.origin, approval);
        return approval;
      } finally { lines.close(); }
    });
    last = asked.catch(() => {});
    return asked;
  };
}
