// A live machine in this browser: the commons machine's image, run by this device for as long as
// the tab holds it (chronolog-os `LiveMachine`). Nobody else runs it, and nothing runs on anyone's
// behalf: its drive is this device's log session, so every file it writes is a write this device
// signs, which the drive's home rule checks like any other.
//
// The machine's code (a bundled ES module) and its emulator (WebAssembly) are on the drive, put
// there when the page was set up (`setup.mjs`), so every copy of the page has the same ones.
//
// Served by the page's worker as owner methods; the tab draws the screen and sends keys.

export const LIVE_DIR = '/system/live';
const COMMONS_TOPIC = 'vm/commons';

const b64Decode = b64 => Uint8Array.from(atob(b64 || ''), c => c.charCodeAt(0));

async function readDriveFile(app, path) {
  const chunks = [];
  let offset = 0;
  for (;;) {
    const res = await app.query('vfs', { query: 'readRange', arguments: { path, offset, length: 1 << 20 } });
    if (!res) throw Object.assign(Error(`${path} is not on the drive: set the page up again`), { code: 'live_not_installed' });
    const bytes = b64Decode(res.base64);
    chunks.push(bytes);
    offset += bytes.byteLength;
    if (bytes.byteLength === 0 || offset >= (res.size ?? offset)) break;
  }
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.byteLength; }
  return out;
}

export function liveExtensions({ app }) {
  let loaded = null;
  let live = null; // { machine, term, pty, user, state, error }

  const load = () => (loaded ??= (async () => {
    const [js, wasm] = await Promise.all([readDriveFile(app, `${LIVE_DIR}/machine.js`), readDriveFile(app, `${LIVE_DIR}/reactor.wasm`)]);
    const url = URL.createObjectURL(new Blob([js], { type: 'text/javascript' }));
    try {
      return { lib: await import(/* @vite-ignore */ url), module: await WebAssembly.compile(wasm) };
    } finally {
      URL.revokeObjectURL(url);
    }
  })().catch(error => { loaded = null; throw error; }));

  const commons = async () => (await app.query(COMMONS_TOPIC, null).catch(() => null)) ?? null;

  async function open({ user, cols = 96, rows = 28 } = {}) {
    if (live && live.state !== 'closed' && live.user === user) return screen();
    if (live) await close();
    const state = await commons();
    if (!state?.image) throw Object.assign(Error('The commons machine is not set up'), { code: 'commons:machine_starting' });
    const me = Object.entries(state.accounts ?? {}).find(([, a]) => a.user === user);
    if (!me) throw Object.assign(Error('Claim a home first'), { code: 'commons:user_first' });
    const { lib, module } = await load();
    const term = new lib.AnsiTerminalBuffer({ cols, rows, maxScrollback: 1000 });
    const current = live = { user, term, state: 'starting', error: null, machine: null, pty: null };
    const homes = () => new Map(Object.values(state.accounts ?? {}).map(a => [a.user, a.uid]));
    const machine = new lib.LiveMachine({
      app,
      image: state.image,
      module,
      homes,
      onState: (s, detail) => {
        current.state = s;
        if (s === 'faulted' || s === 'halted') current.error = typeof detail === 'string' ? detail : JSON.stringify(detail);
      },
    });
    current.machine = machine;
    try {
      await machine.start();
      // The login's user first, then everyone else: the same users a command on the shared machine has
      const entries = [me, ...Object.entries(state.accounts ?? {}).filter(([p]) => p !== me[0])].map(([principal, a]) => `${a.user}:${a.uid}:${principal}`);
      await machine.setUsers(entries);
      const decoder = new TextDecoder();
      current.pty = await machine.openPty({
        user, cols, rows, from: 'browser',
        onData: bytes => current.term.write(decoder.decode(bytes, { stream: true })),
        onExit: () => { current.state = 'logged-out'; },
      });
      current.state = 'running';
    } catch (error) {
      current.state = 'failed';
      current.error = String(error?.message ?? error);
    }
    return screen();
  }

  function screen() {
    if (!live) return { state: 'closed', text: '', error: null };
    return {
      state: live.state,
      user: live.user,
      text: live.term.renderText(),
      cursor: { row: live.term.row, col: live.term.col },
      error: live.error,
      usage: live.machine ? { pagesFetched: live.machine.usage.pagesFetched, cycles: String(live.machine.usage.cycles) } : null,
    };
  }

  async function close() {
    const was = live;
    live = null;
    if (!was) return { state: 'closed' };
    try { was.pty?.close(); } catch {}
    await was.machine?.close().catch(() => {});
    return { state: 'closed' };
  }

  return {
    methods: {
      'live.open': options => open(options),
      'live.screen': () => screen(),
      'live.input': text => { live?.pty?.write(String(text)); return true; },
      'live.resize': (cols, rows) => { live?.pty?.resize(cols, rows); live?.term.resize(cols, rows); return true; },
      'live.close': () => close(),
    },
    access: { 'live.open': 'read', 'live.screen': 'read', 'live.input': 'read', 'live.resize': 'read', 'live.close': 'read' },
  };
}
