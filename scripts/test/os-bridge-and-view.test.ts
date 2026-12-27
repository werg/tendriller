// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VIEW_PROTOCOL_FORMAT,
  isChronologView,
  parseChronologViewFromOutput,
  validateChronologView,
} from '../../contract/view-protocol.ts';
import { createOsBridge, previewSandbox, withPreviewBaseHref } from '../../session/os-bridge.ts';
import type { OsSession } from '../../session/os-bridge-types.d.mts';
import type { DesktopWindow } from '../../docs/tutorial/templates/desktop/desktop-store.ts';
import type { BuildRecipe } from '../../docs/tutorial/shared/helpers/build-plan.ts';
import type { InstallOs } from '../../docs/tutorial/shared/helpers/pkg-registry.ts';
import type { RetainedBuild } from '../../docs/tutorial/shared/helpers/wasm-builder.ts';
import { fake } from './helpers/fake.ts';

type WmView = {
  packages: Record<string, { build?: string; derivation: { intent: string } }>;
  builds: Record<string, RetainedBuild & { intent: string }>;
  [key: string]: unknown;
};


test('chronolog-view/v1 protocol validation and parsing', () => {
  const doc = {
    format: VIEW_PROTOCOL_FORMAT,
    root: {
      type: 'stack',
      children: [
        { type: 'heading', level: 3, text: 'Report' },
        { type: 'metrics', items: [{ label: 'Revenue', value: '$4200' }] },
        { type: 'diff', diff: '--- a/app.ts\n+++ b/app.ts\n@@ -1,3 +1,4 @@\n a\n-b\n+B\n c\n+d' },
        { type: 'svg', svg: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>' },
      ],
    },
  };
  assert.equal(isChronologView(doc), true);
  assert.equal(validateChronologView(doc).ok, true);
  assert.equal(validateChronologView({ format: VIEW_PROTOCOL_FORMAT, root: { type: 'evil-script' } }).ok, false);

  const extracted = parseChronologViewFromOutput(`log line 1\n${JSON.stringify(doc)}\n`);
  assert.equal(extracted?.format, VIEW_PROTOCOL_FORMAT);
});

test('createOsBridge says what a run stored, previews without writing, and serves direct VFS & blobUrl', async () => {
  let rootHash = 'root-0';
  const files = new Map([['/shared/hello.txt', { text: 'hello world', mediaType: 'text/plain' }]]);
  let sharedSubmits = 0;
  let previews = 0;
  const ran = (updates: readonly { input?: unknown }[]) => {
    const cmd = (updates[0]?.input as { command?: { cmd?: string } } | undefined)?.command?.cmd ?? '';
    return { outcome: 'accepted', ...(cmd.includes('>') ? { applies: [{ topic: 'vfs', commands: [{ command: 'writeFile' }] }] } : {}), result: { result: { stdout: `ran:${cmd}\n`, stderr: '', exitCode: 0, cwd: '/mnt/shared' } } };
  };

  const mockSession = {
    async query(topic: string, input?: unknown): Promise<unknown> {
      const req = input as { operationId?: string } | null;
      if (topic === 'vfs') return (await mockSession.readView()).query(topic, input);
      return { operationId: req!.operationId, result: { stdout: 'committed\n', stderr: '', exitCode: 0, cwd: '/mnt/shared' } };
    },
    async readView() {
      return {
        topics: ['os/desktop', 'vfs'],
        async query(topic: string, input?: unknown) {
          const req = input as { query?: string; arguments?: Record<string, unknown>; operationId?: string } | null;
          if (topic === 'vfs' && req === null) return { rootHash };
          if (topic === 'vfs' && req?.query === 'readRange') {
            const f = files.get(String(req.arguments?.path));
            if (!f) return null;
            return req.arguments?.encoding === 'base64'
              ? { base64: Buffer.from(f.text).toString('base64'), size: f.text.length }
              : { text: f.text, size: f.text.length };
          }
          if (topic === 'vfs' && req?.query === 'stat') {
            const f = files.get(String(req.arguments?.path));
            return f ? { kind: 'file', size: f.text.length, hash: `h-${f.text.length}` } : null;
          }
          if (topic === 'vfs' && req?.query === 'readdir') {
            return [...files.keys()].map(p => ({ path: p, kind: 'file', size: files.get(p)!.text.length }));
          }
          return null;
        },
        release() {},
      };
    },
    async write(topic: string, command: string, said: unknown) {
      const input = said as { arguments: { path: string; base64?: string; text?: string; mediaType?: string } };
      if (topic === 'vfs' && command === 'writeFile') {
        const text = input.arguments.base64 ? Buffer.from(input.arguments.base64, 'base64').toString('utf8') : (input.arguments.text ?? '');
        files.set(input.arguments.path, { text, mediaType: input.arguments.mediaType ?? 'text/plain' });
        rootHash = `root-${files.size}`;
      }
      return { materialized: async () => ({ outcome: 'accepted' }) };
    },
    async simulate({ updates }: { updates: readonly { input?: unknown }[] }) {
      previews += 1;
      return { outcomes: [ran(updates)] };
    },
    async submit({ updates }: { updates: readonly { input?: unknown }[] }) {
      const done = ran(updates);
      // What changes nothing, the log answers without writing it
      if (!done.applies) return { stored: false, outcomes: [done] };
      sharedSubmits += 1;
      return { materialized: async () => ({ outcome: 'accepted' }) };
    },
  };

  const os = createOsBridge(fake<OsSession>(mockSession), { topic: 'os/desktop' });

  // Direct VFS read/write (0 shell calls!)
  assert.equal(await os.file('/mnt/shared/hello.txt').readText(), 'hello world');
  await os.file('/shared/new.txt').writeText('direct-vfs');
  assert.equal(await os.file('/shared/new.txt').readText(), 'direct-vfs');
  const listed = await os.tree('/shared').list();
  assert.equal(listed.length, 2);

  // A run that changes nothing is not stored
  const ro = await os.run('ls /mnt/shared');
  assert.equal(ro.ok, true);
  assert.equal(ro.stored, false);
  assert.equal(sharedSubmits, 0);

  // Mutating run -> one write of the shared log
  const rw = await os.run('echo hi > /mnt/shared/x.txt');
  assert.equal(rw.ok, true);
  assert.equal(rw.stored, true);
  assert.equal(sharedSubmits, 1);

  // Structured execBin escapes arguments safely; a preview writes nothing
  const q = await os.execBin('jq', ['-n', '{ok: true}'], { preview: true });
  assert.equal(q.stored, false);
  assert.equal(previews, 1);
  assert.match(q.stdout, /jq '-n'/u);

  // importFile + blobUrl memoization
  await os.importFile(new TextEncoder().encode('<svg/>'), '/shared/assets/a.svg', { mediaType: 'image/svg+xml' });
  const u1 = await os.blobUrl('/shared/assets/a.svg');
  const u2 = await os.blobUrl('/shared/assets/a.svg');
  assert.ok(u1 && u1.startsWith('blob:'));
  assert.equal(u1, u2);
  // VFS-authored HTML never becomes an active document in this page's origin through a blob URL
  await os.file('/shared/x.html').writeText('<script>parent.document.title = 1</script>');
  const htmlUrl = await os.blobUrl('/shared/x.html');
  assert.ok(htmlUrl);
  const html = await (await fetch(htmlUrl)).blob();
  assert.equal(html.type, 'text/plain;charset=utf-8');
  os.revokeBlobUrls();
});

test('mountPreviewIframe runs a staged build in an opaque-origin sandbox, never the page origin', () => {
  const os = createOsBridge({}, { topic: 'os/desktop' });
  const order: string[] = [];
  const frame = {
    attrs: new Map([['sandbox', 'allow-scripts allow-same-origin allow-top-navigation allow-forms']]),
    hidden: true,
    _srcdoc: '',
    getAttribute(name: string) { return this.attrs.get(name) ?? null; },
    setAttribute(name: string, value: unknown) { order.push(`attr:${name}`); this.attrs.set(name, String(value)); },
    set srcdoc(value: string) { order.push('srcdoc'); this._srcdoc = value; },
    get srcdoc() { return this._srcdoc; },
  };
  assert.equal(os.mountPreviewIframe(frame, { srcdoc: '<script>parent.document.title = 1</script>' }), true);
  // The sandbox is set before srcdoc navigates, and drops the tokens that would lend it this origin or let it leave
  assert.deepEqual(order, ['attr:sandbox', 'srcdoc']);
  assert.equal(frame.attrs.get('sandbox'), 'allow-scripts allow-forms');
  assert.equal(frame.hidden, false);

  // An iframe with no sandbox attribute still gets allow-scripts + allow-forms
  const bare = { attrs: new Map<string, string>(), getAttribute(n: string) { return this.attrs.get(n) ?? null; }, setAttribute(n: string, v: string) { this.attrs.set(n, v); }, srcdoc: '' };
  os.mountPreviewIframe(fake(bare), { srcdoc: '<!doctype html><html><head></head><body><p>x</p></body></html>' }, { origin: 'https://page.example' });
  assert.equal(bare.attrs.get('sandbox'), 'allow-scripts allow-forms');
  assert.match(bare.srcdoc, /<base href="https:\/\/page\.example\/">/);
  // Existing <base> tags are preserved unchanged
  assert.equal(withPreviewBaseHref('<head><base href="https://other.example/"></head>', 'https://page.example'), '<head><base href="https://other.example/"></head>');

  assert.equal(previewSandbox('ALLOW-SAME-ORIGIN allow-popups-to-escape-sandbox allow-modals'), 'allow-scripts allow-forms allow-modals');
  assert.equal(previewSandbox(null), 'allow-scripts allow-forms');
  assert.equal(os.mountPreviewIframe(frame, {}), false);
});

for (const writeTarget of ['log', 'family'] as const) {
  test(`createOsBridge runs real Wasm once and sends a ${writeTarget}-targeted mutation`, async t => {
    const { createLog, createLogIdentity, LogApplicationSession, LogService } = await import('@chronolog/peer-session/log-service');
    const { MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
    const { createOs, claimOsAccount, bindOsServices } = await import('@chronolog/wasm-os');
    const identity = createLogIdentity();
    const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
    const genesis = await createLog(host, {
      creator: identity,
    });
    const app = await LogApplicationSession.open({
      genesis,
      host,
      identity,
      store: new MemoryBytesStore(),
      syncIntervalMs: 0,
      writeTarget,
      derive: { policy: { mode: 'execute' } },
    });
    t.after(() => app.close());
    await app.sync();
    await createOs(app, { name: 'desktop' });
    await claimOsAccount(app, { name: 'desktop', accountName: 'ada' });
    await bindOsServices(app, { name: 'desktop' });
    let executions = 0;
    let operation: Awaited<ReturnType<typeof app.submit>> | undefined;
    const original = WebAssembly.Instance;
    WebAssembly.Instance = new Proxy(original, {
      construct(target, args) {
        if (WebAssembly.Module.imports(args[0]).some(i => i.module === 'wasi_snapshot_preview1' && i.name === 'args_get')) ++executions;
        return Reflect.construct(target, args);
      },
    });
    t.after(() => { WebAssembly.Instance = original; });
    const bridgeSession = {
      readView: app.readView.bind(app),
      simulate: app.simulate.bind(app),
      query: app.query.bind(app),
      async submit(submission: Parameters<typeof app.submit>[0]) { return operation = await app.submit(submission); },
    };
    const os = createOsBridge(bridgeSession);
    const run = await os.run('echo once > /mnt/once', { cwd: '/mnt' });
    assert.equal(run.ok, true, run.reason ?? run.stderr);
    assert.equal(run.stored, true);
    assert.equal(executions, 1);
    assert.ok(operation);
    assert.equal((await operation.materialized()).outcome, 'accepted');
    assert.equal(await os.file('/once').readText(), 'once\n');
    const { decodeEntry, readEntry } = await import('@chronolog/peer-session');
    const history = await app.exportHistory({ factIds: [operation.id] });
    assert.equal(history.facts.length, 1);
    const command = readEntry(decodeEntry(history.facts[0].entry));
    assert.equal(command.family !== null ? 'family' : 'log', writeTarget);
    const claimNotes = (entry: { notes?: readonly { relation: string; value?: unknown }[] }) =>
      (entry.notes ?? []).filter(note => note.relation === 'claim');
    assert.equal(claimNotes(command).length, 0, 'the write went out before its run: the claim is an entry of its own');
    await app.session.publishAttestations(); // now, not once it is quiet
    await app.sync();
    const pulled = await host.pullAfter(genesis.logId, '/', '');
    const claims = pulled.entries.map(entry => (entry.entry ? readEntry(decodeEntry(entry.entry)) : null)).filter((fact): fact is NonNullable<typeof fact> => fact !== null && claimNotes(fact).length > 0);
    assert.equal(claims.length, 1);
    assert.equal(claims[0].family, null, 'derivation claims must never be family-targeted');
    assert.equal((claimNotes(claims[0])[0].value as { runtime?: string }).runtime, 'wasi-proc-v3');

    const staged = await os.run('chronolog mail send admin hello && chronolog sudo touch /mnt/must-not-run', { cwd: '/mnt' });
    assert.equal(staged.ok, true, staged.reason ?? staged.stderr);
    assert.equal(staged.stored, true);
    assert.equal(executions, 2, 'the signed topic mutation also shares one Wasm execution');
    assert.equal((await app.query('mail', null) as { messages: { from: { user: string } }[] }).messages[0].from.user, 'ada');
    const [request] = Object.values((await app.query('sudo', null) as { requests: Record<string, { argv: string[]; status: string }> }).requests);
    assert.deepEqual(request.argv, ['touch', '/mnt/must-not-run']);
    assert.equal(request.status, 'approved', 'alone, your own vote approves; staging still runs nothing');
    assert.equal(await os.file('/must-not-run').stat(), null);
  });
}

test('os.run hands its AbortSignal to the submission, on a branch and on the page, and an abort there fails the run', async () => {
  const seen: (AbortSignal | undefined)[] = [];
  // Waits as a log does while it prepares a write
  const submit = async ({ signal }: { signal?: AbortSignal }) => {
    seen.push(signal);
    return new Promise<never>((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)));
  };
  const readView = async () => ({ topics: [], async query() { return null; }, release() {} });
  const os = createOsBridge({ readView, submit }, { topic: 'os/desktop' });
  for (const branch of [{ readView, submit, async query() { return null; } }, null]) {
    const abort = new AbortController();
    const running = os.run('sleep 30', { branch, signal: abort.signal });
    setTimeout(() => abort.abort(), 5);
    await assert.rejects(running, (error: Error) => error.name === 'AbortError');
    assert.equal(seen.at(-1), abort.signal);
  }
  assert.equal(seen.length, 2);
});

test('pkg-registry parseTar and parseZip extract package entries cleanly', async () => {
  const { parseTar, parseZip } = await import('../../docs/tutorial/shared/helpers/pkg-registry.ts');
  // Build a minimal 1024-byte USTAR tar containing package/index.mjs -> "export const x = 42;\n"
  const payload = new TextEncoder().encode('export const x = 42;\n');
  const tar = new Uint8Array(1536);
  const nameBytes = new TextEncoder().encode('package/index.mjs');
  tar.set(nameBytes, 0);
  const sizeOct = payload.byteLength.toString(8).padStart(11, '0');
  tar.set(new TextEncoder().encode(sizeOct), 124);
  tar[156] = 48; // '0' regular file
  tar.set(payload, 512);
  const tarFiles = parseTar(tar);
  assert.equal(tarFiles.length, 1);
  assert.equal(tarFiles[0].name, 'package/index.mjs');
  assert.equal(new TextDecoder().decode(tarFiles[0].bytes), 'export const x = 42;\n');

  // Build a minimal stored ZIP containing demo/__init__.py -> "VAL = 7\n"
  const pyBytes = new TextEncoder().encode('VAL = 7\n');
  const zName = new TextEncoder().encode('demo/__init__.py');
  const localLen = 30 + zName.length + pyBytes.length;
  const cdLen = 46 + zName.length;
  const zip = new Uint8Array(localLen + cdLen + 22);
  const dv = new DataView(zip.buffer);
  dv.setUint32(0, 0x04034b50, true);
  dv.setUint16(26, zName.length, true);
  zip.set(zName, 30);
  zip.set(pyBytes, 30 + zName.length);
  dv.setUint32(localLen, 0x02014b50, true);
  dv.setUint32(localLen + 20, pyBytes.length, true);
  dv.setUint16(localLen + 28, zName.length, true);
  dv.setUint32(localLen + 42, 0, true);
  zip.set(zName, localLen + 46);
  const eocdOff = localLen + cdLen;
  dv.setUint32(eocdOff, 0x06054b50, true);
  dv.setUint16(eocdOff + 10, 1, true);
  dv.setUint32(eocdOff + 12, cdLen, true);
  dv.setUint32(eocdOff + 16, localLen, true);
  const zipFiles = await parseZip(zip);
  assert.equal(zipFiles.length, 1);
  assert.equal(zipFiles[0].name, 'demo/__init__.py');
  assert.equal(new TextDecoder().decode(zipFiles[0].bytes), 'VAL = 7\n');
});

test('os.writeFiles chunks large batches under 48 KiB and throws on rejected outcome', async () => {
  const batches: { command: string; input: { arguments: { text?: string } } }[][] = [];
  let rejectNext = false;
  const mockSession = {
    async readView() {
      return {
        async query(_topic: string, q: { query?: string; arguments?: { path?: string } } | null) {
          if (q?.query === 'stat') return q.arguments?.path === '/shared' ? { kind: 'dir' } : null;
          return null;
        },
        release() {},
      };
    },
    async submit(sub: { updates: readonly { command?: string; input?: unknown }[] }) {
      batches.push(sub.updates as typeof batches[number]);
      const shouldReject = rejectNext;
      return {
        async materialized() {
          return shouldReject ? { outcome: 'rejected', rejectionCode: 'vfs:file_too_large' } : { outcome: 'accepted' };
        },
      };
    },
  };
  const os = createOsBridge(mockSession);
  await os.writeFiles([
    { path: '/shared/a.js', text: 'a'.repeat(30_000) },
    { path: '/shared/b.js', text: 'b'.repeat(30_000) },
    { path: '/shared/c.js', text: 'c'.repeat(5_000) },
  ]);
  assert.equal(batches.length, 2, '30K + 30K + 5K must split across 2 <=44K batches');
  assert.equal(batches[0].length, 1);
  assert.equal(batches[1].length, 2);

  // Single file > 30 KiB (like tabulate/__init__.py at 108 KiB) must chunk into writeFile + append ops!
  batches.length = 0;
  await os.writeFiles([{ path: '/shared/big.py', text: 'p'.repeat(108_000) }]);
  assert.equal(batches.length, 3, 'pack 108 KB of plain text into three bounded operations');
  assert.ok(batches.every(batch => new TextEncoder().encode(JSON.stringify(batch)).length <= 44 * 1024));
  assert.equal(batches.flat()[0].command, 'writeFile');
  assert.ok(batches.flat().slice(1).every(update => update.command === 'append'));
  assert.equal(batches.flat().map(u => u.input.arguments.text).join(''), 'p'.repeat(108_000));

  rejectNext = true;
  await assert.rejects(
    () => os.writeFiles([{ path: '/shared/fail.js', text: 'x' }]),
    /vfs_write_rejected:vfs:file_too_large/,
  );
});

test('pkg-registry cargo FOD vendorer verifies SHA-256 checksums, unpacks transitive crates, and refuses tampered bytes', async () => {
  const { installCargoCrate } = await import('../../docs/tutorial/shared/helpers/pkg-registry.ts');
  const { gzipSync } = await import('node:zlib');
  const { createHash } = await import('node:crypto');

  const makeTar = (entries: [string, string][]) => {
    const blocks: Buffer[] = [];
    for (const [name, content] of entries) {
      const data = Buffer.from(content, 'utf8');
      const header = Buffer.alloc(512);
      header.write(name, 0, 'utf8');
      header.write('0000644\0', 100, 'utf8');
      header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'utf8');
      header[156] = 48; // '0'
      header.write('ustar\0', 257, 'utf8');
      header.write('00', 263, 'utf8');
      blocks.push(header);
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) blocks.push(Buffer.alloc(pad));
    }
    blocks.push(Buffer.alloc(1024));
    return gzipSync(Buffer.concat(blocks));
  };

  const depGz = makeTar([['dep-0.1.0/src/lib.rs', 'pub fn v() -> u32 { 7 }\n']]);
  const depSha = createHash('sha256').update(depGz).digest('hex');
  const mainGz = makeTar([['demo-1.2.3/src/lib.rs', 'pub fn hi() -> u32 { dep::v() }\n']]);
  const mainSha = createHash('sha256').update(mainGz).digest('hex');

  const vfs = new Map<string, string | Uint8Array>();
  // A deliberately partial OS handle: an install here only reads text and writes files
  const fakeOs = fake<InstallOs>({
    file: (path: string) => ({
      async readText() { return (vfs.get(path) as string | undefined) ?? null; },
      async readSnapshot() { return { text: (vfs.get(path) as string | undefined) ?? null, expectedVersion: vfs.has(path) ? 1 : 0 }; },
    }),
    async writeFiles(writes: readonly { path: string; text?: string; bytes?: Uint8Array }[]) {
      for (const w of writes) vfs.set(w.path, w.text ?? w.bytes ?? '');
      return { outcome: 'accepted' };
    },
  });

  const okFetch = async (url: string | URL | Request) => {
    const s = String(url);
    if (s.endsWith('/de/mo/demo')) {
      return new Response(JSON.stringify({ name: 'demo', vers: '1.2.3', cksum: mainSha, yanked: false, deps: [{ name: 'dep', kind: 'normal', optional: false, target: null }] }));
    }
    if (s.endsWith('/3/d/dep')) {
      return new Response(JSON.stringify({ name: 'dep', vers: '0.1.0', cksum: depSha, yanked: false, deps: [] }));
    }
    if (s.endsWith('demo-1.2.3.crate')) return new Response(mainGz);
    if (s.endsWith('dep-0.1.0.crate')) return new Response(depGz);
    return new Response(null, { status: 404 });
  };

  const res = await installCargoCrate(fakeOs, 'demo', { fetchImpl: okFetch });
  assert.equal(res.name, 'demo');
  assert.equal(res.version, '1.2.3');
  assert.equal(res.sha256, mainSha);
  assert.deepEqual(res.transitive, ['dep@0.1.0']);
  assert.match(String(vfs.get('/shared/Cargo.toml')), /demo = "1.2.3"/);
  assert.match(String(vfs.get('/shared/Cargo.lock')), new RegExp(mainSha));
  assert.match(String(vfs.get('/shared/.cargo/config.toml')), /vendored-sources/);
  assert.match(String(vfs.get('/shared/vendor/dep-0.1.0/src/lib.rs')), /pub fn v/);

  // Tampered crate tarball must be rejected by FOD SHA-256 check
  const badFetch = async (url: string | URL | Request) => String(url).endsWith('.crate')
    ? new Response('tampered')
    : okFetch(url);
  await assert.rejects(installCargoCrate(fakeOs, 'demo', { fetchImpl: badFetch }), /SHA-256 mismatch/);
});

test('wasm-builder compiles C (wcc) & WAT (wasm-tools) inside real Chronolog OS, strips custom sections, consumes the derived build, and executes RGBA-Wasm', async t => {
  const { readFileSync } = await import('node:fs');
  const { LogApplicationSession, LogService, createLog, createLogIdentity, notaryPolicy } = await import('@chronolog/peer-session/log-service');
  const { MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
  const { createOs, claimOsAccount, installOsPackage } = await import('@chronolog/wasm-os');
  const { importWasmOsModule, resolveWasmArtifact } = await import('../../tools/cli/lib/wasm-os-runtime.ts');
  const { putWasiToolPackage } = await importWasmOsModule('registry.mjs');
  const { extractZipEntries } = await importWasmOsModule('env.mjs');
  const { createOsBridge } = await import('../../session/os-bridge.ts');
  const { compileAppInSandbox, STARTER_BUILD_APPS, stripWasmCustomSections, publishCompiledRoomApp, sha256Hex } = await import('../../docs/tutorial/shared/helpers/wasm-builder.ts');
  const { inspectPackage } = await import('../../docs/tutorial/templates/desktop/portable-apps.ts');
  const { buildPackage } = await import('../../docs/tutorial/shared/helpers/build-plan.ts');

  // 1. Unit check stripWasmCustomSections removes custom section id=0 while keeping valid Wasm
  const baseModule = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const withCustom = Uint8Array.from([...baseModule, 0x00, 0x05, 0x04, 0x6e, 0x61, 0x6d, 0x65]);
  const stripped = stripWasmCustomSections(withCustom);
  assert.deepEqual([...stripped.bytes], [...baseModule]);
  assert.deepEqual(stripped.strippedSections, ['name']);
  assert.equal(stripped.savedBytes, 7);

  // 2. Real in-sandbox compilation of starter C (wcc) + WAT (wasm-tools) apps!
  const hostIdentity = createLogIdentity();
  const host = new LogService({ identity: hostIdentity, store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  const genesis = await createLog(host, {
    creator: identity,
    creatorAccountId: 'builder-test',
    finality: notaryPolicy(hostIdentity.publicKeyHex, { quietMs: 3_000, intervalMs: 20 }),
  });
  const { nativeJets } = await import('../../docs/tutorial/shared/helpers/native-jets.ts');
  const jetRegistry = await nativeJets();
  const app = await LogApplicationSession.open({
    jetRegistry,
    genesis,
    host,
    identity,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' } },
  });
  t.after(() => app.close());
  await app.sync();
  await createOs(app, { name: 'desktop', drive: 'vfs' });
  await claimOsAccount(app, { name: 'desktop', accountName: 'ada' });
  const wtPkg = await putWasiToolPackage(app.cas, { name: 'wasm-tools', wasmBytes: new Uint8Array(readFileSync(resolveWasmArtifact('wasm-tools.wasm'))) });
  await installOsPackage(app, { name: 'desktop', pkgName: 'wasm-tools', ref: wtPkg.ref });
  const wccLibFiles = extractZipEntries(readFileSync(resolveWasmArtifact('wcc.lib.zip')));
  const wccPkg = await putWasiToolPackage(app.cas, { name: 'wcc', wasmBytes: new Uint8Array(readFileSync(resolveWasmArtifact('wcc.wasm'))), libFiles: wccLibFiles });
  await installOsPackage(app, { name: 'desktop', pkgName: 'wcc', ref: wccPkg.ref });

  const { imports, topics } = await import('../../docs/tutorial/templates/desktop/domain.ts');
  const { bindPageTopics } = await import('../../session/log-page.ts');
  await bindPageTopics(app, { cas: app.cas, topics: { wm: topics.wm }, imports });
  const os = createOsBridge(app, { topic: 'os/desktop' });
  const plasma = STARTER_BUILD_APPS.find(a => a.id === 'plasma-c')!;
  const mandel = STARTER_BUILD_APPS.find(a => a.id === 'mandelbrot-wat')!;
  await os.writeFiles([
    { path: plasma.sourcePath, text: plasma.source, mediaType: 'text/plain' },
    { path: mandel.sourcePath, text: mandel.source, mediaType: 'text/plain' },
  ]);

  for (const starter of [plasma, mandel]) {
    const compiled = await compileAppInSandbox(os, {
      name: starter.name,
      title: starter.title,
      language: starter.language,
      kind: starter.kind,
      sourcePath: starter.sourcePath,
      width: starter.width,
      height: starter.height,
      stateBytes: starter.stateBytes,
      buttons: starter.buttons,
    });
    assert.match(compiled.drvHash, /^[0-9a-f]{64}$/);
    assert.match(compiled.outputSha256, /^[0-9a-f]{64}$/);
    const wm = await app.query('wm', { query: 'wm', arguments: {} }) as WmView;
    const receipt = wm.builds[compiled.drvHash];
    assert.equal(receipt.rawDigest, compiled.receipt.rawDigest);
    assert.deepEqual(receipt.usage, compiled.receipt.usage);
    assert.ok((receipt.usage?.wasmOps ?? 0) > 0);
    assert.equal(receipt.operationId, compiled.receipt.operationId);
    const wmCommand = async (command: string, args: unknown) => {
      const op = await app.submit({ updates: [{ topic: 'wm', command, input: { command, arguments: args } }] });
      const result = await op.materialized();
      if (result.outcome !== 'accepted') throw Error(result.rejectionCode ?? undefined);
    };
    await publishCompiledRoomApp({ os, compiled, wmCommand, prefix: '/shared/packages' });
    const after = await app.query('wm', { query: 'wm', arguments: {} }) as WmView;
    assert.equal(after.packages['pkg-' + starter.name].derivation.intent, receipt.intent);
    const forgedBytes = buildPackage(receipt.drv as BuildRecipe, receipt.drvHash, 'AAAA');
    const forged = {
      name: 'pkg-' + starter.name,
      title: starter.title,
      bytes: forgedBytes.length,
      build: await sha256Hex(forgedBytes),
      base: compiled.packageBuild,
      prefix: '/shared/packages',
      recipe: receipt.drvHash,
      artifact: 'AAAA',
    };
    await assert.rejects(wmCommand('installPackage', forged), /wm:artifact_mismatch/);
    const cold = await LogApplicationSession.open({
      genesis,
      host,
      identity,
      store: new MemoryBytesStore(),
      syncIntervalMs: 0,
      derive: { policy: { mode: 'execute' } },
    });
    t.after(() => cold.close());
    await cold.sync();
    const cache = (await cold.query('wm', { query: 'wm', arguments: {} }) as WmView).builds;
    const cachedOs = createOsBridge(cold, { topic: 'os/desktop' });
    const again = await compileAppInSandbox({ ...cachedOs, run: () => assert.fail('recompiled'), writeFiles: () => assert.fail('rewrote unchanged files') }, { ...starter, builds: cache });
    assert.equal(again.reused, true);
    assert.deepEqual(again.receipt, compiled.receipt);
    // A competing file write can land between staging and the signed install.
    const tamper = {
      ...os,
      run: async (...args: Parameters<typeof os.run>) => {
        await os.writeFiles([{ path: '/shared/packages/pkg-' + compiled.packageBuild + '-0', bytes: new Uint8Array([0]) }], { push: true });
        await new Promise(resolve => setTimeout(resolve, 2));
        return os.run(...args);
      },
    };
    await assert.rejects(publishCompiledRoomApp({ os: tamper, compiled: again, existingPackages: after.packages }), /wm:stale_build/);
    const damaged = compiled.buildDir + '/' + starter.name + '.opt.wasm';
    await os.writeFiles([{ path: damaged, bytes: new Uint8Array([0]) }]);
    const repairs: string[] = [];
    const repair = await compileAppInSandbox({
      ...os,
      writeFiles: async (files, options) => {
        repairs.push(...files.map(file => file.path));
        return os.writeFiles(files, options);
      },
    }, { ...starter, builds: after.builds });
    assert.equal(repair.reused, true);
    assert.deepEqual(repairs, [damaged]);
    await os.writeFiles([{ path: starter.sourcePath, text: starter.source + '\n', mediaType: 'text/plain' }]);
    await assert.rejects(publishCompiledRoomApp({ os, compiled: again, existingPackages: after.packages }), /wm:stale_build/);
    assert.ok(compiled.packageBytes);
    const inspected = await inspectPackage(compiled.packageBytes);
    assert.equal(inspected.id, `pkg-${starter.name}`);
    // Actually instantiate and step the compiled Wasm module!
    const mem = new WebAssembly.Memory({ initial: 1 });
    assert.ok(inspected.module);
    const inst = await WebAssembly.instantiate(await WebAssembly.compile(inspected.module), { env: { memory: mem } });
    (inst.exports.step as (a: number, b: number, c: number) => unknown)(0, 0, 0);
    const pixels = new Uint8Array(mem.buffer, starter.stateBytes, starter.width * starter.height * 4);
    assert.equal(pixels[3], 255, `${starter.name} rendered opaque RGBA pixels`);
    const { linkStep } = await import('../../docs/tutorial/shared/helpers/step-link.ts');
    const { executeWasiProcV3 } = await import('@chronolog/peer-session/kernel');
    const program = 'cas:sha256-' + await app.cas.put(linkStep(inspected.module!, inspected.length), [], 'public');
    const { output: result } = await executeWasiProcV3({
      cas: app.cas,
      partition: 'public',
      context: null,
      inputs: { stdinBase64: 'AAAA' },
      descriptor: { format: 'chronolog-wasi-process-descriptor/v4', profile: 'wasi-proc-v3', maxMemoryBytes: 196608, maxFuel: 100000000, program },
    });
    const output = result as { exitCode: number; rejected?: string; stdout: string };
    assert.equal(output.exitCode, 0, output.rejected);
    assert.deepEqual(Buffer.from(output.stdout, 'base64'), Buffer.from(mem.buffer, 0, inspected.length));
  }
  if (jetRegistry) {
    const diagnostics = jetRegistry.diagnostics();
    console.log('Build jets', JSON.stringify(diagnostics).slice(0, 480));
    assert.deepEqual(diagnostics.divergences, []);
    assert.ok(diagnostics.hits >= 3, 'two compiler commands must hit the jet after registration');
    const rate = Number(process.env.CHRONOLOG_JET_AUDIT_RATE ?? 0);
    if (rate === 0) assert.equal(diagnostics.audits, 0, 'trusted local jet avoids duplicate execution');
    if (rate === 1) assert.ok(diagnostics.audits >= 2, 'strict mode compares both compiler commands');
  }
});

test('opening a process and its window never falls back to two facts nor waits for settlement', async () => {
  const { submitProcessWindow } = await import('../../docs/tutorial/shared/helpers/proc-operation.ts');
  const proc = fake<import('@chronolog/wasm-os/shapes').CommandUpdate>({ topic: 'procs', command: 'fork' });
  const win = { id: 'win-child', pid: 'child' } as DesktopWindow;
  const attempts: { operationId?: string; updates: readonly unknown[] }[] = [];
  let result: { outcome: string; conflictRecorded?: boolean } | undefined;
  const session = {
    async submit(spec: { operationId?: string; updates: readonly unknown[] }) {
      attempts.push(spec);
      if (!result) throw Error('CROSS_DOMAIN_WRITE');
      // A forked or new window opens on the session's own fold of the write
      return {
        materialized: async () => result as { outcome: 'accepted' | 'rejected'; conflictRecorded?: boolean },
        finalized: () => assert.fail('a new window never waits for settlement'),
      };
    },
  };
  const send = () => submitProcessWindow(fake<Parameters<typeof submitProcessWindow>[0]>(session as unknown as Parameters<typeof submitProcessWindow>[0]), proc, win as unknown as Record<string, unknown>, 'proc.fork.child');
  await assert.rejects(send, /CROSS_DOMAIN_WRITE/);
  assert.equal(attempts.length, 1);
  result = { outcome: 'accepted', conflictRecorded: true };
  await assert.rejects(send, /refused/);
  result = { outcome: 'accepted' };
  assert.equal(await send(), result);
  for (const spec of attempts) {
    assert.equal(spec.operationId, 'proc.fork.child');
    assert.deepEqual(spec.updates, [proc, {
      topic: 'wm',
      command: 'openWindow',
      input: { command: 'openWindow', arguments: win },
    }]);
  }
});

test('interrupted reads, missing receipts and stale editors never report success', async () => {
  let submissions = 0;
  let interrupted = true;
  let captured: { expectedVersion?: number; expectedPageRoot?: string; onConflict?: string } | undefined;
  const os = createOsBridge({
    query: async () => { if (interrupted) throw Error('FOLD_INTERRUPTED'); return null; },
    readView: async () => ({
      topics: [],
      query: async (_: string, q: { query: string; arguments: { path: string } }) => {
        if (interrupted) throw Error('FOLD_INTERRUPTED');
        if (q.query === 'readRange') return { text: '', version: 7, pageRoot: 'root' };
        return null;
      },
      release() {},
    }),
    submit: async () => { submissions++; return { materialized: async () => ({ outcome: 'accepted' }) }; },
    write: async (_: string, _cmd: string, input: { arguments: typeof captured }) => {
      captured = input.arguments;
      return { materialized: async () => ({ outcome: 'rejected', rejectionCode: 'vfs:version_conflict' }) };
    },
  });
  const file = os.file('/test');
  for (const read of [file.stat, file.readText, file.readBytes, os.tree('/').list]) await assert.rejects(read, /FOLD_INTERRUPTED/);
  // Written, and reading what it did failed: the error names the write
  await assert.rejects(os.run('ls', { operationId: 'first' }), (e: Error & { operationId?: string; phase?: string }) => e.operationId === 'first' && e.phase === 'output' && e.message === 'FOLD_INTERRUPTED');
  interrupted = false;
  const missing = await os.run('ls', { operationId: 'second' });
  assert.deepEqual([missing.ok, missing.accepted, missing.stored, missing.reason], [false, false, true, 'os:not_settled']);
  assert.equal(submissions, 2);
  const draft = await file.readSnapshot();
  assert.equal(draft.text, '');
  await assert.rejects(file.writeText('draft', draft), /version_conflict/);
  assert.equal(captured?.expectedVersion, 7);
  assert.equal(captured?.expectedPageRoot, 'root');
  assert.equal(captured?.onConflict, 'reject');
});

test('file writes and removes resolve on the local fold and never wait for finality', async () => {
  // A notary that never settles: finalized() never resolves.
  const never = new Promise(() => {});
  let finalizedCalls = 0;
  const op = { materialized: async () => ({ outcome: 'accepted' }), finalized: () => { finalizedCalls++; return never; } };
  const os = createOsBridge({
    readView: async () => ({ query: async () => ({ text: 'old', version: 3, pageRoot: 'root' }) }),
    write: async () => op,
  });
  const file = os.file('/note.txt');
  const written = await file.writeText('new');
  assert.equal(written.version, 4);
  await file.writeBytes(new Uint8Array([1, 2]));
  await file.remove();
  assert.equal(finalizedCalls, 0);
});

test('a bound query named like the OS topic cannot redirect a command receipt', async () => {
  const os = createOsBridge({
    definition: { queries: { 'os/desktop': { topic: 'other' } } },
    async query() { assert.fail('named application route shadows direct topic queries'); },
    async submit() { return { async materialized() { return { outcome: 'accepted' }; } }; },
    async readView() {
      return {
        topics: [],
        async query(topic: string, input: { operationId: string }) {
          assert.equal(topic, 'os/desktop');
          return { operationId: input.operationId, result: { exitCode: 0, stdout: 'pinned' } };
        },
        release() {},
      };
    },
  });
  assert.equal((await os.run('ls', { operationId: 'actual' })).stdout, 'pinned');
});

test('native shell submits the caller ID and validates the scoped receipt without changing the retry ID', async () => {
  let receipt = 'scoped.shell';
  const session = {
    scopeOperationId: (id: string) => 'scoped.' + id,
    async readView() { return { topics: [], async query() { return null; }, release() {} }; },
    async submit({ operationId }: { operationId?: string }) {
      assert.equal(operationId, 'shell');
      return { async materialized() { return { outcome: 'accepted' }; } };
    },
    async query(topic: string, input: unknown) {
      assert.equal(topic, 'os/desktop');
      assert.deepEqual(input, { query: 'result', operationId: 'scoped.shell' });
      return { operationId: receipt, result: { exitCode: 0, stdout: 'sales.csv\n' } };
    },
  };
  const os = createOsBridge(fake<OsSession>(session), { topic: 'os/desktop' });
  const run = () => os.run('ls', { operationId: 'shell' });
  const result = await run();
  assert.equal(result.operationId, 'shell');
  assert.equal(result.stdout, 'sales.csv\n');
  receipt = 'shell';
  await assert.rejects(run(), (err: Error & { operationId?: string; phase?: string }) => err.operationId === 'shell' && err.phase === 'output' && err.message === 'OS_RECEIPT_MISMATCH');
});

test('a program started in a terminal is sent by its words, and its refusal is told', async () => {
  const sent: unknown[] = [];
  const session = {
    async readView() { return { topics: [], async query() { return null; }, release() {} }; },
    async submit({ updates }: { readonly updates: readonly { readonly input?: unknown }[] }) {
      sent.push(updates[0]?.input);
      return { async materialized() { return { outcome: 'rejected', rejectionCode: 'os:needs_terminal' }; } };
    },
  };
  const os = createOsBridge(fake<OsSession>(session), { topic: 'os/desktop' });
  const result = await os.run('node ask.js', { cwd: '/mnt', terminal: ['node', 'ask.js'] });
  assert.deepEqual(sent, [{ command: { argv: ['node', 'ask.js'], cwd: '/mnt' }, terminal: true }]);
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'os:needs_terminal');
});

test('file delete checks the revision opened by the editor and refuses a replacement', async () => {
  const path = '/shared/note.txt';
  const original = { version: 1, pageRoot: 'bytes', opId: 'one' };
  let current = original;
  const os = createOsBridge({
    readView: async () => ({ query: async (_: string, q: { query: string; arguments: { path: string } }) => q.query === 'stat' ? current : { text: 'hello', version: 1, pageRoot: 'bytes' } }),
    write: async (_: string, command: string, input: { arguments: { basedOnReads: unknown } }) => {
      assert.equal(command, 'delete');
      assert.deepEqual(input.arguments.basedOnReads, { [path]: original });
      return { materialized: async () => current.opId === 'one' ? { outcome: 'accepted' } : { outcome: 'rejected', rejectionCode: 'vfs:stale_read' } };
    },
  });
  const file = os.file(path);
  const draft = await file.readSnapshot();
  current = { ...original, opId: 'replacement' };
  await assert.rejects(file.remove(draft), /vfs:stale_read/);
  current = original;
  await file.remove(draft);
});

test('process refusals expose the failed update and operation id to agent callers', async () => {
  const os = createOsBridge({
    async submit() {
      return {
        materialized: async () => ({
          outcome: 'rejected',
          rejectionCode: 'ATOMIC_FACT_ROLLED_BACK',
          outcomes: [
            { outcome: 'rejected', reason: 'ATOMIC_FACT_ROLLED_BACK' },
            { outcome: 'rejected', reason: 'proc:input_moved' },
          ],
        }),
      };
    },
  }, { topic: 'os/desktop' });
  await assert.rejects(os.job.submitBatch([{ topic: 'procs' }, { topic: 'procs' }], { operationId: 'retry' }),
    (error: Error & { code?: string; operationId?: string; outcome?: string }) => error.outcome === 'rejected' && error.code === 'proc:input_moved' && error.operationId === 'retry');
});

test('bridge retains caller identity on lost write and process acknowledgements', async () => {
  const ids: (string | undefined)[] = [];
  const fail = (options: { operationId?: string }) => {
    ids.push(options.operationId);
    return { async materialized() { throw Error('worker went away'); } };
  };
  const os = createOsBridge({
    write: async (_: string, _cmd: string, _input: unknown, options: { operationId?: string }) => fail(options),
    submit: async (options: { operationId?: string }) => fail(options),
  });
  const uncertain = (error: Error & { operationId?: string; phase?: string }) =>
    error.operationId === 'same' && error.phase === 'materialized' && error.message === 'worker went away';
  await assert.rejects(os.file('/test').writeText('x', { expectedVersion: 0, operationId: 'same' }), uncertain);
  await assert.rejects(os.job.submitBatch([], { operationId: 'same' }), uncertain);
  assert.deepEqual(ids, ['same', 'same']);
});

test('a lost batch response exposes the parent ID and retries the same chunks', async () => {
  const ids: (string | undefined)[] = [];
  const os = createOsBridge({
    async submit({ operationId }: { operationId?: string }) {
      ids.push(operationId);
      if (ids.length === 2) throw Error('reply lost');
      return { async materialized() { return { outcome: 'accepted' }; } };
    },
  });
  const entries = Array.from({ length: 17 }, (_, i) => ({ path: '/f' + i, expectedVersion: 0, text: 'a' }));
  await assert.rejects(os.writeFiles(entries, { operationId: 'batch' }), (err: Error & { operationId?: string; phase?: string; batchOperationId?: string }) =>
    err.batchOperationId === 'batch' && err.operationId === 'batch.2' && err.phase === 'submit');
  await os.writeFiles(entries, { operationId: 'batch' });
  assert.deepEqual(ids, ['batch', 'batch.2', 'batch', 'batch.2']);
});

test('batch metadata uses bounded worker messages and refuses partial results', async () => {
  const calls: number[] = [];
  let truncate = false;
  let writes = 0;
  let releases = 0;
  const os = createOsBridge({
    async readView() {
      return {
        async query() { return null; },
        async queryMany(items: readonly unknown[]) {
          calls.push(items.length);
          return truncate ? [] : items.map(() => ({ ok: true, value: null }));
        },
        release() { releases++; },
      };
    },
    async submit({ updates }: { updates: readonly unknown[] }) {
      writes += updates.length;
      return { materialized: async () => ({ outcome: 'accepted' }) };
    },
  });
  const entries = Array.from({ length: 17 }, (_, i) => ({ path: '/f' + i, text: 'x' }));
  await os.writeFiles(entries);
  assert.deepEqual(calls, [16, 1]);
  truncate = true;
  await assert.rejects(os.writeFiles(entries), /READ_VIEW_QUERY_COUNT_MISMATCH/);
  assert.equal(writes, 17);
  assert.equal(releases, 2);
});

test('VFS watch coalesces changes while reading and reports a failed scan', async () => {
  let notify: () => void = () => {};
  let release: () => void = () => {};
  let reads = 0;
  const failure = Error('drive offline');
  const errors: unknown[] = [];
  const os = createOsBridge({
    onChange(fn: () => void) { notify = fn; return () => {}; },
    async readView() {
      if (++reads === 1) return new Promise((_, reject) => { release = () => reject(failure); });
      return { query: async () => null };
    },
  });
  const stop = os.watch(['/a'], () => assert.fail('unexpected change'), { onError: error => errors.push(error) });
  notify();
  notify();
  assert.equal(reads, 1);
  release();
  await new Promise(resolve => setImmediate(resolve));
  stop();
  assert.equal(reads, 2);
  assert.deepEqual(errors, [failure]);
});

test('mkdir drops directory hints after the view changes', async () => {
  let reads = 0;
  const ids: (string | undefined)[] = [];
  const session = {
    revision: { stateRoot: 'before' },
    async readView() {
      const revision = this.revision;
      return { revision, async query() { reads++; return revision.stateRoot === 'before' ? { kind: 'dir' } : null; } };
    },
    async submit({ operationId }: { operationId?: string }) {
      ids.push(operationId);
      return { materialized: async () => ({ outcome: 'accepted' }) };
    },
  };
  const dir = createOsBridge(fake<OsSession>(session)).tree('/example');
  await dir.mkdir();
  await dir.mkdir();
  assert.equal(reads, 1);
  session.revision = { stateRoot: 'removed' };
  await dir.mkdir({ operationId: 'recreate' });
  assert.equal(reads, 2);
  assert.deepEqual(ids, ['recreate']);
});

test('an editor can save twice and reject delete after a same-version replacement', async t => {
  const { createLog, createLogIdentity, LogApplicationSession, LogService } = await import('@chronolog/peer-session/log-service');
  const { MemoryBytesStore, seedStandardModules } = await import('@chronolog/peer-session/kernel');
  const identity = createLogIdentity();
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const genesis = await createLog(host, { creator: identity });
  const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  t.after(() => app.close());
  const imports = await seedStandardModules(app.cas);
  assert.equal((await app.session.bindTopic({ topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok, true);
  const file = createOsBridge(app).file('/shared/draft.txt');
  const saved = await file.writeText('a', { expectedVersion: 0 });
  const { savedFileRevision } = await import('../../docs/tutorial/templates/desktop/workspace-apps.ts');
  const next = await savedFileRevision(app, file, saved);
  assert.ok(next);
  const again = await file.writeText('b', next);
  assert.equal(again.version, 2);
  const draft = await file.readSnapshot();
  await file.remove(draft);
  await file.writeText('a', { expectedVersion: 0 });
  await file.writeText('b');
  assert.equal(await savedFileRevision(app, file, again), null);
  await assert.rejects(file.remove(draft), /vfs:stale_read/);
  assert.equal(await file.readText(), 'b');
});
