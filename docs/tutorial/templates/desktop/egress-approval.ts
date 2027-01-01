
// Network access for programs, approved by the person who started them. A program in the OS
// (pip, a notebook cell, `chronolog fetch`) cannot reach the network itself: it waits with an
// HTTP request in the process tree, and this device, the owner's, fetches it once it is allowed
// and delivers the answer as a signed step, so every peer sees the same response
// Only the owner's device releases its own processes' requests; nothing goes through the host.
//
// Two kinds of programs ask: Node, npm and what runs on them open /dev/http and read an answer
// as it streams (`createOutside`, @chronolog/wasm-os/outside); the others wait with one whole
// request (`createEgressGateway`, @chronolog/wasm-os/http). A program that watches files is
// woken here too when somebody else changes them (`createDriveWatch`).
//
// Keys and tokens stay on this device (@chronolog/wasm-os/vault). A program and the page's log
// hold a placeholder, and the key takes its place in a request to a site that the person let
// have it. A sign-in's tokens are kept so by themselves; "Keys on this device" adds one by hand.
//
// What a person sees: a dialog that says who (which program, started by you), what (the site and
// the address) and why (the program asked for it), with Allow once, Always allow <site>, Allow
// all sites and Don't allow. Nobody is asked about a site that the page lets everybody's programs
// use (`policy.network` of its OS). Always allow remembers the site for later requests, including ones that send
// data. Remembered sites are listed under "Network access", where each can be
// revoked. The choices live in this browser profile's page storage, so removing the page's
// data from the device forgets them.
//
//   approvalMemory(storage)          remembered sites: list, remembered, remember, revoke
//   createApprover({ memory, ask })  the gateway's approve({ origin, method, program, pid, url, urls })
//   egressApp(session, { simulate }) the page session as the app the gateway expects
//   storageJournal(storage)          the gateway's dispatch journal, kept across reloads
//   programLabel(proc)               "pip (Python)", "Python", "chronolog fetch", ...
//   mountEgress({ ... })             what serves this owner's programs on the shared workspace
//   askWithDialog / showApprovals / showKeys    the dialogs (desktop-design.ts primitives)

import type { GatewayApp, HttpApproval, HttpJournal, HttpJournalRow, CreateEgressGatewayOptions } from '@chronolog/wasm-os/http';
import type { NetworkAccess } from '@chronolog/wasm-os/network';
import type { Exchange, OutsideOptions } from '@chronolog/wasm-os/outside';
import type { Vault } from '@chronolog/wasm-os/vault';
import type { Watching } from '@chronolog/wasm-os/drive-watch';
import type { LogSubmission, ProcRecord } from '@chronolog/wasm-os/shapes';
import type { TendrilDevice } from '@tendriller/core/tendril-device';
import type { DesktopSession } from './page.ts';
import type { openDialog as desktopOpenDialog } from './desktop-design.ts';

/** Page storage. */
export type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export type Session = DesktopSession;
export type Simulate = (submission: LogSubmission) => ReturnType<GatewayApp['simulate']>;
/** The page's `sandbox.simulate`. */
export type PageSimulate = (scope: 'shared', submission: Parameters<Simulate>[0]) => ReturnType<Simulate>;
/** A question for the person. `urls`: every address one answer releases, all of `origin`; `url` is the first. */
export interface ApprovalRequest {
  origin: string;
  method: string;
  program: string | null;
  pid: string | null;
  url: string | null;
  urls?: readonly string[];
  canRemember: boolean;
  /** Keys of this device that go along, by name; `elsewhere`: this site has not had it yet. */
  secrets?: readonly { label: string; elsewhere: boolean }[];
  /** Headers with a key that lies open in the page. */
  exposed?: readonly string[];
}
/** Resolves to 'once', 'always', 'any' (every site from now on) or 'deny'. */
export type Ask = (request: ApprovalRequest) => Promise<string>;
/** A process as far as the gateway's owner is matched. */
export type OwnedProc = Partial<ProcRecord> & { ownerKey?: string; exchanges?: readonly Exchange[]; watching?: Watching | null };
export type Trees = Record<string, Record<string, OwnedProc> | null | undefined>;
export type OpenDialog = typeof desktopOpenDialog;

const MEMORY_KEY = 'egress-approvals:v1';
const ANY_KEY = 'egress-any:v1';
const JOURNAL_PREFIX = 'egress-journal:v1:';
const SAFE_METHODS = new Set(['GET', 'HEAD']);

const parse = (text: string): unknown => { try { return JSON.parse(text); } catch { return null; } };

/** A remembered site. */
export interface Approved {
  origin: string;
  program?: string | null;
  at?: number;
  /** The person let requests go there with a key that everyone here can read. */
  exposed?: boolean;
}

/** The sites this profile always allows, in `storage` (a Web Storage-shaped object). */
export function approvalMemory(storage: Store | null | undefined, { now = () => Date.now() }: { now?: () => number } = {}) {
  const read = (): Approved[] => {
    const rows = parse(storage?.getItem(MEMORY_KEY) ?? 'null');
    return Array.isArray(rows) ? (rows as (Approved | null | undefined)[]).filter((row): row is Approved => typeof row?.origin === 'string') : [];
  };
  const write = (rows: Approved[]) => { try { storage?.setItem(MEMORY_KEY, JSON.stringify(rows)); } catch { /* Storage full or closed. */ } };
  const listeners = new Set<() => unknown>();
  const changed = () => { for (const listener of listeners) try { listener(); } catch {} };
  return {
    /** Remembered sites, newest first: `{ origin, program, at }`. */
    list: (): Approved[] => read().sort((a, b) => (b.at ?? 0) - (a.at ?? 0)),
    remembered: (origin: string, { exposed = false } = {}): boolean => read().some(row => row.origin === origin && (!exposed || row.exposed === true)),
    remember(origin: string, program: string | null = null, { exposed = false } = {}): void {
      write([...read().filter(row => row.origin !== origin), { origin, program, at: now(), ...(exposed ? { exposed } : {}) }]);
      changed();
    },
    revoke(origin: string): void {
      const rows = read();
      const kept = rows.filter(row => row.origin !== origin);
      if (kept.length !== rows.length) { write(kept); changed(); }
    },
    /** Whether the programs started on this device may use every site of the internet. */
    any: (): boolean => storage?.getItem(ANY_KEY) === 'yes',
    setAny(on: boolean): void {
      try { if (on) storage?.setItem(ANY_KEY, 'yes'); else storage?.removeItem(ANY_KEY); } catch { /* Storage full or closed. */ }
      changed();
    },
    onChange(listener: () => unknown): () => boolean { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

/**
 * `approve` of both: a remembered site answers 'origin' without asking, unless it would get a
 * key for the first time or, for the first time, one that lies open in the page; otherwise
 * `ask(request)` resolves to 'once', 'always' or 'deny'. One question at a time, so a burst
 * of requests (pip's index page, then its files) never stacks dialogs; a site allowed always
 * while others waited answers them too. `allows` says which sites need no question: those the page
 * lets everybody's programs use, and with `any` every site there is but this device's own network.
 */
export function createApprover({ memory, ask, allows = null }: {
  memory: Pick<ReturnType<typeof approvalMemory>, 'remembered' | 'remember' | 'any' | 'setAny'>; ask: Ask; allows?: ((origin: string, any: boolean) => Promise<boolean>) | null;
}) {
  let queue: Promise<unknown> = Promise.resolve();
  return function approve({
    origin,
    method = 'GET',
    program = null,
    pid = null,
    url = null,
    urls = url === null ? [] : [url],
    secrets = [],
    exposed = [],
  }: {
    origin: string;
    method?: string;
    program?: string | null;
    pid?: string | null;
    url?: string | null;
    urls?: readonly string[];
    secrets?: ApprovalRequest['secrets'];
    exposed?: ApprovalRequest['exposed'];
  }): Promise<HttpApproval> {
    const verb = String(method || 'GET').toUpperCase();
    const turn = queue.then(async (): Promise<HttpApproval> => {
      const open = exposed.length > 0;
      if (memory.remembered(origin, { exposed: open }) && !secrets.some(secret => secret.elsewhere)) return 'origin';
      // A key that others can read, or one new to this site, is asked about all the same
      if (!open && !secrets.some(secret => secret.elsewhere) && await allows?.(origin, memory.any()).catch(() => false)) return 'origin';
      let choice: string;
      try { choice = await ask({ origin, method: verb, program, pid, url, urls, canRemember: true, ...(secrets.length ? { secrets } : {}), ...(open ? { exposed } : {}) }); }
      catch { choice = 'deny'; }
      if (choice === 'any') memory.setAny(true);
      if (choice === 'always' || choice === 'any') { memory.remember(origin, program, { exposed: open || memory.remembered(origin, { exposed: true }) }); return 'origin'; }
      if (choice === 'once') return 'once';
      return 'denied';
    });
    queue = turn.catch(() => {});
    return turn;
  };
}

/** A program's name in plain words, from its process (`argv`). */
export function programLabel(proc: { argv?: unknown; pid?: unknown } | null | undefined): string {
  const argv = Array.isArray(proc?.argv) ? proc.argv.map(String) : [];
  const base = (argv[0] ?? '').split('/').filter(Boolean);
  const name = (base.at(-1) ?? '').replace(/\.wasm$/u, '');
  const python = /^python3?$|^py$/u.test(name) || base.includes('python3');
  if (python && (argv.includes('pip') || argv.some(arg => /(?:^|\/)pip(?:3)?$/u.test(arg)))) return 'pip (Python)';
  if (name === 'pip' || name === 'pip3') return 'pip (Python)';
  if (python && argv.some(arg => /chronolog_kernel/u.test(arg))) return 'the Python notebook';
  if (python) return 'Python';
  if (name === 'npm') return 'npm (package manager)';
  if (name === 'git-https') return 'git (HTTPS remote)';
  if (name === 'curl' || name === 'wget') return name;
  return name || String(proc?.pid ?? 'a program');
}

/**
 * The page session as the `app` createEgressGateway expects: reads through a read view,
 * simulations through the page's `sandbox.simulate`, submissions through the session.
 */
export function egressApp(session: Session & { session?: unknown }, { simulate }: { simulate: PageSimulate }): GatewayApp {
  return {
    get logId() { return session.logId; },
    get publicKeyHex() { return session.publicKeyHex; },
    // The cast: the OS package's types name their own copy of peer-session's LogSession
    ...(session.session ? { session: session.session as GatewayApp['session'] } : {}),
    content: session.content,
    async query(topic: string, input: unknown) {
      const view = await session.readView();
      try { return await view.query(topic, input); } finally { await view.release?.(); }
    },
    readView: () => session.readView(),
    simulate: (submission: Parameters<Simulate>[0]) => simulate('shared', submission),
    submit: (submission: Parameters<Session['submit']>[0]) => session.submit(submission),
    onChange: (listener: Parameters<Session['onChange']>[0]) => session.onChange(listener),
    // Which deliveries are final, so the journal can drop their rows
    get operations() { return session.operations; },
  };
}

/**
 * The gateway's journal in page storage: a dispatch mark before a request leaves and its receipt
 * after, so a reload neither fetches a write twice nor forgets a response. Keeps the newest
 * `keep` rows.
 */
export function storageJournal(storage: Store | null | undefined, { keep = 128, now = () => Date.now() }: { keep?: number; now?: () => number } = {}): HttpJournal {
  const keyOf = (key: string) => JOURNAL_PREFIX + key;
  const index = (): { key: string; at: number }[] => {
    const rows = parse(storage?.getItem(JOURNAL_PREFIX + 'index') ?? 'null');
    return Array.isArray(rows) ? (rows as { key: string; at: number }[]) : [];
  };
  return {
    async get(key) { return parse(storage?.getItem(keyOf(key)) ?? 'null') as HttpJournalRow | null; },
    async set(key, value) {
      try {
        // Without storage this throws, and is caught
        const store = storage as Store;
        store.setItem(keyOf(key), JSON.stringify(value));
        const rows = [...index().filter(row => row.key !== key), { key, at: now() }];
        for (const old of rows.splice(0, Math.max(0, rows.length - keep))) store.removeItem(keyOf(old.key));
        store.setItem(JOURNAL_PREFIX + 'index', JSON.stringify(rows));
      } catch { /* Storage full or closed: the gateway still works, as with a memory journal. */ }
    },
    async delete(key) {
      try {
        const store = storage as Store;
        store.removeItem(keyOf(key));
        store.setItem(JOURNAL_PREFIX + 'index', JSON.stringify(index().filter(row => row.key !== key)));
      } catch {}
    },
    async keys() { return index().map(row => row.key); },
  };
}

export interface MountEgressOptions {
  session: Session;
  simulate: PageSimulate;
  storage: Store | null | undefined;
  createEgressGateway: typeof import('@chronolog/wasm-os/http').createEgressGateway;
  createOutside: typeof import('@chronolog/wasm-os/outside').createOutside;
  createDriveWatch: typeof import('@chronolog/wasm-os/drive-watch').createDriveWatch;
  /** This device's keys, and which requests it has sent. */
  device: { vault: Vault; journal: HttpJournal };
  ask: Ask;
  allows?: Parameters<typeof createApprover>[0]['allows'];
  procTopic?: string;
  deviceKey?: string | null;
  onError?: CreateEgressGatewayOptions['onError'];
  onReceipt?: CreateEgressGatewayOptions['onReceipt'];
  gatewayOptions?: Partial<CreateEgressGatewayOptions>;
  /** Addresses that this device answers itself: `tendril` asks at one. */
  services?: OutsideOptions['services'];
}

/** What serves one kind of request of one owner's programs in one process tree. */
interface Server { start(): void; stop(): void; tick?(): Promise<unknown> | void }
const KINDS = ['gateway', 'outside', 'watch'] as const;
const ENDED = new Set(['exited', 'killed']);

/**
 * Serve this device's own processes on the shared workspace. `setOwner(owner)` (the account id
 * the process tree records, or this device's key without an account) starts it, and starts anew
 * when the owner changes; `stop()` ends it. What it needs of the OS package is passed in, so this
 * module loads without it.
 */
export function mountEgress({
  session, simulate, storage, createEgressGateway, createOutside, createDriveWatch, device, ask, allows = null, procTopic = 'procs', deviceKey = null, onError, onReceipt, gatewayOptions = {}, services = {},
}: MountEgressOptions) {
  const memory = approvalMemory(storage);
  const approve = createApprover({ memory, ask, allows });
  const app = egressApp(session, { simulate });
  const journal = storageJournal(storage);
  const servers = new Map<string, Server>();
  let owner: string | null = null;
  let trees: Trees | null = {};
  const reset = () => {
    for (const server of servers.values()) server.stop();
    servers.clear();
  };
  const isMine = (proc: OwnedProc | null | undefined): proc is OwnedProc => Boolean(
    proc && ((owner && proc.owner === owner) || (deviceKey && (proc.owner === deviceKey || proc.ownerKey === deviceKey))),
  );
  /** Whether this person typed what asks, which in a shared terminal need not be who opened it. */
  const asksMe = (proc: OwnedProc | null | undefined): boolean => Boolean(proc?.exchanges?.some(({ account, device: by }) =>
    account === undefined && by === undefined ? isMine(proc) : (deviceKey && (by === deviceKey || account === deviceKey)) || (owner && account === owner)));
  /** Another device of the same account steps the programs that it started. */
  const startedHere = (proc: OwnedProc) => isMine(proc) && (!proc.ownerKey || !deviceKey || proc.ownerKey === deviceKey);
  const make = (kind: typeof KINDS[number], topic: string, effectiveOwner: string): Server => {
    // A long answer is kept apart from its receipt, under the same key as the processes: open on a public page only
    const contentOptions = { topic };
    if (kind === 'outside') {
      return createOutside(app, {
        owner: effectiveOwner, approve, vault: device.vault, journal: device.journal, procTopic: topic, contentOptions, services,
        programOf: programLabel, ...(onError ? { onError } : {}), ...(gatewayOptions.fetchFn ? { fetchFn: gatewayOptions.fetchFn } : {}),
      });
    }
    if (kind === 'watch') return createDriveWatch(app, { mine: proc => startedHere(proc), procTopic: topic, ...(onError ? { onError } : {}) });
    return createEgressGateway(app, {
      owner: effectiveOwner, approve, procTopic: topic, driveTopic: 'vfs', journal, contentOptions,
      watchFiles: procTopic !== 'proc-tree', programOf: programLabel, onError, onReceipt, ...gatewayOptions,
    });
  };
  function reconcile() {
    if (!owner && !deviceKey) return;
    // The drive gateway already owns file requests. Process deliveries
    // are scoped to a tree and only need a listener once a program there asks.
    const wanted = new Map<string, { kind: typeof KINDS[number]; topic: string; effectiveOwner: string }>();
    const want = (kind: typeof KINDS[number], topic: string, effectiveOwner: string) => wanted.set(`${kind}\0${topic}\0${effectiveOwner}`, { kind, topic, effectiveOwner });
    if (procTopic === 'proc-tree') {
      for (const [topic, procs] of Object.entries(trees ?? {})) {
        for (const proc of Object.values(procs ?? {})) {
          // An answer streams over many steps, and a program that asked once asks again: served until it ends
          const me = (owner || deviceKey) as string;
          if (asksMe(proc) || (proc && servers.has(`outside\0${topic}\0${me}`) && !ENDED.has(proc.status ?? ''))) want('outside', topic, me);
          if (!isMine(proc)) continue;
          // One of them matched
          const effectiveOwner = (proc.owner || owner || deviceKey) as string;
          if (proc.watching || (servers.has(`watch\0${topic}\0${effectiveOwner}`) && !ENDED.has(proc.status ?? ''))) want('watch', topic, effectiveOwner);
        }
      }
    } else for (const kind of KINDS) want(kind, procTopic, (owner || deviceKey) as string);
    for (const [key, server] of servers) {
      if (wanted.has(key)) continue;
      server.stop();
      servers.delete(key);
    }
    for (const [key, { kind, topic, effectiveOwner }] of wanted) {
      if (servers.has(key)) continue;
      const server = make(kind, topic, effectiveOwner);
      servers.set(key, server);
      server.start();
    }
  }
  return {
    memory,
    vault: device.vault,
    setOwner(next: unknown): void {
      if (typeof next !== 'string' || !next || next === owner) return;
      owner = next;
      reconcile();
    },
    setTrees(next: Trees | null | undefined): void { trees = next ?? {}; reconcile(); },
    nudge(): { ready: boolean; activeCount: number } {
      reconcile();
      // "Retry network": look again, even when no change announced the waiting request
      for (const server of servers.values()) void Promise.resolve(server.tick?.()).catch(error => onError?.(error, 'scan'));
      const asking = new Set([...servers.keys()].filter(key => !key.startsWith('watch\0')).map(key => key.slice(key.indexOf('\0'))));
      return { ready: Boolean(owner || deviceKey), activeCount: asking.size };
    },
    stop(): void { reset(); owner = null; },
  };
}

const hostOf = (origin: string): string => { try { return new URL(origin).host; } catch { return String(origin); } };

/** The question, in plain words: who asks, for what, and what happens to the answer. */
export function approvalText({ origin, method = 'GET', program, pid, url, urls = [], secrets = [], exposed = [] }: Omit<ApprovalRequest, 'program' | 'pid' | 'url'> & Partial<ApprovalRequest>) {
  const site = hostOf(origin);
  const who = program ?? 'A program';
  const many = urls.length > 1;
  const verb = String(method || 'GET').toUpperCase();
  const download = SAFE_METHODS.has(verb);
  const what = download ? `download ${many ? `${urls.length} files ` : ''}from ${site}` : `send data to ${site} (${verb})`;
  return {
    title: download ? `Allow ${who} to use the network?` : `Allow ${who} to send data?`,
    lead: `${who}${pid ? ` (${pid})` : ''}, which you started, wants to ${what}.`,
    detail: url ?? origin,
    // The rest of what one answer releases
    more: many ? { label: `and ${urls.length - 1} more`, urls: urls.slice(1) } : null,
    note: `Your browser makes ${many ? `these ${urls.length} requests` : 'this one request'} directly to the site, without cookies or saved logins. ` +
      'The answer is saved in this page, so everyone here sees the same result.',
    // Which keys go along, and those that others here can read
    keys: secrets.length ? `It takes ${secrets.map(secret => secret.label).join(', ')} along, kept on this device.${secrets.some(secret => secret.elsewhere) ? ` ${site} has not had ${secrets.length > 1 ? 'all of these' : 'this'} before.` : ''}` : null,
    exposed: exposed.length ? `The request carries a key that everyone in this page can read (${exposed.join(', ')}). Keep it on this device instead, and give the program its placeholder.` : null,
    always: `Always allow ${site}`,
  };
}

/** `ask` for createApprover, as a dialog (desktop-design.ts `openDialog`). */
export function askWithDialog({ openDialog, doc = globalThis.document, onManage = null, onKeys = null }: { openDialog: OpenDialog; doc?: Document; onManage?: (() => unknown) | null; onKeys?: (() => unknown) | null }) {
  return async (request: ApprovalRequest): Promise<string> => {
    const text = approvalText(request);
    const p = (cls: string | null, content: string) => { const node = doc.createElement('p'); if (cls) node.className = cls; node.textContent = content; return node; };
    const detail = doc.createElement('code');
    detail.className = 'egress-url';
    detail.textContent = text.detail;
    const body: HTMLElement[] = [p(null, text.lead), detail];
    if (text.more) {
      const more = doc.createElement('details');
      const summary = doc.createElement('summary');
      summary.textContent = text.more.label;
      const all = doc.createElement('code');
      all.className = 'egress-all';
      all.textContent = text.more.urls.join('\n');
      more.append(summary, all);
      body.push(more);
    }
    const link = (label: string, open: () => unknown) => {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'os-btn ghost sm';
      button.textContent = label;
      button.addEventListener('click', () => open());
      body.push(button);
    };
    if (text.keys) body.push(p('egress-keys', text.keys));
    if (text.exposed) {
      body.push(p('egress-exposed', text.exposed));
      if (onKeys) link('Keys on this device…', onKeys);
    }
    body.push(p('egress-note', text.note));
    if (onManage) link('Network access…', onManage);
    const actions: NonNullable<NonNullable<Parameters<OpenDialog>[0]>['actions']> = [{ text: 'Don’t allow', value: 'deny' }];
    actions.push({ text: 'Allow all sites', value: 'any' });
    if (text.always) actions.push({ text: text.always, value: 'always' });
    actions.push({ text: 'Allow once', variant: 'primary', value: 'once' });
    const { closed } = openDialog({ title: text.title, body, actions, label: text.title });
    const value = await closed;
    return value === 'once' || value === 'always' || value === 'any' ? value : 'deny';
  };
}

/** The question before `tendril` does what gives visitors other code, lets people in or cannot be undone: a script may say it too. One at a time. */
export function askTendril({ openDialog, doc = globalThis.document }: { openDialog: OpenDialog; doc?: Document }): TendrilDevice['ask'] {
  let queue: Promise<unknown> = Promise.resolve();
  return ({ line, about, program, signal }) => {
    const turn = queue.then(async (): Promise<boolean> => {
      if (signal?.aborted) return false;
      const lead = doc.createElement('p'), said = doc.createElement('code'), note = doc.createElement('p');
      lead.textContent = `${program} wants to do this on the page:`;
      said.className = 'egress-url';
      said.textContent = line;
      note.className = 'egress-note';
      note.textContent = `${about} It is done as you, with what you may do here.`;
      const title = 'Allow this tendril command?';
      const { closed } = openDialog({ title, label: title, body: [lead, said, note], actions: [{ text: 'Don’t allow', value: 'deny' }, { text: 'Allow', variant: 'primary', value: 'allow' }] });
      return await closed === 'allow';
    });
    queue = turn.catch(() => {});
    return turn;
  };
}

/** What the page's OS lets everybody's programs use, and the change of it by an administrator. */
export interface PageNetwork {
  read(): Promise<NetworkAccess>;
  write(access: NetworkAccess): Promise<unknown>;
}

/**
 * "Network access": whether the programs of this device, and of everybody on the page, may use any
 * site; and every remembered site, with when and for what, and Revoke.
 */
export function showApprovals({ memory, openDialog, doc = globalThis.document, onKeys = null, page = null, onError = null }: {
  memory: ReturnType<typeof approvalMemory>; openDialog: OpenDialog; doc?: Document; onKeys?: (() => unknown) | null; page?: PageNetwork | null; onError?: ((error: unknown) => unknown) | null;
}) {
  const mine = doc.createElement('label'), any = doc.createElement('input');
  mine.className = 'egress-any';
  any.type = 'checkbox';
  any.checked = memory.any();
  any.addEventListener('change', () => memory.setAny(any.checked));
  mine.append(any, ' Programs I start may use any site without asking');
  const everyone = doc.createElement('label'), choice = doc.createElement('select');
  everyone.className = 'egress-any';
  everyone.hidden = true;
  everyone.append('Everyone’s programs on this page: ', choice);
  const showPage = async () => {
    if (!page) return;
    const access = await page.read();
    const options: [string, string][] = [['ask', 'ask first'], ['any', 'may use any site']];
    if (typeof access !== 'string') options.push(['sites', `may use ${access.map(site => site.replace(/^https:\/\//u, '')).join(', ')}`]);
    choice.replaceChildren(...options.map(([value, label]) => { const option = doc.createElement('option'); option.value = value; option.textContent = label; return option; }));
    choice.value = typeof access === 'string' ? access : 'sites';
    everyone.hidden = false;
  };
  choice.addEventListener('change', () => {
    if (choice.value === 'sites') return;
    choice.disabled = true;
    // Refused for anybody but an administrator: the choice goes back to what holds
    void page?.write(choice.value as 'ask' | 'any').catch(error => onError?.(error)).then(showPage).catch(error => onError?.(error)).finally(() => { choice.disabled = false; });
  });
  void showPage().catch(error => onError?.(error));
  const list = doc.createElement('ul');
  list.className = 'egress-approvals';
  const render = () => {
    const rows = memory.list();
    list.replaceChildren();
    if (!rows.length) {
      const empty = doc.createElement('li');
      empty.textContent = 'No sites yet. Programs ask before they use the network.';
      list.append(empty);
    }
    for (const row of rows) {
      const item = doc.createElement('li');
      const site = doc.createElement('strong');
      site.textContent = hostOf(row.origin);
      const meta = doc.createElement('span');
      meta.className = 'egress-meta';
      // Rows are remembered with their time
      meta.textContent = `${row.program ? `for ${row.program}, ` : ''}${new Date(row.at as number).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`;
      const revoke = doc.createElement('button');
      revoke.type = 'button';
      revoke.className = 'os-btn sm';
      revoke.textContent = 'Revoke';
      revoke.setAttribute('aria-label', `Revoke ${hostOf(row.origin)}`);
      revoke.addEventListener('click', () => memory.revoke(row.origin));
      item.append(site, ' ', meta, ' ', revoke);
      list.append(item);
    }
  };
  render();
  const off = memory.onChange(() => { any.checked = memory.any(); render(); });
  const intro = doc.createElement('p');
  intro.textContent = 'Programs you start may use these sites without asking. Revoke one to be asked again. Keys kept on this device are asked about separately.';
  const dialog = openDialog({ title: 'Network access', body: [mine, everyone, intro, list], actions: [
    ...(onKeys ? [{ text: 'Keys on this device…', onClick: () => { onKeys(); return false; } }] : []), { text: 'Done', value: 'done' },
  ] });
  void dialog.closed.then(off);
  return dialog;
}

/**
 * "Keys on this device": each key's name, the sites that may get it, its placeholder to copy, and
 * Forget; and a form that keeps another. The values are never shown again.
 */
export function showKeys({ vault, keepSecret, openDialog, copy, onError = null, doc = globalThis.document }: {
  vault: Vault;
  keepSecret: typeof import('@chronolog/wasm-os/vault').keepSecret;
  openDialog: OpenDialog;
  copy: (button: HTMLElement, text: string) => unknown;
  onError?: ((error: unknown) => unknown) | null;
  doc?: Document;
}) {
  const text = <K extends keyof HTMLElementTagNameMap>(tag: K, content: string, cls = ''): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    node.textContent = content;
    if (cls) node.className = cls;
    return node;
  };
  const list = doc.createElement('ul');
  list.className = 'egress-approvals';
  const button = (label: string, name: string, act: (self: HTMLElement) => unknown) => {
    const node = text('button', label, 'os-btn sm');
    node.type = 'button';
    node.setAttribute('aria-label', `${label} ${name}`);
    node.addEventListener('click', () => { void Promise.resolve(act(node)).catch(error => onError?.(error)); });
    return node;
  };
  const render = async () => {
    const secrets = await vault.all();
    list.replaceChildren(...(secrets.length ? secrets.map(({ label, origins, placeholder }) => {
      const item = doc.createElement('li');
      item.append(text('strong', label), ' ', text('span', origins.map(hostOf).join(', ') || 'no site yet', 'egress-meta'), ' ',
        button('Copy placeholder', label, self => copy(self, placeholder)), ' ',
        button('Forget', label, async () => { await vault.delete(placeholder); await render(); }));
      return item;
    }) : [text('li', 'No keys yet.')]));
  };
  const form = doc.createElement('form');
  form.className = 'egress-key-form';
  const field = (label: string, type: string, placeholder: string) => {
    const input = doc.createElement('input');
    input.type = type;
    input.placeholder = placeholder;
    input.required = true;
    input.autocomplete = 'off';
    const row = text('label', label);
    row.append(input);
    form.append(row);
    return input;
  };
  const name = field('Name', 'text', 'OPENAI_API_KEY'), value = field('Key', 'password', ''), site = field('Site that may get it', 'text', 'api.openai.com');
  const add = text('button', 'Keep key', 'os-btn sm primary');
  add.type = 'submit';
  form.append(add);
  form.addEventListener('submit', event => {
    event.preventDefault();
    void (async () => {
      const origin = keyOrigin(site.value);
      site.setCustomValidity(origin ? '' : 'Enter a site, such as api.example.com');
      if (!origin) { site.reportValidity(); return; }
      await keepSecret(vault, value.value.trim(), [origin], name.value.trim());
      form.reset();
      await render();
    })().catch(error => onError?.(error));
  });
  site.addEventListener('input', () => site.setCustomValidity(''));
  void render().catch(error => onError?.(error));
  return openDialog({
    title: 'Keys on this device',
    body: [text('p', 'A program gets a placeholder instead of the key, so nobody else here can read it. This browser puts the key in its place when the program calls a site you allowed.'), list, form],
    actions: [{ text: 'Done', value: 'done' }],
  });
}

/** The site a person typed, as an origin: `api.example.com` or a whole https: address. Null for anything else. */
export function keyOrigin(typed: string): string | null {
  const address = typed.trim();
  try {
    const url = new URL(/^[a-z]+:\/\//iu.test(address) ? address : `https://${address}`);
    return url.protocol === 'https:' && !url.username && !url.password ? url.origin : null;
  } catch { return null; }
}

/** What `tendril` in a terminal asks, answered as this person: loaded once one asks. */
export function desktopTendril(session: Session) {
  let answers: Promise<ReturnType<typeof import('@tendriller/core/tendril-device').tendrilOnDevice>> | null = null;
  return () => answers ??= Promise.all([import('@tendriller/core/tendril-device'), import('./desktop-design.ts')]).then(([{ tendrilOnDevice }, { openDialog }]) => tendrilOnDevice({
    call: (method, args) => session.extensions!.call!(method, args), ask: askTendril({ openDialog }),
  })).catch(error => { answers = null; throw error; });
}

export interface DesktopEgressOptions {
  session: Session;
  simulate: PageSimulate;
  storage: Store | null | undefined;
  tendril: ReturnType<typeof desktopTendril>;
  procTopic?: string;
  onError?: ((error: unknown) => unknown) | null;
}

interface MountedEgress {
  egress: ReturnType<typeof mountEgress>;
  manage: () => unknown;
}

/**
 * The Desktop's egress, ready before the OS package loads: `setOwner(owner)` loads the gateway
 * and the dialogs on first use and (re)starts it for that owner; `showApprovals()` opens the
 * list of allowed sites; `stop()` ends it (page hide).
 */
export function desktopEgress({ session, simulate, storage, tendril, procTopic = 'procs', onError = null }: DesktopEgressOptions) {
  let mounted: MountedEgress | null = null;
  let loading: Promise<MountedEgress> | null = null;
  let owner: string | null = null;
  let stopped = false;
  let trees: Trees = {};
  const load = () => (loading ??= Promise.all([
    import('@chronolog/wasm-os/http'), import('@chronolog/wasm-os/outside'), import('@chronolog/wasm-os/drive-watch'),
    import('@chronolog/wasm-os/device-store'), import('@chronolog/wasm-os/vault'), import('./desktop-design.ts'),
    import('@chronolog/wasm-os/network'), import('@tendriller/core/os-tendril'),
  ]).then(([http, outside, watch, store, keys, design, network, { TENDRIL_ORIGIN }]) => {
    let egress: ReturnType<typeof mountEgress>;
    const manageKeys = () => showKeys({ vault: egress.vault, keepSecret: keys.keepSecret, openDialog: design.openDialog, copy: design.copyWithFeedback, onError });
    const app = egressApp(session, { simulate }), os = { name: 'desktop' };
    const page: PageNetwork = { read: () => network.networkOf(app, os), write: access => network.setNetwork(app, access, os) };
    const manage = () => showApprovals({ memory: egress.memory, openDialog: design.openDialog, onKeys: manageKeys, page, onError });
    const sessionIds = session as { identity?: { id?: string }; id?: string; publicKeyHex?: string };
    egress = mountEgress({
      session, simulate, storage, procTopic,
      deviceKey: sessionIds?.identity?.id ?? sessionIds?.id ?? session?.publicKeyHex ?? null,
      createEgressGateway: http.createEgressGateway, createOutside: outside.createOutside, createDriveWatch: watch.createDriveWatch, device: store.deviceStore(),
      ask: askWithDialog({ openDialog: design.openDialog, onManage: manage, onKeys: manageKeys }),
      allows: async (origin, any) => (any && network.allowsSite('any', origin)) || network.allowsSite(await page.read(), origin),
      onError: error => onError?.(error), services: { [TENDRIL_ORIGIN]: async request => (await tendril()).service(request) },
    });
    egress.setTrees(trees);
    if (owner) egress.setOwner(owner);
    mounted = { egress, manage };
    return mounted;
  }).catch(error => { loading = null; throw error; })); // the next request tries again
  return {
    setOwner(next: unknown): void {
      if (stopped || typeof next !== 'string' || !next || next === owner) return;
      owner = next;
      void load().then(m => { if (!stopped) m.egress.setOwner(owner); }).catch(error => onError?.(error));
    },
    setTrees(next: Trees): void { trees = next; mounted?.egress.setTrees(next); },
    nudge(): { ready: boolean; activeCount: number } {
      if (mounted) return mounted.egress.nudge();
      if (owner) void load().then(m => { if (!stopped) { m.egress.setTrees(trees); m.egress.setOwner(owner); m.egress.nudge(); } }).catch(error => onError?.(error));
      return { ready: false, activeCount: 0 };
    },
    showApprovals: () => load().then(m => m.manage()).catch(error => { onError?.(error); }),
    stop(): void { stopped = true; mounted?.egress.stop(); },
  };
}
