import { resolveDesktopDomain } from './domain-id.ts';

// Network access for programs, approved by the person who started them. A program in the OS
// (pip, a notebook cell, `chronolog fetch`) cannot reach the network itself: it waits with an
// HTTP request in the process tree, and this device, the owner's, fetches it once it is allowed
// and delivers the answer as a signed step, so every peer sees the same response
// (`createEgressGateway`, @chronolog/wasm-os/http). Only the owner's device releases its own
// processes' requests; nothing goes through the host.
//
// What a person sees: a dialog that says who (which program, started by you), what (the site and
// the address) and why (the program asked for it), with Allow once, Always allow <site> (for
// downloads only: a request that sends data always asks) and Don't allow. Remembered sites are
// listed under "Network access you allowed", where each can be revoked. The choices live in this
// browser profile's page storage, so removing the page's data from the device forgets them.
//
//   approvalMemory(storage)          remembered sites: list, remembered, remember, revoke
//   createApprover({ memory, ask })  the gateway's approve({ origin, method, program, pid, url, urls })
//   egressApp(session, { simulate }) the page session as the app the gateway expects
//   storageJournal(storage)          the gateway's dispatch journal, kept across reloads
//   programLabel(proc)               "pip (Python)", "Python", "chronolog fetch", ...
//   mountEgress({ ... })             one gateway per owner on the shared workspace
//   askWithDialog / showApprovals    the dialogs (desktop-design.ts primitives)

import type { GatewayApp, HttpApproval, HttpJournal, HttpJournalRow, CreateEgressGatewayOptions } from '@chronolog/wasm-os/http';
import type { LogSubmission, ProcRecord } from '@chronolog/wasm-os/shapes';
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
}
/** Resolves to 'once', 'always' or 'deny'. */
export type Ask = (request: ApprovalRequest) => Promise<string>;
/** A process as far as the gateway's owner is matched. */
export type OwnedProc = Partial<ProcRecord> & { ownerKey?: string };
export type Trees = Record<string, Record<string, OwnedProc> | null | undefined>;
export type OpenDialog = typeof desktopOpenDialog;

const MEMORY_KEY = 'egress-approvals:v1';
const JOURNAL_PREFIX = 'egress-journal:v1:';
const SAFE_METHODS = new Set(['GET', 'HEAD']);

const parse = (text: string): unknown => { try { return JSON.parse(text); } catch { return null; } };

/** A remembered site. */
export interface Approved {
  origin: string;
  program?: string | null;
  at?: number;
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
    remembered: (origin: string): boolean => read().some(row => row.origin === origin),
    remember(origin: string, program: string | null = null): void {
      write([...read().filter(row => row.origin !== origin), { origin, program, at: now() }]);
      changed();
    },
    revoke(origin: string): void {
      const rows = read();
      const kept = rows.filter(row => row.origin !== origin);
      if (kept.length !== rows.length) { write(kept); changed(); }
    },
    onChange(listener: () => unknown): () => boolean { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

/**
 * The gateway's `approve`: a remembered site answers 'origin' without asking (downloads only);
 * otherwise `ask(request)` resolves to 'once', 'always' or 'deny'. One question at a time, so a
 * burst of requests (pip's index page, then its files) never stacks dialogs; a site allowed
 * always while others waited answers them too.
 */
export function createApprover({ memory, ask }: { memory: Pick<ReturnType<typeof approvalMemory>, 'remembered' | 'remember'>; ask: Ask }) {
  let queue: Promise<unknown> = Promise.resolve();
  return function approve({
    origin,
    method = 'GET',
    program = null,
    pid = null,
    url = null,
    urls = url === null ? [] : [url],
  }: {
    origin: string;
    method?: string;
    program?: string | null;
    pid?: string | null;
    url?: string | null;
    urls?: readonly string[];
  }): Promise<HttpApproval> {
    const verb = String(method || 'GET').toUpperCase();
    const download = SAFE_METHODS.has(verb);
    const turn = queue.then(async (): Promise<HttpApproval> => {
      if (download && memory.remembered(origin)) return 'origin';
      let choice: string;
      try { choice = await ask({ origin, method: verb, program, pid, url, urls, canRemember: download }); }
      catch { choice = 'deny'; }
      if (choice === 'always' && download) { memory.remember(origin, program); return 'origin'; }
      if (choice === 'once' || choice === 'always') return 'once';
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
  ask: Ask;
  procTopic?: string;
  deviceKey?: string | null;
  onError?: CreateEgressGatewayOptions['onError'];
  onReceipt?: CreateEgressGatewayOptions['onReceipt'];
  gatewayOptions?: Partial<CreateEgressGatewayOptions>;
}

/**
 * Run one gateway for this device's own processes on the shared workspace. `setOwner(owner)`
 * (the account id the process tree records, or this device's key without an account) starts it,
 * and starts a new one when the owner changes; `stop()` ends it. `createEgressGateway` is
 * passed in so this module loads without the OS package.
 */
export function mountEgress({
  session, simulate, storage, createEgressGateway, ask, procTopic = 'procs', deviceKey = null, onError, onReceipt, gatewayOptions = {},
}: MountEgressOptions) {
  const memory = approvalMemory(storage);
  const approve = createApprover({ memory, ask });
  const app = egressApp(session, { simulate });
  const journal = storageJournal(storage);
  const gateways = new Map<string, ReturnType<typeof createEgressGateway>>();
  let owner: string | null = null;
  let trees: Trees | null = {};
  const reset = () => {
    for (const gateway of gateways.values()) gateway.stop();
    gateways.clear();
  };
  const matchesOwner = (proc: OwnedProc | null | undefined): proc is OwnedProc => Boolean(
    proc && proc.httpRequest && proc.status === 'waiting' && (
      (owner && proc.owner === owner)
      || (deviceKey && (proc.owner === deviceKey || proc.ownerKey === deviceKey))
    ),
  );
  function reconcile() {
    if (!owner && !deviceKey) return;
    // The drive gateway already owns file requests. Process deliveries
    // are scoped to a tree and only need a listener during an HTTP wait.
    const family = procTopic === 'proc-tree';
    const wanted = new Map<string, { topic: string; effectiveOwner: string }>();
    if (family) {
      for (const [topic, procs] of Object.entries(trees ?? {})) {
        for (const proc of Object.values(procs ?? {})) {
          if (!matchesOwner(proc)) continue;
          // One of them matched
          const effectiveOwner = (proc.owner || owner || deviceKey) as string;
          wanted.set(`${topic}\0${effectiveOwner}`, { topic, effectiveOwner });
        }
      }
    } else if (owner || deviceKey) {
      const effectiveOwner = (owner || deviceKey) as string;
      wanted.set(`${procTopic}\0${effectiveOwner}`, { topic: procTopic, effectiveOwner });
    }
    for (const [key, gateway] of gateways) {
      if (wanted.has(key)) continue;
      gateway.stop();
      gateways.delete(key);
    }
    for (const [key, { topic, effectiveOwner }] of wanted) {
      if (gateways.has(key)) continue;
      const domain = resolveDesktopDomain(app);
      const gateway = createEgressGateway(app, {
        owner: effectiveOwner, approve, procTopic: topic, driveTopic: 'vfs', domain, journal,
        // A long answer is kept apart from its receipt, under the same key as the processes: open on a public page only
        contentOptions: { domain },
        watchFiles: !family, submitOptions: { attest: true }, programOf: programLabel, onError, onReceipt, ...gatewayOptions,
      });
      gateways.set(key, gateway);
      gateway.start();
    }
  }
  return {
    memory,
    setOwner(next: unknown): void {
      if (typeof next !== 'string' || !next || next === owner) return;
      owner = next;
      reconcile();
    },
    setTrees(next: Trees | null | undefined): void { trees = next ?? {}; reconcile(); },
    nudge(): { ready: boolean; activeCount: number } {
      reconcile();
      // "Retry network": look again, even when no change announced the waiting request
      for (const gateway of gateways.values()) void gateway.tick?.().catch(error => onError?.(error, 'scan'));
      return { ready: Boolean(owner || deviceKey), activeCount: gateways.size };
    },
    stop(): void { reset(); owner = null; },
  };
}

const hostOf = (origin: string): string => { try { return new URL(origin).host; } catch { return String(origin); } };

/** The question, in plain words: who asks, for what, and what happens to the answer. */
export function approvalText({ origin, method, program, pid, url, urls = [], canRemember }: Omit<ApprovalRequest, 'program' | 'pid' | 'url'> & Partial<ApprovalRequest>) {
  const site = hostOf(origin);
  const who = program ?? 'A program';
  const many = urls.length > 1;
  const what = canRemember ? `download ${many ? `${urls.length} files ` : ''}from ${site}` : `send data to ${site} (${method})`;
  return {
    title: canRemember ? `Allow ${who} to use the network?` : `Allow ${who} to send data?`,
    lead: `${who}${pid ? ` (${pid})` : ''}, which you started, wants to ${what}.`,
    detail: url ?? origin,
    // The rest of what one answer releases
    more: many ? { label: `and ${urls.length - 1} more`, urls: urls.slice(1) } : null,
    note: `Your browser makes ${many ? `these ${urls.length} requests` : 'this one request'} directly to the site, without cookies or saved logins. ` +
      'The answer is saved in this page, so everyone here sees the same result.',
    always: canRemember ? `Always allow ${site}` : null,
  };
}

/** `ask` for createApprover, as a dialog (desktop-design.ts `openDialog`). */
export function askWithDialog({ openDialog, doc = globalThis.document, onManage = null }: { openDialog: OpenDialog; doc?: Document; onManage?: (() => unknown) | null }) {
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
    body.push(p('egress-note', text.note));
    if (onManage) {
      const manage = doc.createElement('button');
      manage.type = 'button';
      manage.className = 'os-btn ghost sm';
      manage.textContent = 'Network access you allowed…';
      manage.addEventListener('click', () => onManage());
      body.push(manage);
    }
    const actions: NonNullable<NonNullable<Parameters<OpenDialog>[0]>['actions']> = [{ text: 'Don’t allow', value: 'deny' }];
    if (text.always) actions.push({ text: text.always, value: 'always' });
    actions.push({ text: 'Allow once', variant: 'primary', value: 'once' });
    const { closed } = openDialog({ title: text.title, body, actions, label: text.title });
    const value = await closed;
    return value === 'once' || value === 'always' ? value : 'deny';
  };
}

/** "Network access you allowed": every remembered site, with when and for what, and Revoke. */
export function showApprovals({ memory, openDialog, doc = globalThis.document }: { memory: ReturnType<typeof approvalMemory>; openDialog: OpenDialog; doc?: Document }) {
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
  const off = memory.onChange(render);
  const intro = doc.createElement('p');
  intro.textContent = 'Programs you start may download from these sites without asking. Revoke one to be asked again. Sending data always asks.';
  const dialog = openDialog({ title: 'Network access you allowed', body: [intro, list], actions: [{ text: 'Done', value: 'done' }] });
  void dialog.closed.then(off);
  return dialog;
}

export interface DesktopEgressOptions {
  session: Session;
  simulate: PageSimulate;
  storage: Store | null | undefined;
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
export function desktopEgress({ session, simulate, storage, procTopic = 'procs', onError = null }: DesktopEgressOptions) {
  let mounted: MountedEgress | null = null;
  let loading: Promise<MountedEgress> | null = null;
  let owner: string | null = null;
  let stopped = false;
  let trees: Trees = {};
  const load = () => (loading ??= Promise.all([import('@chronolog/wasm-os/http'), import('./desktop-design.ts')]).then(([http, design]) => {
    let egress: ReturnType<typeof mountEgress>;
    const manage = () => showApprovals({ memory: egress.memory, openDialog: design.openDialog });
    const sessionIds = session as { identity?: { id?: string }; id?: string; publicKeyHex?: string };
    egress = mountEgress({
      session, simulate, storage, procTopic,
      deviceKey: sessionIds?.identity?.id ?? sessionIds?.id ?? session?.publicKeyHex ?? null,
      createEgressGateway: http.createEgressGateway,
      ask: askWithDialog({ openDialog: design.openDialog, onManage: manage }),
      onError: error => onError?.(error),
    });
    egress.setTrees(trees);
    if (owner) egress.setOwner(owner);
    mounted = { egress, manage };
    return mounted;
  }));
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
    showApprovals: () => load().then(m => m.manage()),
    stop(): void { stopped = true; mounted?.egress.stop(); },
  };
}
