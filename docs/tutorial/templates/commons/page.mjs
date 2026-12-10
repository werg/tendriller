import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { createLiveView } from '@chronolog/peer-session/browser';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { untilLocalOpen } from '@tendriller/kit/helpers/page-element';
import { mountTunnelPreview, watchTunnels } from '@tendriller/kit/helpers/tunnel';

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
const OUTPUT_LINES = 14;
const WAIT_NOTE_MS = 120_000;
// A command runs in `sh`, from the directory you were in, and reports where it ended up, so `cd`
// carries over from one command to the next (each command starts on the machine's image). Caches
// go to /tmp, which no command keeps, rather than into your home on the drive, which is the log.
const WRAP = 'export XDG_CACHE_HOME=/tmp/.cache PIP_NO_CACHE_DIR=1 npm_config_cache=/tmp/.npm; cd "$2" 2>/dev/null || cd /mnt; eval "$1"; s=$?; printf "\\036%s" "$PWD"; exit $s';
const CWD_MARK = '\x1e';
/** What a person typed and where, from a command as the machine kept it. */
const commandText = command => {
  if (!command) return null;
  if (Array.isArray(command.argv) && command.argv[2] === WRAP) return { text: command.argv[4] ?? '', cwd: command.argv[5] ?? null };
  return { text: command.cmd ?? (command.argv ?? []).join(' '), cwd: command.cwd ?? null };
};
/** Output without the directory report, and the directory. */
const splitCwd = stdout => {
  const at = typeof stdout === 'string' ? stdout.lastIndexOf(CWD_MARK) : -1;
  return at < 0 ? { out: stdout ?? '', cwd: null } : { out: stdout.slice(0, at), cwd: stdout.slice(at + 1) || null };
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

  // Your home is the one this browser claimed (a claim by its owner succeeds again on any device)
  const homeKey = `commons-home:${configuration.pageId}`;
  let myName = localStorage.getItem(homeKey);
  let member = Boolean(session.status?.canAuthor), names = null, fingered = null, shown = null;
  let data = { homes: [], wall: [], seen: {}, shared: [], mine: null, machines: {}, finger: null };

  const canWrite = () => member || Boolean(names?.guestWrites);
  const signedIn = () => member || Boolean(names?.signedIn);

  // A machine (`vm/<name>`, bound by the commons agent): its state, with its recent results
  const machineOf = async (view, name) => {
    try { return await view.query(`vm/${name}`, null); } catch { return null; }
  };
  const stored = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
  // The commands this browser ran, by operation id: shown while they run, and with their text
  // where the machine keeps only results
  const runsKey = `commons-runs:${configuration.pageId}`;
  let runs = stored(runsKey, []);
  const keepRuns = () => { runs = runs.slice(-60); localStorage.setItem(runsKey, JSON.stringify(runs)); };
  // Which machine you are looking at, and your directory on each
  const tabKey = `commons-machine:${configuration.pageId}`;
  let machine = localStorage.getItem(tabKey) || COMMONS;
  const cwdKey = name => `commons-cwd:${configuration.pageId}:${name}`;
  const homeDir = () => myName ? `/mnt/home/${myName}` : '/mnt';
  const cwdOf = name => localStorage.getItem(cwdKey(name)) || homeDir();
  const expanded = new Set();

  async function derive(view) {
    const homes = (await view.query('vfs', { query: 'homes', arguments: {} })) ?? [];
    const board = (await view.query('wall', { query: 'wall', arguments: null })) ?? {};
    const wall = board.posts ?? [], seen = board.seen ?? {};
    const shared = await readdir(view, '/shared');
    const own = myName && homes.some(h => h.name === myName) ? myName : null;
    const mine = own ? { plan: await readText(view, `/home/${own}/.plan`), files: await readdir(view, `/home/${own}/public`) } : null;
    const machines = { [COMMONS]: await machineOf(view, COMMONS), ...(own ? { [own]: await machineOf(view, own) } : {}) };
    const finger = fingered && homes.some(h => h.name === fingered)
      ? { name: fingered, plan: await readText(view, `/home/${fingered}/.plan`), files: await readdir(view, `/home/${fingered}/public`),
        shown: shown && shown.startsWith(`/home/${fingered}/`) ? { path: shown, text: await readText(view, shown) } : null }
      : null;
    return { homes, wall, seen, shared, mine, machines, finger, sharedShown: shown && shown.startsWith('/shared/') ? { path: shown, text: await readText(view, shown) } : null };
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
    if (!data.machines?.[COMMONS]) return write('claimHome', { name });
    try {
      await submitAll([{ topic: `vm/${COMMONS}`, command: 'account', input: { name } }, home]);
    } catch (error) {
      if (error.code !== 'vm:already_has_account') throw error;
      await submitAll([home]);
    }
  }
  const say = text => { $('note').textContent = text; $('note').hidden = !text; };

  const explain = error => ({
    'commons:not_yours': 'that is someone else\'s home',
    name_taken: 'that name is taken',
    already_has_home: 'you already have a home here',
    invalid_name: 'names are 2-31 of a-z, 0-9 and dashes, starting with a letter',
    sign_in_required: 'sign in first',
    too_fast: 'one post every 5 seconds',
    'commons:user_first': 'you have another name on the commons machine: claim that one',
    'vm:name_taken': 'someone has that name on the commons machine',
    'vm:invalid_name': 'that name is kept for the system',
    'vm:no_account': 'claim a home first',
    'vm:not_owner': 'only its owner runs commands on that machine',
    'vm:out_of_fuel': 'the command ran too long',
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
  }

  const fileList = (files, { onOpen, onDelete } = {}) => files.length
    ? files.map(f => node('li', {},
      node('a', { href: '#', textContent: f.kind === 'dir' ? `${f.name}/` : f.name, onclick: event => { event.preventDefault(); onOpen?.(f); } }),
      node('span', {}, node('span', { className: 'muted', textContent: f.kind === 'file' ? `${f.size} B` : '' }),
        onDelete ? node('button', { type: 'button', textContent: '×', title: 'Delete', style: 'margin-left:.4rem;padding:0 .4rem', onclick: () => onDelete(f) }) : null)))
    : [node('li', { className: 'empty', textContent: 'nothing yet' })];

  function render() {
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
    const own = data.mine ? data.homes.find(h => h.name === myName) : null;
    if (machine !== COMMONS && machine !== own?.name) machine = COMMONS;
    $('machine-tabs').replaceChildren(...[COMMONS, ...(own ? [own.name] : [])].map(name => node('button', {
      type: 'button', className: name === machine ? 'on' : '', textContent: name === COMMONS ? 'commons' : `${name} (yours)`,
      onclick: () => { machine = name; localStorage.setItem(tabKey, name); render(); },
    })));
    const state = data.machines?.[machine] ?? null;
    const mineTab = machine !== COMMONS;
    const wantsOwn = mineTab && !own?.machine;
    $('machine-about').textContent = mineTab
      ? 'Your own machine: same Linux and the same drive as the commons, but only you run commands here. Everyone can still see what ran.'
      : 'One Linux machine for everyone: each person runs as their own user, /mnt is this drive, and everybody sees every command.';
    $('machine-state').textContent = wantsOwn ? '' : state ? `· ${state.commands} command${state.commands === 1 ? '' : 's'} run` : '· starting…';
    $('machine-own').hidden = !wantsOwn;
    $('machine-form').hidden = wantsOwn || !signedIn() || !canWrite();
    $('machine-run').disabled = !state;
    $('machine-prompt').textContent = `${myName ?? 'you'}@${machine}:${short(cwdOf(machine))}$`;

    // The machine's recent results in log order, then what this browser sent that has none yet
    const mineById = new Map(runs.filter(r => r.machine === machine).map(r => [r.operationId, r]));
    const results = state?.results ?? [];
    const seen = new Set(results.map(r => r.operationId));
    const entries = [
      ...results.map(r => ({ id: r.operationId, result: r.result, command: commandText(r.command) ?? (mineById.has(r.operationId) ? { text: mineById.get(r.operationId).cmd, cwd: mineById.get(r.operationId).cwd } : null),
        user: r.user ?? r.result?.user ?? null, at: r.timeMs ?? mineById.get(r.operationId)?.at ?? null, mine: mineById.has(r.operationId) })),
      ...[...mineById.values()].filter(r => !seen.has(r.operationId)).map(r => ({ id: r.operationId, pending: !r.error, error: r.error ?? null, command: { text: r.cmd, cwd: r.cwd }, user: myName, at: r.at, mine: true })),
    ];
    const box = $('transcript');
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    box.replaceChildren(...(entries.length ? entries.map(entry => {
      const { out, cwd } = splitCwd(entry.result?.stdout);
      const text = `${out}${entry.result?.stderr ?? ''}`;
      const lines = text.split('\n');
      const long = lines.length > OUTPUT_LINES && !expanded.has(entry.id);
      const output = entry.error ? node('pre', { className: 'err', textContent: entry.error })
        : entry.pending ? node('pre', { className: 'wait', textContent: entry.at && Date.now() - entry.at > WAIT_NOTE_MS ? 'no answer yet: the commons agent may be away' : 'running…' })
        : entry.result ? node('pre', { className: entry.result.exitCode === 0 ? '' : 'err', textContent: long ? lines.slice(0, OUTPUT_LINES).join('\n') : text || '' })
        : null;
      const meta = [entry.result && entry.result.exitCode !== 0 ? `exit ${entry.result.exitCode}` : null, entry.at ? ago(entry.at) : null].filter(Boolean).join(' · ');
      return node('div', { className: 'entry' },
        node('div', { className: 'line' },
          node('span', { className: `who${entry.mine ? ' me' : ''}`, textContent: `${entry.user ?? 'someone'}@${machine}:${short(entry.command?.cwd ?? cwd, entry.user) || '?'}$` }),
          node('span', { className: 'cmd', textContent: entry.command?.text ?? '(a command)' }),
          node('span', { className: 'meta', textContent: meta })),
        output,
        long ? node('button', { type: 'button', className: 'more', textContent: `show all ${lines.length} lines`, onclick: () => { expanded.add(entry.id); render(); } }) : null);
    }) : [node('div', { className: 'empty', textContent: state ? 'Nothing has run here yet.' : 'The machine is starting.' })]));
    if (atBottom) box.scrollTop = box.scrollHeight;
  }

  async function runOnMachine(name, cmd) {
    const topic = `vm/${name}`, cwd = cwdOf(name);
    const operationId = `vm.${crypto.randomUUID()}`;
    const run = { machine: name, cmd, cwd, operationId, at: Date.now() };
    runs.push(run); keepRuns(); render();
    try {
      // One fact: the command, and the drive writes it makes (the home rule checks them)
      const op = await session.submit({
        operationId,
        updates: [
          { topic, command: 'run', input: { command: { argv: ['/bin/sh', '-c', WRAP, 'commons', cmd, cwd] } } },
          { topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } },
        ],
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
    const moved = splitCwd(result?.result?.stdout).cwd;
    if (moved) { localStorage.setItem(cwdKey(name), moved); render(); }
  }

  const live = createLiveView(session, derive, { onError: error => { $('status').textContent = `Not current: ${error.message}`; } });
  // Your home is the one your account claimed, on whichever device
  const recognize = () => {
    const home = names?.account ? data.homes.find(h => h.account === names.account) : null;
    if (!home || home.name === myName) return;
    myName = home.name;
    localStorage.setItem(homeKey, myName);
    void live.refresh();
  };
  live.subscribe(snapshot => { if (snapshot?.value) { data = snapshot.value; recognize(); render(); } });
  session.onStatus(status => { member = Boolean(status.canAuthor); render(); });
  session.extensions?.call?.('name.state', [])?.then(state => { names = state; recognize(); render(); }).catch(() => {});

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
      await session.command('post', { text }, { operationId: `post-${crypto.randomUUID()}` });
      $('post-text').value = '';
      say('');
    } catch (error) { say(`Not posted: ${explain(error)}.`); }
    finally { $('post-button').disabled = false; }
  });
  $('machine-form').addEventListener('submit', event => {
    event.preventDefault();
    const cmd = $('machine-cmd').value.trim();
    if (!cmd) return;
    $('machine-cmd').value = '';
    void runOnMachine(machine, cmd);
  });
  $('machine-want').addEventListener('click', async () => {
    $('machine-want').disabled = true;
    try { await write('wantMachine', { name: myName }); await live.refresh(); }
    catch (error) { say(`No machine: ${explain(error)}.`); }
    finally { $('machine-want').disabled = false; }
  });
  mountShell(session);
  setInterval(render, 30_000);
  render();
}

/**
 * The live shell: a real-time terminal on the commons' live machine (the same Linux and drive), as
 * your own account. The commons agent serves it through the page's E2EE tunnel 'shell', which only
 * carries the page's members, so visitors writing as guests see why it is closed to them.
 */
function mountShell(session) {
  const button = $('shell-open'), note = $('shell-note'), host = $('shell-host');
  if (!session.signals?.subscribe) {
    note.textContent = 'Live shells are for members of this commons.';
    return;
  }
  let tunnels = [], preview = null, watching = null, member = null;
  const sync = () => {
    button.disabled = !tunnels.length && !preview;
    note.textContent = preview ? 'Real time, as your own Linux user, on the same drive. Programs here keep running until you close it.'
      : tunnels.length ? 'A terminal in real time, for editors, REPLs and anything interactive.'
      : 'Live shells are off: the commons agent serves them once its machine is up.';
    preview?.update({ tunnels });
  };
  // Watch again when this device's role changes: the commons agent makes people with a home
  // members, and only then does the tunnel reach them
  const watch = () => {
    watching?.abort();
    watching = new AbortController();
    watchTunnels(session, { tunnelId: 'shell', signal: watching.signal, onChange: next => { tunnels = next; sync(); } });
  };
  session.onStatus(status => {
    const now = Boolean(status.canAuthor);
    if (now !== member) { member = now; watch(); }
  });
  member = Boolean(session.status?.canAuthor);
  watch();
  button.addEventListener('click', () => {
    if (preview) {
      preview.unmount();
      preview = null;
      host.hidden = true;
      button.textContent = 'Open a live shell';
    } else {
      host.hidden = false;
      preview = mountTunnelPreview(host, session, { tunnels, emptyCommand: 'TENDRIL_SANDBOX_ROOT=~/chronolog-os tendril agent run' });
      button.textContent = 'Close the live shell';
    }
    sync();
  });
  sync();
}

void boot().catch(error => { $('status').textContent = `Failed to open the commons: ${error?.message ?? error}`; });
