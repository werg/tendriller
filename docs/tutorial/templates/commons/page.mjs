import { mountProcesses } from './processes.mjs';
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { buildPageOnSandbox, publishSandboxBuild, handleOsPreview } from '@tendriller/core/sandbox-build';
import { createLiveView } from '@chronolog/peer-session/browser';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { untilLocalOpen } from '@tendriller/kit/helpers/page-element';

const $ = id => document.getElementById(id);
const node = (tag, props = {}, ...children) => {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...children.filter(c => c !== null && c !== undefined));
  return el;
};
const HERE_EVERY_MS = 120_000;
const AROUND_MS = 5 * 60_000;
const FILE_NAME = /^[A-Za-z0-9._-]{1,120}$/;
const HOME_NAME = /^[a-z][a-z0-9-]{1,30}$/;
const COMMONS = 'commons';
const SOURCE_TOPIC = 'source/commons';
const OUTPUT_LINES = 14;
const WAIT_NOTE_MS = 120_000;
// Legacy RV64 Linux `vm/commons` shell wrapper (`os/commons` emits structured `result.cwd` directly!).
const WRAP = 'export XDG_CACHE_HOME=/tmp/.cache PIP_NO_CACHE_DIR=1 npm_config_cache=/tmp/.npm; cd "$2" 2>/dev/null || cd /mnt; eval "$1"; s=$?; printf "\\036%s" "$PWD"; exit $s';
const CWD_MARK = '\x1e';
/** What a person typed and where, from a command as the machine kept it. */
const commandText = command => {
  if (!command) return null;
  if (Array.isArray(command.argv) && command.argv[2] === WRAP) return { text: command.argv[4] ?? '', cwd: command.argv[5] ?? null };
  return { text: command.cmd ?? (command.argv ?? []).join(' '), cwd: command.cwd ?? null };
};
/** Output without the legacy directory marker, and the structured or parsed directory. */
const splitCwd = (resultOrStdout) => {
  if (resultOrStdout && typeof resultOrStdout === 'object') {
    const raw = typeof resultOrStdout.stdout === 'string' ? resultOrStdout.stdout : '';
    const at = raw.lastIndexOf(CWD_MARK);
    const out = at < 0 ? raw : raw.slice(0, at);
    const cwd = typeof resultOrStdout.cwd === 'string' && resultOrStdout.cwd.startsWith('/')
      ? resultOrStdout.cwd
      : (at >= 0 ? (raw.slice(at + 1) || null) : null);
    return { out, cwd };
  }
  const at = typeof resultOrStdout === 'string' ? resultOrStdout.lastIndexOf(CWD_MARK) : -1;
  return at < 0 ? { out: resultOrStdout ?? '', cwd: null } : { out: resultOrStdout.slice(0, at), cwd: resultOrStdout.slice(at + 1) || null };
};

const ago = ms => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : new Date(ms).toLocaleDateString();
};

const readText = async (view, path) => (await view.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } }))?.text ?? null;
const readdir = async (view, path) => {
  const entries = await view.query('vfs', { query: 'readdir', arguments: { path } });
  return (Array.isArray(entries) ? entries : []).map(e => ({ name: e.path.slice(e.path.lastIndexOf('/') + 1), path: e.path, kind: e.kind, size: e.size ?? 0 }))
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
    applicationId: configuration.applicationId, configuration, timeoutMs: 30_000,
    onRetry: ({ delayMs }) => { $('status').textContent = `Can't reach the server. Trying again in ${Math.ceil(delayMs / 1000)} s.`; },
  });
  const session = attachment.session;
  const showProcesses = mountProcesses($('processes'), session);

  // Your home is the one this browser claimed (a claim by its owner succeeds again on any device)
  const homeKey = `commons-home:${configuration.pageId}`;
  let myName = localStorage.getItem(homeKey);
  let member = Boolean(session.status?.canAuthor), names = null, fingered = null, shown = null;
  let data = { homes: [], wall: [], seen: {}, shared: [], mine: null, machines: {}, finger: null };

  const canWrite = () => member || Boolean(names?.guestWrites);
  const signedIn = () => member || Boolean(names?.signedIn);

  // A runtime (`os/<name>` Wasm-native reducer, or `vm/<name>` RV64 Linux fallback): its state and topic
  const runtimeTopics = {};
  const topicOf = name => runtimeTopics[name] ?? `os/${name}`;
  const isWasmOs = name => topicOf(name).startsWith('os/');
  const machineOf = async (view, name) => {
    for (const prefix of ['os', 'vm']) {
      const t = `${prefix}/${name}`;
      try {
        const state = await view.query(t, null);
        if (state && typeof state === 'object') {
          runtimeTopics[name] = t;
          return state;
        }
      } catch {}
    }
    return null;
  };
  const stored = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
  // The commands this browser ran, by operation id: shown while they run, and with their text
  // where the machine keeps only results
  const runsKey = `commons-runs:${configuration.pageId}`;
  let runs = stored(runsKey, []);
  const keepRuns = () => { runs = runs.slice(-60); localStorage.setItem(runsKey, JSON.stringify(runs)); };
  // The machine everyone shares, and your directory on it:
  // - `fresh`: each command starts from the image and publishes to the shared log
  // - `mine`: your own durable session on the shared machine (memory kept between commands)
  // - `local`: a local ephemeral branch (`session.branch({ domain: 'os' })`) kept only in this tab
  //   until you choose to publish or reset it
  const modeKey = `commons-mode:${configuration.pageId}`;
  const machine = COMMONS;
  const savedMode = localStorage.getItem(modeKey);
  let mode = savedMode === 'mine' || savedMode === 'local' ? savedMode : 'fresh';
  let localBranch = null, localEntries = [], localBusy = false;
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
  const cwdKey = name => `commons-cwd:${configuration.pageId}:${name}`;
  const homeDir = () => myName ? `/mnt/home/${myName}` : '/mnt';
  const cwdOf = name => localStorage.getItem(cwdKey(name)) || homeDir();
  const expanded = new Set();
  let lastBuild = null, buildBusy = false;

  async function derive(view) {
    const [commons, processes] = await Promise.all([
      machineOf(view, COMMONS),
      view.query('procs', { query: 'tree', arguments: {} }).catch(() => null),
    ]);
    // A home's owner is its Linux user on the commons machine (principal -> user there)
    const ownerOf = Object.fromEntries(Object.entries(commons?.accounts ?? {}).map(([principal, a]) => [a.user, principal]));
    const homes = ((await view.query('vfs', { query: 'homes', arguments: {} })) ?? []).map(h => ({ ...h, owner: ownerOf[h.name] ?? null }));
    const board = (await view.query('wall', { query: 'wall', arguments: null })) ?? {};
    const wall = board.posts ?? [], seen = board.seen ?? {};
    const shared = await readdir(view, '/shared');
    const own = myName && homes.some(h => h.name === myName) ? myName : null;
    const mine = own ? { plan: await readText(view, `/home/${own}/.plan`), files: await readdir(view, `/home/${own}/public`) } : null;
    const machines = { [COMMONS]: commons };
    let hasSource = false;
    try { hasSource = (await view.query(SOURCE_TOPIC, { kind: 'refs' })) !== null; } catch {}
    const finger = fingered && homes.some(h => h.name === fingered)
      ? { name: fingered, plan: await readText(view, `/home/${fingered}/.plan`), files: await readdir(view, `/home/${fingered}/public`),
        shown: shown && shown.startsWith(`/home/${fingered}/`) ? { path: shown, text: await readText(view, shown) } : null }
      : null;
    return { homes, wall, seen, shared, mine, processes, machines, hasSource, finger, sharedShown: shown && shown.startsWith('/shared/') ? { path: shown, text: await readText(view, shown) } : null };
  }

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
  async function submitAll(updates) {
    const op = await session.submit({ operationId: `commons.${crypto.randomUUID()}`, updates });
    const done = await op.materialized();
    if (done.outcome === 'accepted') return;
    const [code, detail = null] = String(done.rejectionCode ?? 'refused').split(/: (.*)/s);
    throw Object.assign(new Error(detail ? `${code}: ${detail}` : code), { code, detail });
  }
  // Claim a home: with the commons machine up, the home's name is your Linux user there, taken in
  // the same fact (on another device of yours, you have the user already: the home alone)
  async function claim(name) {
    const home = { topic: 'vfs', command: 'claimHome', input: { command: 'claimHome', arguments: { name } } };
    if (!data.machines?.[COMMONS]) throw Object.assign(new Error('commons:machine_starting'), { code: 'commons:machine_starting' });
    // The commons' `home-claimed` hook, when it has one, runs in the claim itself, as the new user
    const hook = await hookParts('home-claimed', [name]);
    const topic = topicOf(COMMONS);
    try {
      await submitAll([{ topic, command: 'account', input: { name } }, home, ...hook]);
    } catch (error) {
      if (error.code !== 'vm:already_has_account' && error.code !== 'os:already_has_account') throw error;
      await submitAll([home, ...hook]);
    }
  }

  // Hooks: scripts in /system/hooks/<event> on the drive (administrators' files: a hook runs as
  // whoever triggers it, so nobody else may plant one), run on the commons machine by the person
  // whose operation the event is, as their own Linux user, with the event's details as arguments. Their output is in the transcript like any command's. Only an executable hook
  // costs a run; with none, nothing runs.
  async function hookParts(event, args) {
    const view = await session.readView();
    let entry = null;
    try { entry = await view.query('vfs', { query: 'stat', arguments: { path: `/system/hooks/${event}` } }); } catch {} finally { view.release?.(); }
    if (!entry || entry.kind !== 'file' || ((entry.mode ?? 0o644) & 0o111) === 0) return [];
    const topic = topicOf(COMMONS);
    return [
      { topic, command: 'run', input: { command: { argv: ['/bin/sh', '-c', 'h=/mnt/system/hooks/$1; shift; [ -x "$h" ] && exec "$h" "$@"', 'hook', event, ...args], name: `hook:${event}` } } },
      { topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } },
    ];
  }
  const say = text => { $('note').textContent = text; $('note').hidden = !text; };

  const explain = error => ({
    'commons:not_yours': 'that is someone else\'s home',
    name_taken: 'that name is taken',
    invalid_name: 'names are 2-31 of a-z, 0-9 and dashes, starting with a letter',
    sign_in_required: 'sign in first',
    too_fast: 'one post every 5 seconds',
    'commons:user_first': 'you have another name on the commons machine: claim that one',
    'commons:machine_starting': 'the commons machine is still starting: try again in a minute',
    'vm:name_taken': 'someone has that name on the commons machine',
    'vm:invalid_name': 'that name is kept for the system',
    'vm:no_account': 'claim a home first',
    'vm:not_owner': 'only its owner runs commands on that machine',
    'vm:not_your_session': 'that session is someone else\'s',
    'vm:admin_only': 'only an administrator changes the machine\'s image',
    'vm:out_of_fuel': 'the command ran too long',
    'os:name_taken': 'someone has that name on the commons OS',
    'os:invalid_name': 'that name is kept for the system',
    'os:no_account': 'claim a home first',
    'os:not_owner': 'only its owner runs commands here',
    'os:admin_only': 'only an administrator installs packages',
    'os:wasi:fuel_exhausted': 'the command ran too long',
  })[error?.code] ?? error?.message ?? String(error);

  function showStatus() {
    const status = $('status');
    if (!signedIn()) {
      status.replaceChildren(signInUrl ? node('a', { href: signInUrl, textContent: 'Sign in' }) : 'Sign in', ' to claim a home and write on the wall. You can look around without.');
    } else if (!canWrite()) {
      status.textContent = 'This commons is read-only for you.';
    } else if (data.mine) {
      status.replaceChildren('You are ', node('code', { textContent: myName }), '. Your home is ', node('code', { textContent: `/home/${myName}` }), '.');
    } else {
      status.textContent = 'Pick a name: it is your home here, /home/<name>, and your Linux user on every machine.';
    }
    $('claim').hidden = !signedIn() || !canWrite() || Boolean(data.mine);
    $('home').hidden = !data.mine;
    $('post-button').disabled = !signedIn() || !canWrite();
    $('shared-form').hidden = !signedIn() || !canWrite();
  }

  const fileList = (files, { onOpen, onDelete } = {}) => files.length
    ? files.map(f => node('li', {},
      node('a', { href: '#', textContent: f.kind === 'dir' ? `${f.name}/` : f.name, onclick: event => { event.preventDefault(); onOpen?.(f); } }),
      node('span', {}, node('span', { className: 'muted', textContent: f.kind === 'file' ? `${f.size} B` : '' }),
        onDelete ? node('button', { type: 'button', textContent: '×', title: 'Delete', style: 'margin-left:.4rem;padding:0 .4rem', onclick: () => onDelete(f) }) : null)))
    : [node('li', { className: 'empty', textContent: 'nothing yet' })];

  function render() {
    showProcesses(data.processes, member);
    showStatus();
    const now = Date.now();
    const online = new Set(data.homes.filter(h => now - (data.seen[h.owner] ?? 0) < AROUND_MS).map(h => h.name));
    $('online-count').textContent = `· ${online.size} around now`;
    const people = data.homes.slice().sort((a, b) => Number(online.has(b.name)) - Number(online.has(a.name)) || a.name.localeCompare(b.name));
    $('people').replaceChildren(...(people.length ? people.map(h => node('button', {
      type: 'button', className: `person${h.name === myName ? ' me' : ''}`, title: `finger ${h.name}`,
      onclick: () => { fingered = h.name; shown = null; void live.refresh(); },
    }, node('b', {}, node('span', { className: `dot${online.has(h.name) ? ' on' : ''}` }), h.name),
    node('span', { textContent: [h.displayName, online.has(h.name) ? 'around now' : data.seen[h.owner] ? `last seen ${ago(data.seen[h.owner])}` : `since ${ago(h.at)}`].filter(Boolean).join(' · ') }))) : [node('p', { className: 'empty', textContent: 'Nobody has claimed a home yet.' })]));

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
  const short = (path, user = myName) => {
    const home = /^[/]mnt[/]home[/]([^/]+)(.*)$/u.exec(path ?? '');
    if (!home) return path ?? '';
    return `~${home[1] === user ? '' : home[1]}${home[2]}`;
  };

  function renderMachines() {
    const state = data.machines?.[machine] ?? null;
    const modeButtons = [['fresh', 'commons'], ['mine', 'my session'], ['local', 'try locally']].map(([m, label]) => node('button', {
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
      : mode === 'mine'
        ? 'Your session on the commons machine: processes, /tmp and installed packages stay between your commands, and only you run here. Everyone still sees what ran.'
        : 'One shared Wasm-native machine (os/commons) for everyone: each person runs as their own user, /mnt is this drive, and read-only commands run ephemerally (~15 ms) without touching the shared log.';
    $('machine-state').textContent = mode === 'local'
      ? `· ${pendingCount} unpublished local command${pendingCount === 1 ? '' : 's'}`
      : state ? `· ${state.commands} command${state.commands === 1 ? '' : 's'} run` : '· not set up';
    $('machine-form').hidden = !signedIn() || !canWrite();
    $('machine-run').disabled = !state || (mode === 'local' && localBusy);
    $('machine-prompt').textContent = `${myName ?? 'you'}@${machine}${mode === 'local' ? '[local]' : ''}:${short(cwdOf(machine))}$`;
    const hasBuilder = Boolean(state?.packages?.['tendril-build']) && isWasmOs(machine);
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
    const entries = mode === 'local'
      ? localEntries
      : [
          ...results.map(r => ({ id: r.operationId, result: r.result, command: commandText(r.command) ?? (mineById.has(r.operationId) ? { text: mineById.get(r.operationId).cmd, cwd: mineById.get(r.operationId).cwd } : null),
            user: r.user ?? r.result?.user ?? null, at: r.timeMs ?? mineById.get(r.operationId)?.at ?? null, mine: mineById.has(r.operationId) })),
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

  async function runOnMachine(name, cmd) {
    const topic = topicOf(name), wasmOs = isWasmOs(name), cwd = cwdOf(name);
    const useSource = wasmOs && Boolean(data.hasSource);
    const operationId = `${wasmOs ? 'os' : 'vm'}.${crypto.randomUUID()}`;
    const runInput = wasmOs
      ? {
          command: { cmd, cwd },
          ...(useSource ? { writes: [SOURCE_TOPIC] } : {}),
        }
      : {
          command: { argv: ['/bin/sh', '-c', WRAP, 'commons', cmd, cwd] },
          ...((mode === 'local' || mode === 'mine') && myName ? { session: myName } : {}),
        };
    const updates = [
      { topic, command: 'run', input: runInput },
      { topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } },
      ...(useSource ? [{ topic: SOURCE_TOPIC, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } }] : []),
    ];
    if (mode === 'local') {
      const entry = { id: operationId, pending: true, error: null, result: null, command: { text: cmd, cwd }, user: myName, at: Date.now(), mine: true };
      localEntries.push(entry); render();
      try {
        const branch = await ensureLocalBranch();
        const submitted = await branch.submit({ updates });
        entry.pending = false;
        if (!submitted.accepted) {
          const reason = submitted.outcomes.find(o => o.outcome !== 'accepted')?.reason ?? 'refused';
          entry.error = explain({ code: String(reason).split(': ')[0], message: reason });
        } else {
          const vmState = submitted.states?.[topic];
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
    const run = { machine: name, cmd, cwd, operationId, at: Date.now() };
    runs.push(run); keepRuns(); render();
    try {
      // 1. Execution-proven auto-ephemeral reads for svelte Wasm OS (`os/commons`):
      //    simulate locally (~12 ms) and inspect the actual deterministic outputs. Commands that
      //    make zero drive or staged writes finish instantaneously without touching the shared log;
      //    refused writes fail fast locally without spamming the sequencer.
      if (wasmOs && typeof session.simulate === 'function') {
        const sim = await session.simulate({ updates });
        const simState = sim.states?.[topic];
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
      // 2. Modifying commands (and shared RV64 Linux `vm/commons` runs): use the non-blocking
      //    shared-computer fast path (`attest: 'deferred'`) so the signed intent sequences
      //    immediately without waiting for this machine to finish executing before sending,
      //    reducing head-of-line lag contention across participants.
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

  const live = createLiveView(session, derive, { onError: error => { $('status').textContent = `Not current: ${error.message}`; } });
  // Account id -> principal key, matching domain.mjs's identity() and vm/commons's signerPrincipal
  let myPrincipal = null;
  const principalOf = async id => {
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
  live.subscribe(snapshot => { if (snapshot?.value) { data = snapshot.value; recognize(); render(); } });
  session.onStatus(status => { member = Boolean(status.canAuthor); render(); });
  session.extensions?.call?.('name.state', [])?.then(async state => {
    names = state;
    myPrincipal = await principalOf(state?.account);
    recognize();
    render();
  }).catch(() => {});

  // Who is around: an open, visible page says so every two minutes (live signals need a role on
  // the log, which a visitor writing as a guest does not have)
  const announce = () => {
    if (document.visibilityState !== 'visible' || !signedIn() || !canWrite()) return;
    void session.command('here', {}, { operationId: `here-${crypto.randomUUID()}` }).catch(() => {});
  };
  setInterval(announce, HERE_EVERY_MS);
  setTimeout(announce, 5000);
  $('claim').addEventListener('submit', async event => {
    event.preventDefault();
    const name = $('claim-name').value.trim().toLowerCase();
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
      await write('writeFile', { path: `/home/${myName}/.plan`, text: $('plan').value.slice(0, 4000) });
      delete $('plan').dataset.dirty;
      $('plan-note').textContent = 'Saved.';
    } catch (error) { $('plan-note').textContent = `Not saved: ${explain(error)}`; }
  });
  const fileForm = (form, nameInput, textInput, dir) => $(form).addEventListener('submit', async event => {
    event.preventDefault();
    const name = $(nameInput).value.trim();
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
    const text = $('post-text').value.trim();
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
  let cmdHist = stored(cmdHistKey, []);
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
      const text = input.value;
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
    const cmd = $('machine-cmd').value.trim();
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
  const setBuildNote = (statusText, outputText = null) => {
    $('build-status').textContent = statusText;
    $('build-output').hidden = !outputText;
    if (outputText !== null) $('build-output').textContent = outputText;
  };
  const vfsPathFromMnt = p => {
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
      await write('mkdir', { path: vfsDir });
      await write('writeFile', { path: `${vfsDir}/index.html`, text: starterIndex, mediaType: 'text/html' });
      await write('writeFile', { path: `${vfsDir}/page.tsx`, text: starterPage, mediaType: 'text/plain' });
      await write('writeFile', { path: `${vfsDir}/tendril.json`, text: starterManifest, mediaType: 'application/json' });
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
        const list = built.files.map(f => `  ${f.path} (${f.size} B)`).join('\n');
        setBuildNote(`· built ${built.totalBytes} B`, `treeRoot: ${built.treeRoot}\nfiles:\n${list}`);
        // Render an instant live same-origin preview of the Oxc-Wasm-compiled bundle (imports
        // resolve directly against served `/_tendril/sdk/*`). Admitted owners can also publish to ~branch.
        const dec = new TextDecoder();
        const byPath = new Map((built.entries ?? []).map(e => [e.path, dec.decode(e.bytes)]));
        const html = byPath.get('index.html') ?? '';
        const js = byPath.get('page.mjs') ?? '';
        if (html && js) {
          const safeJs = js.replaceAll('</script>', '<\\/script>');
          const srcdoc = html.replace(/<script\s+type="module"\s+src="\.\/page\.mjs"\s*><\/script>/u, `<script type="module">\n${safeJs}\n</script>`);
          const frame = $('build-preview-frame');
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
      const staged = await handleOsPreview(session, { osName: COMMONS, branch });
      lastBuild = { ...staged, ok: true, shell: true };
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
      if (lastBuild.shell) {
        if (branch !== lastBuild.branch) throw Error('Review the selected branch first.');
        await handleOsPreview(session, { request, branch, osName: COMMONS, treeRoot: lastBuild.treeRoot });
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
  setInterval(render, 30_000);
  render();
}

void boot().catch(error => { $('status').textContent = `Failed to open the commons: ${error?.message ?? error}`; });
