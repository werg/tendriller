import { openBrowserOwner } from '@tendriller/core/browser-owner';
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
const RUNS_SHOWN = 6;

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
  let data = { homes: [], wall: [], seen: {}, shared: [], mine: null, finger: null };

  const canWrite = () => member || Boolean(names?.guestWrites);
  const signedIn = () => member || Boolean(names?.signedIn);

  // Your machine (`vm/<name>`, which the commons agent binds once you have a home): its recent results
  const machineOf = async (view, name) => {
    try { return await view.query(`vm/${name}`, null); } catch { return null; }
  };
  // The commands this browser ran, by operation id (the machine keeps results, not command lines)
  const runsKey = `commons-runs:${configuration.pageId}`;
  let runs = (() => { try { return JSON.parse(localStorage.getItem(runsKey)) ?? []; } catch { return []; } })();
  const keepRuns = () => { runs = runs.slice(-RUNS_SHOWN * 3); localStorage.setItem(runsKey, JSON.stringify(runs)); };

  async function derive(view) {
    const homes = (await view.query('vfs', { query: 'homes', arguments: {} })) ?? [];
    const board = (await view.query('wall', { query: 'wall', arguments: null })) ?? {};
    const wall = board.posts ?? [], seen = board.seen ?? {};
    const shared = await readdir(view, '/shared');
    const own = myName && homes.some(h => h.name === myName) ? myName : null;
    const mine = own ? { plan: await readText(view, `/home/${own}/.plan`), files: await readdir(view, `/home/${own}/public`), machine: await machineOf(view, own) } : null;
    const finger = fingered && homes.some(h => h.name === fingered)
      ? { name: fingered, plan: await readText(view, `/home/${fingered}/.plan`), files: await readdir(view, `/home/${fingered}/public`),
        shown: shown && shown.startsWith(`/home/${fingered}/`) ? { path: shown, text: await readText(view, shown) } : null }
      : null;
    return { homes, wall, seen, shared, mine, finger, sharedShown: shown && shown.startsWith('/shared/') ? { path: shown, text: await readText(view, shown) } : null };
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
  const say = text => { $('note').textContent = text; $('note').hidden = !text; };

  const explain = error => ({
    'commons:not_yours': 'that is someone else\'s home',
    name_taken: 'that name is taken',
    already_has_home: 'you already have a home here',
    invalid_name: 'names are 2-31 of a-z, 0-9 and dashes, starting with a letter',
    sign_in_required: 'sign in first',
    too_fast: 'one post every 5 seconds',
    'vm:out_of_fuel': 'the command ran too long',
    'vm:not_initialized': 'your machine is still being set up',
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
      status.textContent = 'Pick a name to claim your home (or the name you claimed on another device).';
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

    if (data.mine) renderMachine(data.mine.machine);

    $('wall').replaceChildren(...(data.wall.length ? data.wall.map(p => {
      const home = data.homes.find(h => h.owner === p.by);
      return node('li', {}, node('span', { className: 'who', textContent: home?.name ?? p.displayName ?? 'someone' }), p.text, node('time', { textContent: ago(p.at) }));
    }) : [node('li', { className: 'empty', textContent: 'The wall is empty.' })]));

    $('shared').replaceChildren(...fileList(data.shared, { onOpen: f => { shown = f.path; void live.refresh(); } }));
    if (data.sharedShown) $('shared').append(node('li', {}, node('pre', { className: 'plan', style: 'width:100%', textContent: data.sharedShown.text ?? '(not text)' })));
  }

  function renderMachine(machine) {
    $('machine-home').textContent = `/mnt/home/${myName}/`;
    $('machine-state').textContent = machine ? `· ${machine.commands} command${machine.commands === 1 ? '' : 's'} run` : '· being set up';
    $('machine-run').disabled = !machine || !canWrite();
    const results = new Map((machine?.results ?? []).map(r => [r.operationId, r]));
    const shown = runs.filter(r => r.name === myName).slice(-RUNS_SHOWN).reverse();
    $('machine-runs').replaceChildren(...shown.map(run => {
      const done = results.get(run.operationId);
      const out = done?.result;
      return node('div', { className: 'run' },
        node('div', { className: 'cmd', textContent: run.cmd }),
        run.error ? node('pre', { className: 'err', textContent: run.error })
          : !done ? node('pre', { className: 'muted', textContent: run.at && Date.now() - run.at > 120_000 ? 'no result yet (the commons agent may be away)' : 'running…' })
          : node('pre', { className: out.exitCode === 0 ? '' : 'err', textContent: `${out.stdout ?? ''}${out.stderr ?? ''}` || `(exit ${out.exitCode})` }));
    }));
  }

  async function runOnMachine(cmd) {
    const name = myName, topic = `vm/${name}`;
    const operationId = `vm.${crypto.randomUUID()}`;
    const run = { name, cmd, operationId, at: Date.now() };
    runs.push(run); keepRuns(); render();
    try {
      // One fact: the command, and the drive writes it makes (the home rule checks them)
      const op = await session.submit({
        operationId,
        updates: [
          { topic, command: 'run', input: { command: { cmd, name, cwd: `/mnt/home/${name}` } } },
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
  }

  const live = createLiveView(session, derive, { onError: error => { $('status').textContent = `Not current: ${error.message}`; } });
  live.subscribe(snapshot => { if (snapshot?.value) { data = snapshot.value; render(); } });
  session.onStatus(status => { member = Boolean(status.canAuthor); render(); });
  session.extensions?.call?.('name.state', [])?.then(state => { names = state; render(); }).catch(() => {});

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
      await write('claimHome', { name });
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
    if (!cmd || !myName) return;
    $('machine-cmd').value = '';
    void runOnMachine(cmd);
  });
  setInterval(render, 30_000);
  render();
}

void boot().catch(error => { $('status').textContent = `Failed to open the commons: ${error?.message ?? error}`; });
