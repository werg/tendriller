import { resolveDesktopDomain } from './domain-id.mjs';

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
//   askWithDialog / showApprovals    the dialogs (desktop-design.mjs primitives)

/** @import { GatewayApp, HttpApproval, HttpJournal, HttpJournalRow, CreateEgressGatewayOptions } from '@chronolog/wasm-os/http' */
/** @typedef {Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>} Store page storage */
/** @typedef {import('./page.mjs').DesktopSession} Session */
/** @typedef {(submission: import('@chronolog/wasm-os/shapes').LogSubmission) => ReturnType<GatewayApp['simulate']>} Simulate */
/** @typedef {(scope: 'shared', submission: Parameters<Simulate>[0]) => ReturnType<Simulate>} PageSimulate the page's `sandbox.simulate` */
/** A question for the person. `urls`: every address one answer releases, all of `origin`; `url` is the first. @typedef {{ origin: string, method: string, program: string | null, pid: string | null, url: string | null, urls?: readonly string[], canRemember: boolean }} ApprovalRequest */
/** @typedef {(request: ApprovalRequest) => Promise<string>} Ask resolves to 'once', 'always' or 'deny' */
/** A process as far as the gateway's owner is matched. @typedef {Partial<import('@chronolog/wasm-os/shapes').ProcRecord> & { ownerKey?: string }} OwnedProc */
/** @typedef {Record<string, Record<string, OwnedProc> | null | undefined>} Trees */
/** @typedef {typeof import('./desktop-design.mjs').openDialog} OpenDialog */

const MEMORY_KEY = 'egress-approvals:v1';
const JOURNAL_PREFIX = 'egress-journal:v1:';
const SAFE_METHODS = new Set(['GET', 'HEAD']);

const parse = (/** @type {string} */ text) => { try { return /** @type {unknown} */ (JSON.parse(text)); } catch { return null; } };

/** @typedef {{ origin: string, program?: string | null, at?: number }} Approved a remembered site */

/**
 * The sites this profile always allows, in `storage` (a Web Storage-shaped object).
 * @param {Store | null | undefined} storage
 * @param {{ now?: () => number }} [options]
 */
export function approvalMemory(storage, { now = () => Date.now() } = {}) {
  const read = () => {
    const rows = parse(storage?.getItem(MEMORY_KEY) ?? 'null');
    return Array.isArray(rows) ? /** @type {(Approved | null | undefined)[]} */ (rows).filter(/** @returns {row is Approved} */ row => typeof row?.origin === 'string') : [];
  };
  const write = (/** @type {Approved[]} */ rows) => { try { storage?.setItem(MEMORY_KEY, JSON.stringify(rows)); } catch { /* Storage full or closed. */ } };
  /** @type {Set<() => unknown>} */
  const listeners = new Set();
  const changed = () => { for (const listener of listeners) try { listener(); } catch {} };
  return {
    /** Remembered sites, newest first: `{ origin, program, at }`. */
    list: () => read().sort((a, b) => (b.at ?? 0) - (a.at ?? 0)),
    remembered: (/** @type {string} */ origin) => read().some(row => row.origin === origin),
    remember(/** @type {string} */ origin, /** @type {string | null} */ program = null) {
      write([...read().filter(row => row.origin !== origin), { origin, program, at: now() }]);
      changed();
    },
    revoke(/** @type {string} */ origin) {
      const rows = read();
      const kept = rows.filter(row => row.origin !== origin);
      if (kept.length !== rows.length) { write(kept); changed(); }
    },
    onChange(/** @type {() => unknown} */ listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

/**
 * The gateway's `approve`: a remembered site answers 'origin' without asking (downloads only);
 * otherwise `ask(request)` resolves to 'once', 'always' or 'deny'. One question at a time, so a
 * burst of requests (pip's index page, then its files) never stacks dialogs; a site allowed
 * always while others waited answers them too.
 * @param {{ memory: Pick<ReturnType<typeof approvalMemory>, 'remembered' | 'remember'>, ask: Ask }} options
 */
export function createApprover({ memory, ask }) {
  /** @type {Promise<unknown>} */
  let queue = Promise.resolve();
  return /** @param {{ origin: string, method?: string, program?: string | null, pid?: string | null, url?: string | null, urls?: readonly string[] }} request */ function approve({ origin, method = 'GET', program = null, pid = null, url = null, urls = url === null ? [] : [url] }) {
    const verb = String(method || 'GET').toUpperCase();
    const download = SAFE_METHODS.has(verb);
    const turn = queue.then(/** @returns {Promise<HttpApproval>} */ async () => {
      if (download && memory.remembered(origin)) return 'origin';
      let choice;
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
export function programLabel(/** @type {{ argv?: unknown, pid?: unknown } | null | undefined} */ proc) {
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
 * @param {Session & { session?: unknown }} session
 * @param {{ simulate: PageSimulate }} page
 * @returns {GatewayApp}
 */
export function egressApp(session, { simulate }) {
  return {
    get logId() { return session.logId; },
    get publicKeyHex() { return session.publicKeyHex; },
    // The cast: the OS package's types name their own copy of peer-session's LogSession
    ...(session.session ? { session: /** @type {GatewayApp['session']} */ (/** @type {unknown} */ (session.session)) } : {}),
    content: session.content,
    async query(/** @type {string} */ topic, /** @type {unknown} */ input) {
      const view = await session.readView();
      try { return await view.query(topic, input); } finally { await view.release?.(); }
    },
    simulate: (/** @type {Parameters<Simulate>[0]} */ submission) => simulate('shared', submission),
    submit: (/** @type {Parameters<Session['submit']>[0]} */ submission) => session.submit(submission),
    onChange: (/** @type {Parameters<Session['onChange']>[0]} */ listener) => session.onChange(listener),
    // Which deliveries are final, so the journal can drop their rows
    get operations() { return session.operations; },
  };
}

/**
 * The gateway's journal in page storage: a dispatch mark before a request leaves and its receipt
 * after, so a reload neither fetches a write twice nor forgets a response. Keeps the newest
 * `keep` rows.
 * @param {Store | null | undefined} storage
 * @param {{ keep?: number, now?: () => number }} [options]
 * @returns {HttpJournal}
 */
export function storageJournal(storage, { keep = 128, now = () => Date.now() } = {}) {
  const keyOf = (/** @type {string} */ key) => JOURNAL_PREFIX + key;
  const index = () => {
    const rows = parse(storage?.getItem(JOURNAL_PREFIX + 'index') ?? 'null');
    return Array.isArray(rows) ? /** @type {{ key: string, at: number }[]} */ (rows) : [];
  };
  return {
    async get(key) { return /** @type {HttpJournalRow | null} */ (parse(storage?.getItem(keyOf(key)) ?? 'null')); },
    async set(key, value) {
      try {
        // Without storage this throws, and is caught
        const store = /** @type {Store} */ (storage);
        store.setItem(keyOf(key), JSON.stringify(value));
        const rows = [...index().filter(row => row.key !== key), { key, at: now() }];
        for (const old of rows.splice(0, Math.max(0, rows.length - keep))) store.removeItem(keyOf(old.key));
        store.setItem(JOURNAL_PREFIX + 'index', JSON.stringify(rows));
      } catch { /* Storage full or closed: the gateway still works, as with a memory journal. */ }
    },
    async delete(key) {
      try {
        const store = /** @type {Store} */ (storage);
        store.removeItem(keyOf(key));
        store.setItem(JOURNAL_PREFIX + 'index', JSON.stringify(index().filter(row => row.key !== key)));
      } catch {}
    },
    async keys() { return index().map(row => row.key); },
  };
}

/**
 * Run one gateway for this device's own processes on the shared workspace. `setOwner(owner)`
 * (the account id the process tree records, or this device's key without an account) starts it,
 * and starts a new one when the owner changes; `stop()` ends it. `createEgressGateway` is
 * passed in so this module loads without the OS package.
 * @param {object} options
 * @param {Session} options.session
 * @param {PageSimulate} options.simulate
 * @param {Store | null | undefined} options.storage
 * @param {typeof import('@chronolog/wasm-os/http').createEgressGateway} options.createEgressGateway
 * @param {Ask} options.ask
 * @param {string} [options.procTopic]
 * @param {string | null} [options.deviceKey]
 * @param {CreateEgressGatewayOptions['onError']} [options.onError]
 * @param {CreateEgressGatewayOptions['onReceipt']} [options.onReceipt]
 * @param {Partial<CreateEgressGatewayOptions>} [options.gatewayOptions]
 */
export function mountEgress({ session, simulate, storage, createEgressGateway, ask, procTopic = 'procs', deviceKey = null, onError, onReceipt, gatewayOptions = {} }) {
  const memory = approvalMemory(storage);
  const approve = createApprover({ memory, ask });
  const app = egressApp(session, { simulate });
  const journal = storageJournal(storage);
  /** @type {Map<string, ReturnType<typeof import('@chronolog/wasm-os/http').createEgressGateway>>} */
  const gateways = new Map();
  /** @type {string | null} */
  let owner = null;
  /** @type {Trees | null} */
  let trees = {};
  const reset = () => {
    for (const gateway of gateways.values()) gateway.stop();
    gateways.clear();
  };
  const matchesOwner = (/** @type {OwnedProc | null | undefined} */ proc) => Boolean(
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
    /** @type {Map<string, { topic: string, effectiveOwner: string }>} */
    const wanted = new Map();
    if (family) {
      for (const [topic, procs] of Object.entries(trees ?? {})) {
        for (const proc of Object.values(procs ?? {})) {
          if (!matchesOwner(proc)) continue;
          // One of them matched
          const effectiveOwner = /** @type {string} */ (proc.owner || owner || deviceKey);
          wanted.set(`${topic}\0${effectiveOwner}`, { topic, effectiveOwner });
        }
      }
    } else if (owner || deviceKey) {
      const effectiveOwner = /** @type {string} */ (owner || deviceKey);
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
    setOwner(/** @type {unknown} */ next) {
      if (typeof next !== 'string' || !next || next === owner) return;
      owner = next;
      reconcile();
    },
    setTrees(/** @type {Trees | null | undefined} */ next) { trees = next ?? {}; reconcile(); },
    nudge() {
      reconcile();
      // "Retry network": look again, even when no change announced the waiting request
      for (const gateway of gateways.values()) void gateway.tick?.().catch(error => onError?.(error, 'scan'));
      return { ready: Boolean(owner || deviceKey), activeCount: gateways.size };
    },
    stop() { reset(); owner = null; },
  };
}

const hostOf = (/** @type {string} */ origin) => { try { return new URL(origin).host; } catch { return String(origin); } };

/** The question, in plain words: who asks, for what, and what happens to the answer. */
export function approvalText(/** @type {Omit<ApprovalRequest, 'program' | 'pid' | 'url'> & Partial<ApprovalRequest>} */ { origin, method, program, pid, url, urls = [], canRemember }) {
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

/**
 * `ask` for createApprover, as a dialog (desktop-design.mjs `openDialog`).
 * @param {{ openDialog: OpenDialog, doc?: Document, onManage?: (() => unknown) | null }} options
 */
export function askWithDialog({ openDialog, doc = globalThis.document, onManage = null }) {
  return async (/** @type {ApprovalRequest} */ request) => {
    const text = approvalText(request);
    const p = (/** @type {string | null} */ cls, /** @type {string} */ content) => { const node = doc.createElement('p'); if (cls) node.className = cls; node.textContent = content; return node; };
    const detail = doc.createElement('code');
    detail.className = 'egress-url';
    detail.textContent = text.detail;
    /** @type {HTMLElement[]} */
    const body = [p(null, text.lead), detail];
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
    /** @type {NonNullable<NonNullable<Parameters<OpenDialog>[0]>['actions']>} */
    const actions = [{ text: 'Don’t allow', value: 'deny' }];
    if (text.always) actions.push({ text: text.always, value: 'always' });
    actions.push({ text: 'Allow once', variant: 'primary', value: 'once' });
    const { closed } = openDialog({ title: text.title, body, actions, label: text.title });
    const value = await closed;
    return value === 'once' || value === 'always' ? value : 'deny';
  };
}

/**
 * "Network access you allowed": every remembered site, with when and for what, and Revoke.
 * @param {{ memory: ReturnType<typeof approvalMemory>, openDialog: OpenDialog, doc?: Document }} options
 */
export function showApprovals({ memory, openDialog, doc = globalThis.document }) {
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
      meta.textContent = `${row.program ? `for ${row.program}, ` : ''}${new Date(/** @type {number} rows are remembered with their time */ (row.at)).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`;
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

/**
 * The Desktop's egress, ready before the OS package loads: `setOwner(owner)` loads the gateway
 * and the dialogs on first use and (re)starts it for that owner; `showApprovals()` opens the
 * list of allowed sites; `stop()` ends it (page hide).
 * @param {{ session: Session, simulate: PageSimulate, storage: Store | null | undefined, procTopic?: string, onError?: ((error: unknown) => unknown) | null }} options
 */
export function desktopEgress({ session, simulate, storage, procTopic = 'procs', onError = null }) {
  /** @typedef {{ egress: ReturnType<typeof mountEgress>, manage: () => unknown }} Mounted */
  /** @type {Mounted | null} */
  let mounted = null;
  /** @type {Promise<Mounted> | null} */
  let loading = null;
  /** @type {string | null} */
  let owner = null;
  let stopped = false;
  /** @type {Trees} */
  let trees = {};
  const load = () => (loading ??= Promise.all([import('@chronolog/wasm-os/http'), import('./desktop-design.mjs')]).then(([http, design]) => {
    /** @type {ReturnType<typeof mountEgress>} */
    let egress;
    const manage = () => showApprovals({ memory: egress.memory, openDialog: design.openDialog });
    egress = mountEgress({ session, simulate, storage, procTopic, deviceKey: /** @type {{ identity?: { id?: string }, id?: string, publicKeyHex?: string }} */ (session)?.identity?.id ?? /** @type {{ id?: string }} */ (session)?.id ?? session?.publicKeyHex ?? null,
      createEgressGateway: http.createEgressGateway,
      ask: askWithDialog({ openDialog: design.openDialog, onManage: manage }),
      onError: error => onError?.(error) });
    egress.setTrees(trees);
    if (owner) egress.setOwner(owner);
    mounted = { egress, manage };
    return mounted;
  }));
  return {
    setOwner(/** @type {unknown} */ next) {
      if (stopped || typeof next !== 'string' || !next || next === owner) return;
      owner = next;
      void load().then(m => { if (!stopped) m.egress.setOwner(owner); }).catch(error => onError?.(error));
    },
    setTrees(/** @type {Trees} */ next) { trees = next; mounted?.egress.setTrees(next); },
    nudge() {
      if (mounted) return mounted.egress.nudge();
      if (owner) void load().then(m => { if (!stopped) { m.egress.setTrees(trees); m.egress.setOwner(owner); m.egress.nudge(); } }).catch(error => onError?.(error));
      return { ready: false, activeCount: 0 };
    },
    showApprovals: () => load().then(m => m.manage()),
    stop() { stopped = true; mounted?.egress.stop(); },
  };
}
