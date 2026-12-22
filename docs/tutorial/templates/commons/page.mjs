import { mountProcesses } from './processes.mjs';
import { adoptTokens } from '@tendriller/kit/ui/foundation';
import { openBrowserOwner } from '@tendriller/core/browser-owner';
// Build, preview and publish load their code on first use, not for every reader
const loadBuildTools = () => Promise.all([import('@tendriller/core/os-bridge'), import('@tendriller/core/sandbox-build')])
  .then(([bridge, build]) => ({ ...bridge, ...build }));
import { createLiveView } from '@chronolog/peer-session/browser';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { liveViewKey, liveViewStorage } from '@tendriller/kit/helpers/persisted-view';
import { untilLocalOpen } from '@tendriller/kit/helpers/page-element';
import { presencePeople } from '@tendriller/kit/helpers/presence';

// The page wears the kit's tokens; its amber accent comes from <meta name="theme-color">.
adoptTokens(document);
/** A claimed `/home/<name>` with its Linux user's account. @typedef {{ name: string, displayName: string | null, at: number, owner: string | null }} Home */
/** @typedef {{ id: string, by: string, displayName: string | null, text: string, at: number }} Post A wall post. */
/** @typedef {{ name: string, path: string, kind: string, size: number }} DirEntry */
/** A command as os/commons keeps it. @typedef {{ cmd?: string, argv?: string[], cwd?: string | null }} KeptCommand */
/** @typedef {{ exitCode?: number, stdout?: string, stderr?: string, cwd?: string, user?: string }} CommandResult */
/**
 * The parts of os/commons's state the page shows.
 * @typedef {object} MachineState
 * @property {Record<string, { user: string }>} [accounts] By principal.
 * @property {number} [commands]
 * @property {Record<string, unknown>} [packages]
 * @property {{ operationId: string, result?: CommandResult, command?: KeptCommand, user?: string, timeMs?: number }[]} [results]
 */
/** A file shown in place, its text null when it is not text. @typedef {{ path: string, text: string | null }} ShownFile */
/** What the page shows, derived from one captured view. */
/**
 * @typedef {object} CommonsView
 * @property {Home[]} homes
 * @property {Post[]} wall Newest first.
 * @property {DirEntry[]} shared
 * @property {{ plan: string | null, files: DirEntry[] } | null} mine
 * @property {Parameters<ReturnType<typeof mountProcesses>>[0]} [processes]
 * @property {Record<string, MachineState | null>} machines
 * @property {{ name: string, plan: string | null, files: DirEntry[], shown: ShownFile | null } | null} finger
 * @property {ShownFile | null} [sharedShown]
 */
/** A command this browser ran, kept in local storage. @typedef {{ machine: string, cmd: string, cwd: string, operationId: string, at: number, error?: string, ephemeralResult?: CommandResult }} Run */
/** One transcript row. @typedef {{ id: string, pending?: boolean, error?: string | null, result?: CommandResult | null, ephemeral?: boolean, command: { text: string, cwd: string | null } | null, user: string | null, at: number | null, mine: boolean }} Entry */
/** @typedef {import('@chronolog/peer-session').LogReadView} ReadView */

/** @param {string} id @returns {PageElement} */
const $ = id => /** @type {PageElement} */ (document.getElementById(id));
/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {Partial<Omit<HTMLElementTagNameMap[K], 'style'>> & { style?: string }} [props]
 * @param {...(Node | string | null)} children
 * @returns {HTMLElementTagNameMap[K]}
 */
const node = (tag, props = {}, ...children) => {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...children.filter(c => c !== null && c !== undefined));
  return el;
};
const FILE_NAME = /^[A-Za-z0-9._-]{1,120}$/;
/** @typedef {{ driveOutput?: { commands?: unknown[] }, staged?: { topics?: object }, results?: Array<{ result?: { exitCode?: number, stdout?: string, stderr?: string, cwd?: string } }> }} OsSimState What a simulated OS command leaves: its drive output, its staged writes and its results. */
const COMMONS = 'commons';
const SOURCE_TOPIC = 'source/commons';
const OUTPUT_LINES = 14;
const WAIT_NOTE_MS = 120_000;
/** What a person typed and where, from a command as os/commons kept it. */
const commandText = (/** @type {KeptCommand | undefined} */ command) => {
  if (!command) return null;
  return { text: command.cmd ?? (command.argv ?? []).join(' '), cwd: command.cwd ?? null };
};
/** Extract stdout and structured working directory from an os/commons result. */
const splitCwd = (/** @type {CommandResult | string | null | undefined} */ resultOrStdout) => {
  if (resultOrStdout && typeof resultOrStdout === 'object') {
    const out = typeof resultOrStdout.stdout === 'string' ? resultOrStdout.stdout : '';
    const cwd = typeof resultOrStdout.cwd === 'string' && resultOrStdout.cwd.startsWith('/') ? resultOrStdout.cwd : null;
    return { out, cwd };
  }
  return { out: typeof resultOrStdout === 'string' ? resultOrStdout : '', cwd: null };
};

const ago = (/** @type {number} */ ms) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : new Date(ms).toLocaleDateString();
};

const readText = async (/** @type {ReadView} */ view, /** @type {string} */ path) => /** @type {{ text?: string | null } | null} */ (await view.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } }))?.text ?? null;
/** @param {ReadView} view @param {string} path @returns {Promise<DirEntry[]>} */
const readdir = async (view, path) => {
  const entries = await view.query('vfs', { query: 'readdir', arguments: { path } });
  return (/** @type {{ path: string, kind: string, size?: number }[]} */ (Array.isArray(entries) ? entries : [])).map(e => ({ name: e.path.slice(e.path.lastIndexOf('/') + 1), path: e.path, kind: e.kind, size: e.size ?? 0 }))
    .sort((a, b) => a.name.localeCompare(b.name));
};

async function boot() {
  const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
  await untilLocalOpen();
  const title = configuration.params?.title || 'Commons';
  $('title').textContent = title;
  document.title = title;
  // Signing in goes through the service and comes back to this same keyed page, signed in on it
  const key = /\/s\/([a-z0-9]+)\//.exec(location.pathname)?.[1] ?? null;
  const signInUrl = configuration.serviceOrigin && configuration.pageId
    ? new URL(`/auth/page?tendril=${encodeURIComponent(configuration.pageId)}${key ? `&key=${key}&host=${encodeURIComponent(location.hostname)}` : '&bare=1'}`, configuration.serviceOrigin).href : null;

  const attachment = await openBrowserOwner({
    workerUrl: new URL('./worker.mjs', import.meta.url), profileId: browserProfileId(configuration.applicationId),
    applicationId: configuration.applicationId, configuration: /** @type {import('@tendriller/core/browser-owner').BrowserPageConfiguration} */ (configuration), timeoutMs: 30_000,
    onRetry: ({ delayMs }) => { $('status').textContent = `Can't reach the server. Trying again in ${Math.ceil(delayMs / 1000)} s.`; },
  });
  const session = attachment.session;
  const showProcesses = mountProcesses($('processes'), session);

  // Your home is the one this browser claimed (a claim by its owner succeeds again on any device)
  const homeKey = `commons-home:${configuration.pageId}`;
  let myName = localStorage.getItem(homeKey);
  let member = Boolean(session.status?.canAuthor);
  let names = /** @type {{ account?: string | null, guestWrites?: boolean, signedIn?: boolean } | null} */ (null);
  let fingered = /** @type {string | null} */ (null), shown = /** @type {string | null} */ (null);
  let data = /** @type {CommonsView} */ ({ homes: [], wall: [], shared: [], mine: null, machines: {}, finger: null });

  const canWrite = () => member || Boolean(names?.guestWrites);
  const signedIn = () => member || Boolean(names?.signedIn);

  // Wasm-native OS reducer (`os/<name>`)
  const topicOf = (/** @type {string} */ name) => `os/${name}`;
  const machineOf = async (/** @type {ReadView} */ view, /** @type {string} */ name) => {
    try {
      const state = await view.query(topicOf(name), null);
      if (state && typeof state === 'object') return /** @type {MachineState} */ (state);
    } catch {}
    return null;
  };
  // Live ephemeral presence over session.signals (zero log writes!)
  /** @template T @param {string} key @param {T} fallback @returns {T} */
  const stored = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback; } catch { return fallback; } };
  // The commands this browser ran, by operation id: shown while they run, and with their text
  // where the machine keeps only results
  const runsKey = `commons-runs:${configuration.pageId}`;
  let runs = stored(runsKey, /** @type {Run[]} */ ([]));
  const keepRuns = () => { runs = runs.slice(-60); localStorage.setItem(runsKey, JSON.stringify(runs)); };
  // The shared Wasm OS (`os/commons`):
  // - `fresh`: shared machine (read-only commands auto-run ephemerally; writes commit atomically)
  // - `local`: a local ephemeral branch (`session.branch({ domain: 'os' })`) kept only in this tab
  //   until you choose to publish or reset it
  const modeKey = `commons-mode:${configuration.pageId}`;
  const machine = COMMONS;
  const savedMode = localStorage.getItem(modeKey);
  let mode = savedMode === 'local' ? 'local' : 'fresh';
  let localBranch = /** @type {Awaited<ReturnType<typeof session.branch>> | null} */ (null);
  /** @type {Entry[]} */
  let localEntries = [];
  let localBusy = false;
  const ensureLocalBranch = async () => {
    if (!localBranch) localBranch = await session.branch({ domain: 'os' });
    return localBranch;
  };
  const resetLocalBranch = async () => {
    if (localBranch) { await localBranch.close().catch(() => {}); localBranch = null; }
    localEntries = [];
    render();
  };
  const publishLocalBranch = async () => {
    if (!localBranch || localBranch.pending.length === 0 || localBusy) return;
    localBusy = true; render();
    try {
      const ops = await localBranch.publish({ attest: true });
      const refused = [];
      for (const op of ops) {
        const done = await op.materialized();
        if (done.outcome !== 'accepted') {
          const [code, detail = null] = String(done.rejectionCode ?? 'refused').split(/: (.*)/s);
          refused.push(explain({ code, message: detail ? `${code}: ${detail}` : code }));
        }
      }
      if (localBranch.pending.length === 0) localEntries = [];
      await live.refresh();
      say(refused.length ? `Published with refusals: ${refused.join('; ')}.` : '');
    } catch (error) {
      say(`Could not publish local runs: ${explain(error)}.`);
    } finally {
      localBusy = false; render();
    }
  };
  const cwdKey = (/** @type {string} */ name) => `commons-cwd:${configuration.pageId}:${name}`;
  const homeDir = () => myName ? `/mnt/home/${myName}` : '/mnt';
  const cwdOf = (/** @type {string} */ name) => localStorage.getItem(cwdKey(name)) || homeDir();
  const expanded = new Set();
  /** The last build, or a staged shell preview (`shell`). @typedef {Partial<import('@tendriller/core/sandbox-build').SandboxBuildResult> & { shell?: boolean, branch?: string }} LastBuild */
  let lastBuild = /** @type {LastBuild | null} */ (null);
  let buildBusy = false;

  /** @param {ReadView} view @returns {Promise<CommonsView>} */
  async function derive(view) {
    const [commons, processes, rawHomes, board, shared, sharedShownText] = await Promise.all([
      machineOf(view, COMMONS),
      view.query('procs', { query: 'tree', arguments: {} }).catch(() => null),
      view.query('vfs', { query: 'homes', arguments: {} }).catch(() => null),
      view.query('wall', { query: 'wall', arguments: null }).catch(() => null),
      readdir(view, '/shared').catch(() => []),
      shown && shown.startsWith('/shared/') ? readText(view, shown).catch(() => null) : null,
    ]);
    // A home's owner is its Linux user on the commons machine (principal -> user there)
    const ownerOf = Object.fromEntries(Object.entries(commons?.accounts ?? {}).map(([principal, a]) => [a.user, principal]));
    const homes = (/** @type {Omit<Home, 'owner'>[] | null} */ (rawHomes) ?? []).map(h => ({ ...h, owner: ownerOf[h.name] ?? null }));
    const wall = /** @type {{ posts?: Post[] } | null} */ (board)?.posts ?? [];
    const own = myName && homes.some(h => h.name === myName) ? myName : null;
    const fingerTarget = fingered && homes.some(h => h.name === fingered) ? fingered : null;
    const [ownPlan, ownFiles, fingerPlan, fingerFiles, fingerShownText] = await Promise.all([
      own ? readText(view, `/home/${own}/.plan`) : null,
      own ? readdir(view, `/home/${own}/public`) : null,
      fingerTarget ? readText(view, `/home/${fingerTarget}/.plan`) : null,
      fingerTarget ? readdir(view, `/home/${fingerTarget}/public`) : null,
      fingerTarget && shown && shown.startsWith(`/home/${fingerTarget}/`) ? readText(view, shown) : null,
    ]);
    const mine = own ? { plan: ownPlan, files: ownFiles ?? [] } : null;
    const machines = { [COMMONS]: commons };
    const finger = fingerTarget
      ? {
          name: fingerTarget,
          plan: fingerPlan,
          files: fingerFiles ?? [],
          shown: shown && shown.startsWith(`/home/${fingerTarget}/`) ? { path: shown, text: fingerShownText } : null,
        }
      : null;
    return {
      homes, wall, shared, mine, processes: /** @type {CommonsView['processes']} */ (processes), machines, finger,
      sharedShown: shown && shown.startsWith('/shared/') ? { path: shown, text: sharedShownText } : null,
    };
  }

  /** @param {string} command @param {{ path?: string, from?: string, to?: string, text?: string, mediaType?: string }} args */
  async function write(command, args) {
    const op = await session.write('vfs', command, { command, arguments: args });
    const done = await op.materialized();
    if (done.outcome === 'accepted') return;
    // A rejection reads `code: detail`
    const [code, detail = null] = String(done.rejectionCode ?? 'refused').split(/: (.*)/s);
    const error = Object.assign(new Error(detail ? `${code}: ${detail}` : code), { code, detail });
    // This browser took a home for its own that the log says is not: forget it, ask again
    if (error.code === 'commons:not_yours' && myName && String(args.path ?? args.to ?? '').startsWith(`/home/${myName}/`)) {
      localStorage.removeItem(homeKey);
      myName = null;
      void live.refresh();
    }
    throw error;
  }
  // Several topics in one fact: all of it happens, or none
  /** @typedef {Parameters<typeof session.submit>[0] extends { updates?: infer U } ? NonNullable<U> : never} Updates */
  /** @param {Updates} updates */
  async function submitAll(updates) {
    const op = await session.submit({ operationId: `commons.${crypto.randomUUID()}`, updates });
    const done = await op.materialized();
    if (done.outcome === 'accepted') return;
    const [code, detail = null] = String(done.rejectionCode ?? 'refused').split(/: (.*)/s);
    throw Object.assign(new Error(detail ? `${code}: ${detail}` : code), { code, detail });
  }
  // Claim a home: with the commons machine up, the home's name is your Linux user there, taken in
  // the same fact (on another device of yours, you have the user already: the home alone)
  /** @param {string} name */
  async function claim(name) {
    const home = { topic: 'vfs', command: 'claimHome', input: { command: 'claimHome', arguments: { name } } };
    if (!data.machines?.[COMMONS]) throw Object.assign(new Error('commons:machine_starting'), { code: 'commons:machine_starting' });
    // The commons' `home-claimed` hook, when it has one, runs in the claim itself, as the new user
    const hook = await hookParts('home-claimed', [name]);
    const topic = topicOf(COMMONS);
    try {
      await submitAll([{ topic, command: 'account', input: { name } }, home, ...hook]);
    } catch (error) {
      if (codeOf(error) !== 'os:already_has_account') throw error;
      await submitAll([home, ...hook]);
    }
  }

  // Hooks: scripts in /system/hooks/<event> on the drive (administrators' files: a hook runs as
  // whoever triggers it, so nobody else may plant one), run on the commons machine by the person
  // whose operation the event is, as their own Linux user, with the event's details as arguments. Their output is in the transcript like any command's. Only an executable hook
  // costs a run; with none, nothing runs.
  /** @param {string} event @param {string[]} args */
  async function hookParts(event, args) {
    const view = await session.readView();
    let entry = null;
    try { entry = /** @type {{ kind?: string, mode?: number } | null} */ (await view.query('vfs', { query: 'stat', arguments: { path: `/system/hooks/${event}` } })); } catch {} finally { view.release?.(); }
    if (!entry || entry.kind !== 'file' || ((entry.mode ?? 0o644) & 0o111) === 0) return [];
    const topic = topicOf(COMMONS);
    return [
      { topic, command: 'run', input: { command: { argv: ['/bin/sh', '-c', 'h=/mnt/system/hooks/$1; shift; [ -x "$h" ] && exec "$h" "$@"', 'hook', event, ...args], name: `hook:${event}` } } },
      { topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } },
    ];
  }
  const say = (/** @type {string} */ text) => { $('note').textContent = text; $('note').hidden = !text; };

  const codeOf = (/** @type {unknown} */ error) => /** @type {{ code?: string } | null | undefined} */ (error)?.code;
  const explain = (/** @type {unknown} */ error) => /** @type {Record<string, string>} */ ({
    'commons:not_yours': 'that is someone else\'s home',
    name_taken: 'that name is taken',
    invalid_name: 'names are 2-31 of a-z, 0-9 and dashes, starting with a letter',
    sign_in_required: 'sign in first',
    too_fast: 'one post every 5 seconds',
    'commons:user_first': 'you have another name on the commons machine: claim that one',
    'commons:machine_starting': 'the commons machine is still starting: try again in a minute',
    'os:name_taken': 'someone has that name on the commons OS',
    'os:invalid_name': 'that name is kept for the system',
    'os:no_account': 'claim a home first',
    'os:not_owner': 'only its owner runs commands here',
    'os:admin_only': 'only an administrator installs packages',
    'os:wasi:fuel_exhausted': 'the command ran too long',
  })[codeOf(error) ?? ''] ?? /** @type {{ message?: string } | null | undefined} */ (error)?.message ?? String(error);

  function showStatus() {
    const status = $('status');
    if (!signedIn()) {
      status.replaceChildren(signInUrl ? node('a', { href: signInUrl, textContent: 'Sign in' }) : 'Sign in', ' to claim a home and write on the wall. You can look around without.');
    } else if (!canWrite()) {
      status.textContent = 'This commons is read-only for you.';
    } else if (data.mine) {
      status.replaceChildren('You are ', node('code', { textContent: String(myName) }), '. Your home is ', node('code', { textContent: `/home/${myName}` }), '.');
    } else {
      status.textContent = 'Pick a name: it is your home here, /home/<name>, and your Linux user on every machine.';
    }
    $('claim').hidden = !signedIn() || !canWrite() || Boolean(data.mine);
    $('home').hidden = !data.mine;
    $('post-button').disabled = !signedIn() || !canWrite();
    $('shared-form').hidden = !signedIn() || !canWrite();
  }

  /**
   * @param {DirEntry[]} files
   * @param {{ onOpen?: (file: DirEntry) => void, onDelete?: (file: DirEntry) => void }} [options]
   */
  const fileList = (files, { onOpen, onDelete } = {}) => files.length
    ? files.map(f => node('li', {},
      node('a', { href: '#', textContent: f.kind === 'dir' ? `${f.name}/` : f.name, onclick: event => { event.preventDefault(); onOpen?.(f); } }),
      node('span', {}, node('span', { className: 'muted', textContent: f.kind === 'file' ? `${f.size} B` : '' }),
        onDelete ? node('button', { type: 'button', textContent: '×', title: 'Delete', style: 'margin-left:.4rem;padding:0 .4rem', onclick: () => onDelete(f) }) : null)))
    : [node('li', { className: 'empty', textContent: 'nothing yet' })];

  function render() {
    showProcesses(data.processes, member);
    showStatus();
    // Who is around: the page's one presence (each device's `who`), never a heartbeat of its own
    const online = new Set(presencePeople(session.presence.entries()).map(peer => peer.label).filter(Boolean));
    if (myName && document.visibilityState === 'visible') online.add(myName);
    $('online-count').textContent = `· ${online.size} around now`;
    const people = data.homes.slice().sort((a, b) => Number(online.has(b.name)) - Number(online.has(a.name)) || a.name.localeCompare(b.name));
    // Presence may change between pointerdown and click. Keep each person's
    // button and its children attached when updating the list in place.
    const list = $('people');
    const previous = new Map(Array.from(/** @type {HTMLCollectionOf<HTMLElement>} */ (list.children), button => [button.dataset.name, button]));
    for (const [index, { name, displayName, at }] of people.entries()) {
      let button = previous.get(name);
      if (!button) {
        button = node('button', { type: 'button', title: `finger ${name}`,
          onclick: () => { fingered = name; shown = null; void live.refresh(); },
        }, node('b', {}, node('span'), name), node('span'));
        button.dataset.name = name;
      }
      previous.delete(name);
      button.className = `person${name === myName ? ' me' : ''}`;
      /** @type {HTMLElement} */ (button.firstElementChild?.firstElementChild).className = `dot${online.has(name) ? ' on' : ''}`;
      const label = [displayName, online.has(name) ? 'around now' : `since ${ago(at)}`].filter(Boolean).join(' · ');
      const since = /** @type {HTMLElement} */ (button.lastElementChild);
      if (since.textContent !== label) since.textContent = label;
      if (list.children[index] !== button) list.insertBefore(button, list.children[index] ?? null);
    }
    for (const removed of previous.values()) removed.remove();
    if (!people.length) list.append(node('p', { className: 'empty', textContent: 'Nobody has claimed a home yet.' }));

    const finger = data.finger;
    $('finger').hidden = !finger;
    if (finger) {
      $('finger-title').textContent = `finger ${finger.name}${online.has(finger.name) ? ' · around now' : ''}`;
      $('finger-plan').textContent = finger.shown ? `${finger.shown.path}\n\n${finger.shown.text ?? '(not text)'}` : (finger.plan ?? `${finger.name} has no .plan.`);
      $('finger-files').replaceChildren(...fileList(finger.files, { onOpen: f => { shown = f.path; void live.refresh(); } }));
    }

    if (data.mine) {
      if (document.activeElement !== $('plan') && !$('plan').dataset.dirty) $('plan').value = data.mine.plan ?? '';
      $('public-path').textContent = `/home/${myName}/public/`;
      $('my-files').replaceChildren(...fileList(data.mine.files, {
        onOpen: f => { fingered = myName; shown = f.path; void live.refresh(); },
        onDelete: f => void write('delete', { path: f.path }).then(() => say('')).catch(error => say(`Not deleted: ${explain(error)}.`)),
      }));
    }

    renderMachines();

    $('wall').replaceChildren(...(data.wall.length ? data.wall.map(p => {
      const home = data.homes.find(h => h.owner === p.by);
      return node('li', {}, node('span', { className: 'who', textContent: home?.name ?? p.displayName ?? 'someone' }), p.text, node('time', { textContent: ago(p.at) }));
    }) : [node('li', { className: 'empty', textContent: 'The wall is empty.' })]));

    $('shared').replaceChildren(...fileList(data.shared, { onOpen: f => { shown = f.path; void live.refresh(); } }));
    if (data.sharedShown) $('shared').append(node('li', {}, node('pre', { className: 'plan', style: 'width:100%', textContent: data.sharedShown.text ?? '(not text)' })));
  }

  // A directory as a shell prompt shows it to `user`: their home is ~, someone else's ~name
  const short = (/** @type {string | null | undefined} */ path, /** @type {string | null | undefined} */ user = myName) => {
    const home = /^[/]mnt[/]home[/]([^/]+)(.*)$/u.exec(path ?? '');
    if (!home) return path ?? '';
    return `~${home[1] === user ? '' : home[1]}${home[2]}`;
  };

  function renderMachines() {
    const state = data.machines?.[machine] ?? null;
    const modeButtons = /** @type {const} */ ([['fresh', 'commons'], ['local', 'try locally']]).map(([m, label]) => node('button', {
      type: 'button', className: m === mode ? 'on' : '', textContent: label,
      onclick: () => { mode = m; localStorage.setItem(modeKey, m); render(); },
    }));
    const pendingCount = localBranch?.pending?.length ?? 0;
    if (mode === 'local' && pendingCount > 0) {
      modeButtons.push(
        node('button', { type: 'button', className: 'primary', disabled: localBusy, textContent: localBusy ? 'Publishing…' : `Publish (${pendingCount})`, onclick: () => void publishLocalBranch() }),
        node('button', { type: 'button', disabled: localBusy, textContent: 'Reset', onclick: () => void resetLocalBranch() }),
      );
    }
    $('machine-mode').replaceChildren(...modeButtons);
    $('machine-about').textContent = mode === 'local'
      ? 'Local ephemeral branch in this tab: commands run against the real machine and keep /tmp and drive writes between steps without touching the shared log. Publish them when you want to share, or reset.'
      : 'One shared Wasm-native machine (os/commons) for everyone: each person runs as their own user, /mnt is this drive, and read-only commands run ephemerally (~15 ms) without touching the shared log.';
    $('machine-state').textContent = mode === 'local'
      ? `· ${pendingCount} unpublished local command${pendingCount === 1 ? '' : 's'}`
      : state ? `· ${state.commands} command${state.commands === 1 ? '' : 's'} run` : '· not set up';
    $('machine-form').hidden = !signedIn() || !canWrite();
    $('machine-run').disabled = !state || (mode === 'local' && localBusy);
    $('machine-prompt').textContent = `${myName ?? 'you'}@${machine}${mode === 'local' ? '[local]' : ''}:${short(cwdOf(machine))}$`;
    const hasBuilder = Boolean(state?.packages?.['tendril-build']);
    $('builder-panel').hidden = !signedIn() || !canWrite() || !hasBuilder;
    if (hasBuilder && !$('build-dir').value) {
      $('build-dir').value = myName ? `/mnt/home/${myName}/app` : '/mnt/shared/app';
    }
    $('scaffold-app').disabled = buildBusy || !myName;
    $('build-app').disabled = buildBusy;
    $('load-shell-preview').hidden = !member;
    $('load-shell-preview').disabled = buildBusy;
    $('publish-app').hidden = !member;
    $('publish-app').disabled = buildBusy || !lastBuild?.ok;

    // In local mode show local branch entries; otherwise show the shared machine transcript
    const mineById = new Map(runs.filter(r => r.machine === machine).map(r => [r.operationId, r]));
    const results = state?.results ?? [];
    const seen = new Set(results.map(r => r.operationId));
    /** @type {Entry[]} */
    const entries = mode === 'local'
      ? localEntries
      : [
          ...results.map(r => {
            const own = mineById.get(r.operationId);
            return { id: r.operationId, result: r.result, command: commandText(r.command) ?? (own ? { text: own.cmd, cwd: own.cwd } : null),
              user: r.user ?? r.result?.user ?? null, at: r.timeMs ?? own?.at ?? null, mine: Boolean(own) };
          }),
          ...[...mineById.values()].filter(r => !seen.has(r.operationId)).map(r => ({
            id: r.operationId,
            pending: !r.error && !r.ephemeralResult,
            error: r.error ?? null,
            result: r.ephemeralResult ?? null,
            ephemeral: Boolean(r.ephemeralResult),
            command: { text: r.cmd, cwd: r.cwd },
            user: myName,
            at: r.at,
            mine: true,
          })),
        ];
    const box = $('transcript');
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    box.replaceChildren(...(entries.length ? entries.map(entry => {
      const { out, cwd } = splitCwd(entry.result);
      const text = `${out}${entry.result?.stderr ?? ''}`;
      const lines = text.split('\n');
      const long = lines.length > OUTPUT_LINES && !expanded.has(entry.id);
      const output = entry.error ? node('pre', { className: 'err', textContent: entry.error })
        : entry.pending ? node('pre', { className: 'wait', textContent: entry.at && Date.now() - entry.at > WAIT_NOTE_MS ? 'still running…' : 'running…' })
        : entry.result ? node('pre', { className: entry.result.exitCode === 0 ? '' : 'err', textContent: long ? lines.slice(0, OUTPUT_LINES).join('\n') : text || '' })
        : null;
      const meta = [entry.ephemeral ? 'local (read-only)' : null, entry.result && entry.result.exitCode !== 0 ? `exit ${entry.result.exitCode}` : null, entry.at ? ago(entry.at) : null].filter(Boolean).join(' · ');
      return node('div', { className: 'entry' },
        node('div', { className: 'line' },
          node('span', { className: `who${entry.mine ? ' me' : ''}`, textContent: `${entry.user ?? 'someone'}@${machine}:${short(entry.command?.cwd ?? cwd, entry.user) || '?'}$` }),
          node('span', { className: 'cmd', textContent: entry.command?.text ?? '(a command)' }),
          node('span', { className: 'meta', textContent: meta })),
        output,
        long ? node('button', { type: 'button', className: 'more', textContent: `show all ${lines.length} lines`, onclick: () => { expanded.add(entry.id); render(); } }) : null);
    }) : [node('div', { className: 'empty', textContent: mode === 'local' ? 'Try a command locally: nothing is sent to the shared log until you publish.' : state ? 'Nothing has run here yet.' : 'The machine is starting.' })]));
    if (atBottom) box.scrollTop = box.scrollHeight;
  }

  // Whether the page's source topic is bound. Its program runs on SQLite, so only someone running
  // a command asks (a visitor who only reads the commons loads no SQLite). Once bound it stays bound.
  let sourceBound = /** @type {boolean | null} */ (null);
  async function hasSource() {
    if (sourceBound) return true;
    const view = await session.readView();
    try { sourceBound = (await view.query(SOURCE_TOPIC, { kind: 'refs' }).catch(() => null)) !== null; } finally { view.release?.(); }
    return sourceBound;
  }

  /** @param {string} name @param {string} cmd */
  async function runOnMachine(name, cmd) {
    const topic = topicOf(name), cwd = cwdOf(name);
    const useSource = await hasSource();
    const operationId = `os.${crypto.randomUUID()}`;
    const runInput = {
      command: { cmd, cwd },
      ...(useSource ? { writes: [SOURCE_TOPIC] } : {}),
    };
    const updates = [
      { topic, command: 'run', input: runInput },
      { topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } },
      ...(useSource ? [{ topic: SOURCE_TOPIC, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } }] : []),
    ];
    if (mode === 'local') {
      const entry = /** @type {Entry} */ ({ id: operationId, pending: true, error: null, result: null, command: { text: cmd, cwd }, user: myName, at: Date.now(), mine: true });
      localEntries.push(entry); render();
      try {
        const branch = await ensureLocalBranch();
        const submitted = await branch.submit({ updates });
        entry.pending = false;
        if (!submitted.accepted) {
          const reason = submitted.outcomes.find(o => o.outcome !== 'accepted')?.reason ?? 'refused';
          entry.error = explain({ code: String(reason).split(': ')[0], message: reason });
        } else {
          const vmState = /** @type {MachineState | undefined} */ (submitted.states?.[topic]);
          const latest = Array.isArray(vmState?.results) ? vmState.results[vmState.results.length - 1] : null;
          entry.result = latest?.result ?? null;
          const moved = splitCwd(entry.result).cwd;
          if (moved) localStorage.setItem(cwdKey(name), moved);
        }
      } catch (error) {
        entry.pending = false;
        entry.error = explain(error);
      }
      render();
      return;
    }
    const run = /** @type {Run} */ ({ machine: name, cmd, cwd, operationId, at: Date.now() });
    runs.push(run); keepRuns(); render();
    try {
      // 1. Execution-proven auto-ephemeral reads for svelte Wasm OS (`os/commons`):
      //    simulate locally (~12 ms) and inspect the actual deterministic outputs. Commands that
      //    make zero drive or staged writes finish instantaneously without touching the shared log;
      //    refused writes fail fast locally without spamming the sequencer.
      if (typeof session.simulate === 'function') {
        const sim = await session.simulate({ updates });
        const simState = /** @type {OsSimState} */ (sim.states?.[topic]);
        const allAccepted = Array.isArray(sim.outcomes) && sim.outcomes.length > 0 && sim.outcomes.every(o => o.outcome === 'accepted');
        const modified = allAccepted && (
          (Array.isArray(simState?.driveOutput?.commands) && simState.driveOutput.commands.length > 0) ||
          (simState?.staged?.topics && Object.keys(simState.staged.topics).length > 0)
        );
        if (!modified) {
          if (!allAccepted) {
            const reason = sim.outcomes?.find(o => o.outcome !== 'accepted' && o.reason !== 'ATOMIC_FACT_ROLLED_BACK' && o.reason !== 'ATOMIC_FACT_SKIPPED_AFTER_FAILURE')?.reason
              ?? sim.outcomes?.find(o => o.outcome !== 'accepted')?.reason
              ?? 'refused';
            run.error = explain({ code: String(reason).split(': ')[0], message: reason });
          } else {
            const latest = Array.isArray(simState?.results) ? simState.results[simState.results.length - 1] : null;
            run.ephemeralResult = latest?.result ?? { exitCode: 0, stdout: '', stderr: '' };
            const moved = splitCwd(run.ephemeralResult).cwd;
            if (moved) localStorage.setItem(cwdKey(name), moved);
          }
          keepRuns(); render();
          return;
        }
      }
      // 2. Modifying commands: use the non-blocking shared-computer fast path (`attest: 'deferred'`)
      //    so the signed intent sequences immediately without head-of-line lag contention.
      const op = await session.submit({
        operationId,
        attest: 'deferred',
        updates,
      });
      const done = await op.materialized();
      if (done.outcome !== 'accepted') run.error = explain({ code: String(done.rejectionCode ?? 'refused').split(': ')[0], message: done.rejectionCode });
    } catch (error) {
      run.error = explain(error);
    }
    keepRuns();
    await live.refresh();
    // Where the command left you is where the next one starts
    const result = data.machines?.[name]?.results?.find(r => r.operationId === operationId);
    const moved = splitCwd(result?.result).cwd;
    if (moved) { localStorage.setItem(cwdKey(name), moved); render(); }
  }

  // A background tab re-derives nothing; it catches up once when shown. The last view paints
  // at once on the next visit.
  const live = createLiveView(session, derive, {
    pauseWhenHidden: true,
    onError: error => { $('status').textContent = `Not current: ${/** @type {Error} */ (error).message}`; },
    persistKey: liveViewKey('commons'), storage: liveViewStorage(browserProfileId(configuration.applicationId)),
  });
  // Account id -> principal key, matching domain.mjs's identity() and os/commons's signerPrincipal
  let myPrincipal = /** @type {string | null} */ (null);
  const principalOf = async (/** @type {unknown} */ id) => {
    if (typeof id !== 'string' || !id) return null;
    if (/^[A-Za-z0-9_.-]{1,128}$/.test(id)) return id;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id));
    return 'sha256-' + [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  };
  // Your home is the one your account claimed, on whichever device
  const recognize = () => {
    const key = myPrincipal ?? names?.account ?? null;
    const home = key ? data.homes.find(h => h.owner === key) : null;
    if (!home || home.name === myName) return;
    myName = home.name;
    localStorage.setItem(homeKey, myName);
    void live.refresh();
  };
  live.subscribe(snapshot => { if (snapshot?.value) { data = /** @type {CommonsView} */ (snapshot.value); recognize(); render(); } });
  session.onStatus(status => { member = Boolean(status.canAuthor); render(); });
  session.extensions?.call?.('name.state', [])?.then(async answer => {
    const state = /** @type {NonNullable<typeof names> | null} */ (answer);
    names = state;
    myPrincipal = await principalOf(state?.account);
    recognize();
    render();
  }).catch(() => {});

  // This device's home name in the page's presence; Chronolog republishes it while the page is open
  function announce() {
    if (myName) void session.presence.set('who', { label: myName, kind: 'human' }).catch(() => {});
  }
  session.presence.onChange(() => render());
  announce();
  $('claim').addEventListener('submit', async event => {
    event.preventDefault();
    const name = ($('claim-name').value ?? '').trim().toLowerCase();
    $('claim-button').disabled = true;
    try {
      await claim(name);
      myName = name;
      localStorage.setItem(homeKey, name);
      await write('writeFile', { path: `/home/${name}/.plan`, text: '' }).catch(() => {});
      announce();
      await live.refresh();
    } catch (error) {
      say(`Could not claim ${name}: ${explain(error)}.`);
    } finally { $('claim-button').disabled = false; }
  });
  $('plan').addEventListener('input', () => { $('plan').dataset.dirty = '1'; });
  $('plan-form').addEventListener('submit', async event => {
    event.preventDefault();
    try {
      await write('writeFile', { path: `/home/${myName}/.plan`, text: ($('plan').value ?? '').slice(0, 4000) });
      delete $('plan').dataset.dirty;
      $('plan-note').textContent = 'Saved.';
    } catch (error) { $('plan-note').textContent = `Not saved: ${explain(error)}`; }
  });
  const fileForm = (/** @type {string} */ form, /** @type {string} */ nameInput, /** @type {string} */ textInput, /** @type {() => string} */ dir) => $(form).addEventListener('submit', async event => {
    event.preventDefault();
    const name = ($(nameInput).value ?? '').trim();
    if (!FILE_NAME.test(name)) { say('File names are letters, digits, dot, dash and underscore.'); return; }
    try {
      await write('writeFile', { path: `${dir()}/${name}`, text: $(textInput).value, mediaType: 'text/plain' });
      $(nameInput).value = ''; $(textInput).value = '';
      say('');
    } catch (error) { say(`Not written: ${explain(error)}.`); }
  });
  fileForm('file-form', 'file-name', 'file-text', () => `/home/${myName}/public`);
  fileForm('shared-form', 'shared-name', 'shared-text', () => '/shared');
  $('post-form').addEventListener('submit', async event => {
    event.preventDefault();
    const text = ($('post-text').value ?? '').trim();
    if (!text) return;
    $('post-button').disabled = true;
    try {
      const operationId = `post-${crypto.randomUUID()}`;
      const op = await session.command('post', { text }, { operationId });
      const done = await op.materialized();
      if (done.outcome !== 'accepted') {
        const [code, detail = null] = String(done.rejectionCode ?? 'refused').split(/: (.*)/s);
        throw Object.assign(new Error(detail ? `${code}: ${detail}` : code), { code, detail });
      }
      $('post-text').value = '';
      say('');
      // The wall is its own domain (a machine run never holds it up), so the `wall-post` hook is the
      // poster's next write, once per post however often it is retried
      const hook = await hookParts('wall-post', [myName ?? '', text]).catch(() => []);
      if (hook.length > 0) void session.submit({ operationId: `hook-${operationId}`, updates: hook }).then(op => op.materialized()).then(() => live.refresh()).catch(() => {});
    } catch (error) { say(`Not posted: ${explain(error)}.`); }
    finally { $('post-button').disabled = false; }
  });
  const cmdHistKey = `commons-cmd-hist:${configuration.pageId}`;
  let cmdHist = stored(cmdHistKey, /** @type {string[]} */ ([]));
  let cmdHistIdx = cmdHist.length;
  $('machine-cmd').addEventListener('keydown', async event => {
    const input = $('machine-cmd');
    if (event.key === 'ArrowUp' && cmdHist.length > 0) {
      event.preventDefault();
      cmdHistIdx = Math.max(0, cmdHistIdx - 1);
      input.value = cmdHist[cmdHistIdx] ?? '';
    } else if (event.key === 'ArrowDown' && cmdHist.length > 0) {
      event.preventDefault();
      cmdHistIdx = Math.min(cmdHist.length, cmdHistIdx + 1);
      input.value = cmdHist[cmdHistIdx] ?? '';
    } else if (event.key === 'Tab') {
      event.preventDefault();
      const text = input.value ?? '';
      const parts = text.split(/\s+/u);
      const token = parts[parts.length - 1] ?? '';
      const slash = token.lastIndexOf('/');
      const dirPart = slash >= 0 ? token.slice(0, slash + 1) : '';
      const prefix = slash >= 0 ? token.slice(slash + 1) : token;
      const baseMnt = dirPart.startsWith('/mnt') ? dirPart : (dirPart.startsWith('/') ? `/mnt${dirPart}` : `${cwdOf(machine).replace(/\/+$/u, '')}/${dirPart}`);
      const vfsDir = baseMnt.replace(/^\/mnt/u, '').replace(/\/+$/u, '') || '/';
      const view = await session.readView();
      try {
        const list = await readdir(view, vfsDir).catch(() => []);
        const hits = list.map(e => (e.kind === 'dir' ? `${e.name}/` : e.name)).filter(n => n.startsWith(prefix));
        if (hits.length === 1) input.value = `${text.slice(0, text.length - token.length)}${dirPart}${hits[0]}`;
        else if (hits.length > 1) say(`Tab matches: ${hits.slice(0, 10).join('  ')}`);
      } finally { view.release?.(); }
    }
  });
  $('machine-form').addEventListener('submit', event => {
    event.preventDefault();
    const cmd = ($('machine-cmd').value ?? '').trim();
    if (!cmd) return;
    if (cmdHist[cmdHist.length - 1] !== cmd) {
      cmdHist.push(cmd);
      cmdHist = cmdHist.slice(-100);
      localStorage.setItem(cmdHistKey, JSON.stringify(cmdHist));
    }
    cmdHistIdx = cmdHist.length;
    $('machine-cmd').value = '';
    void runOnMachine(machine, cmd);
  });

  // In-browser live-edit -> on-sandbox Oxc Wasm build -> publish ~branch flow
  const setBuildNote = (/** @type {string} */ statusText, /** @type {string | null} */ outputText = null) => {
    $('build-status').textContent = statusText;
    $('build-output').hidden = !outputText;
    if (outputText !== null) $('build-output').textContent = outputText;
  };
  const vfsPathFromMnt = (/** @type {string} */ p) => {
    const clean = String(p ?? '').trim().replace(/\/+$/u, '');
    if (clean === '/mnt') return '/';
    return clean.startsWith('/mnt/') ? clean.slice(4) : (clean.startsWith('/') ? clean : `/${clean}`);
  };
  $('scaffold-app').addEventListener('click', async () => {
    if (buildBusy) return;
    const rawDir = ($('build-dir').value || (myName ? `/mnt/home/${myName}/app` : '/mnt/shared/app')).trim();
    $('build-dir').value = rawDir;
    const vfsDir = vfsPathFromMnt(rawDir);
    buildBusy = true; render();
    setBuildNote('· scaffolding starter…');
    try {
      const starterIndex = [
        '<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Commons Built App</title></head>',
        '<body><main><h1 id="app-title">Loading…</h1><p id="app-meta"></p></main>',
        '<script type="module" src="./page.mjs"></script></body></html>',
      ].join('\n');
      const starterPage = [
        ['import { createLiveView }', 'from', "'@chronolog/peer-session/browser';"].join(' '),
        'const author: string = ' + JSON.stringify(myName ?? 'commons') + ';',
        'const titleEl = document.getElementById("app-title");',
        'const metaEl = document.getElementById("app-meta");',
        'if (titleEl) titleEl.textContent = `Built in-browser by ${author} (Oxc Wasm)`;',
        'if (metaEl) metaEl.textContent = `liveView=${typeof createLiveView}`;',
      ].join('\n');
      const starterManifest = JSON.stringify({ entry: 'page.tsx', html: 'index.html' }, null, 2);
      await submitAll([
        { topic: 'vfs', command: 'mkdir', input: { command: 'mkdir', arguments: { path: vfsDir, parents: true } } },
        { topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: { path: `${vfsDir}/index.html`, text: starterIndex, mediaType: 'text/html' } } },
        { topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: { path: `${vfsDir}/page.tsx`, text: starterPage, mediaType: 'text/plain' } } },
        { topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: { path: `${vfsDir}/tendril.json`, text: starterManifest, mediaType: 'application/json' } } },
      ]);
      lastBuild = null;
      setBuildNote('· starter written', `Scaffolded ${rawDir}/{index.html,page.tsx,tendril.json}`);
    } catch (error) {
      setBuildNote('· scaffold failed', explain(error));
    } finally {
      buildBusy = false; render();
    }
  });
  $('build-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (buildBusy) return;
    const pageDir = ($('build-dir').value || (myName ? `/mnt/home/${myName}/app` : '/mnt/shared/app')).trim();
    $('build-dir').value = pageDir;
    buildBusy = true; lastBuild = null; render();
    setBuildNote('· compiling with /pkg/tendril-build (Oxc Wasm)…');
    try {
      const { buildPageOnSandbox, buildSelfContainedPreviewHtml } = await loadBuildTools();
      const built = await buildPageOnSandbox(session, {
        topic: topicOf(COMMONS),
        domain: 'os',
        pageDir,
        outDir: `${pageDir}/dist`,
        preview: true,
        minify: true,
        lint: true,
      });
      if (!built.ok) {
        $('build-preview-frame').hidden = true;
        setBuildNote(`· build failed (${built.stage})`, built.stderr || built.stdout || JSON.stringify(built.lint ?? built, null, 2));
      } else {
        lastBuild = built;
        const list = (built.files ?? []).map(f => `  ${f.path} (${f.size} B)`).join('\n');
        setBuildNote(`· built ${built.totalBytes} B`, `treeRoot: ${built.treeRoot}\nfiles:\n${list}`);
        // Render an instant live same-origin preview of the Oxc-Wasm-compiled bundle (imports
        // resolve directly against served `/_tendril/sdk/*`). Admitted owners can also publish to ~branch.
        const srcdoc = buildSelfContainedPreviewHtml(built);
        if (srcdoc) {
          const frame = /** @type {HTMLIFrameElement} */ (/** @type {unknown} */ ($('build-preview-frame')));
          frame.srcdoc = srcdoc;
          frame.hidden = false;
        }
      }
    } catch (error) {
      setBuildNote('· build error', explain(error));
    } finally {
      buildBusy = false; render();
    }
  });
  $('load-shell-preview').addEventListener('click', async () => {
    if (buildBusy) return;
    const branch = ($('build-branch').value || 'preview').trim();
    buildBusy = true;
    lastBuild = null;
    $('build-preview-frame').hidden = true;
    render();
    try {
      const { handleOsPreview } = await loadBuildTools();
      const staged = await handleOsPreview(session, { osName: COMMONS, branch });
      // A staged preview's files carry no contents; publishing it reads `treeRoot` and `branch` only
      lastBuild = /** @type {LastBuild} */ (/** @type {unknown} */ ({ ...staged, ok: true, shell: true }));
      setBuildNote(`· staged for ~${branch}`, [staged.treeRoot, ...staged.files.map(f => `${f.path} (${f.size} B) ${f.hash}`)].join('\n'));
    } catch (error) {
      setBuildNote('· could not load shell preview', explain(error));
    } finally { buildBusy = false; render(); }
  });
  $('publish-app').addEventListener('click', async () => {
    if (buildBusy || !lastBuild?.ok) return;
    const branch = ($('build-branch').value || 'preview').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/u.test(branch) || branch === 'main') {
      setBuildNote('· invalid branch', 'Choose a non-main branch name (lowercase letters, digits, -, _).');
      return;
    }
    buildBusy = true; render();
    setBuildNote(`· publishing ~${branch}…`);
    try {
      const base = new URL('./', location.href);
      base.pathname = base.pathname.replace(/\/~[^/]+\/$/u, '/');
      /**
       * @param {string} path
       * @param {{ method?: string, body?: unknown }} [options]
       */
      const request = async (path, { method = 'POST', body } = {}) => {
        const rel = `_tendril${path.startsWith('/') ? path : `/${path}`}`;
        const res = await fetch(new URL(rel, base).href, {
          method,
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
        return data;
      };
      const { handleOsPreview, publishSandboxBuild } = await loadBuildTools();
      if (lastBuild.shell) {
        if (branch !== lastBuild.branch) throw Error('Review the selected branch first.');
        await handleOsPreview(session, { request, branch, osName: COMMONS, treeRoot: /** @type {string} */ (lastBuild.treeRoot) });
      } else {
        await publishSandboxBuild({ request, session, built: lastBuild, branch });
      }
      const previewUrl = new URL(`~${branch}/`, base).href;
      $('build-status').replaceChildren('· published ', node('a', { href: previewUrl, target: '_blank', rel: 'noopener', id: 'published-preview-link', textContent: `/~${branch}/` }));
    } catch (error) {
      setBuildNote('· publish failed', explain(error));
    } finally {
      buildBusy = false; render();
    }
  });
  // Relative times refresh while the page is shown
  setInterval(() => { if (!document.hidden) render(); }, 30_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) render(); });
  render();
}

void boot().catch(error => { $('status').textContent = `Failed to open the commons: ${error?.message ?? error}`; });
