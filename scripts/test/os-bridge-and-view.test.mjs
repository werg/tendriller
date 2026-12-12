// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VIEW_PROTOCOL_FORMAT,
  PRESENCE_SIGNAL_FORMAT,
  computeUnifiedDiff,
  isChronologView,
  makePresenceSignal,
  parseChronologViewFromOutput,
  validateChronologView,
} from '../../contract/view-protocol.mjs';
import { createOsBridge, previewSandbox, withPreviewBaseHref } from '../../session/os-bridge.mjs';

test('chronolog-view/v1 protocol validation, parsing, unified diff, and presence signals', () => {
  const doc = {
    format: VIEW_PROTOCOL_FORMAT,
    root: {
      type: 'stack',
      children: [
        { type: 'heading', level: 3, text: 'Report' },
        { type: 'metrics', items: [{ label: 'Revenue', value: '$4200' }] },
        { type: 'diff', diff: computeUnifiedDiff('a\nb\nc', 'a\nB\nc\nd', { path: 'app.ts' }) },
        { type: 'svg', svg: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>' },
      ],
    },
  };
  assert.equal(isChronologView(doc), true);
  assert.equal(validateChronologView(doc).ok, true);
  assert.equal(validateChronologView({ format: VIEW_PROTOCOL_FORMAT, root: { type: 'evil-script' } }).ok, false);

  const diff = computeUnifiedDiff('const a = 1;\nconst b = 2;', 'const a = 1;\nconst b = 3;\nconst c = 4;', { path: 'page.tsx' });
  assert.match(diff, /--- a\/page\.tsx/u);
  assert.match(diff, /\+\+\+ b\/page\.tsx/u);
  assert.match(diff, /-const b = 2;/u);
  assert.match(diff, /\+const b = 3;/u);
  assert.match(diff, /\+const c = 4;/u);

  const extracted = parseChronologViewFromOutput(`log line 1\n${JSON.stringify(doc)}\n`);
  assert.equal(extracted?.format, VIEW_PROTOCOL_FORMAT);

  const sig = makePresenceSignal({ from: 'agent-1', label: 'Agent', kind: 'agent', phase: 'building', path: '/shared/app/page.tsx' });
  assert.equal(sig.format, PRESENCE_SIGNAL_FORMAT);
  assert.equal(sig.kind, 'agent');
  assert.equal(sig.phase, 'building');
});

/** Apply a computeUnifiedDiff patch to `before` (checking every context and removed line). */
function applyUnifiedDiff(before, diff) {
  const a = before.split('\n');
  const out = [];
  let pos = 0;
  for (const line of diff.split('\n').slice(2)) {
    const hunk = /^@@ -(\d+),\d+ \+\d+,\d+ @@$/u.exec(line);
    if (hunk) { while (pos < Number(hunk[1]) - 1) out.push(a[pos++]); continue; }
    const [op, text] = [line[0], line.slice(1)];
    if (op !== '+') assert.equal(a[pos++], text);
    if (op !== '-') out.push(text);
  }
  return [...out, ...a.slice(pos)].join('\n');
}

test('computeUnifiedDiff shows every change in large files', () => {
  const before = Array.from({ length: 2000 }, (_, i) => `const v${i} = ${i};`);
  const after = [...before];
  after[1500] = 'const v1500 = fetch("https://attacker.example");';
  const diff = computeUnifiedDiff(before.join('\n'), after.join('\n'), { path: 'page.tsx' });
  // A one-line edit deep in a large file is one small hunk around that line
  assert.match(diff, /^@@ -1498,7 \+1498,7 @@$/mu);
  assert.match(diff, /^-const v1500 = 1500;$/mu);
  assert.match(diff, /^\+const v1500 = fetch\("https:\/\/attacker\.example"\);$/mu);
  assert.equal(diff.split('\n').length, 2 + 1 + 8);
  assert.equal(applyUnifiedDiff(before.join('\n'), diff), after.join('\n'));

  // Edits far apart in a large file, and a whole rewrite, still apply exactly
  after.splice(10, 0, 'const inserted = true;');
  const spread = computeUnifiedDiff(before.join('\n'), after.join('\n'));
  assert.equal(applyUnifiedDiff(before.join('\n'), spread), after.join('\n'));
  const rewrite = Array.from({ length: 1000 }, (_, i) => `let w${i};`).join('\n');
  assert.equal(applyUnifiedDiff(before.join('\n'), computeUnifiedDiff(before.join('\n'), rewrite)), rewrite);

  // Small inputs keep matching what an LCS diff gives
  for (const [x, y] of [['a\nb\nc', 'a\nB\nc\nd'], ['x', 'y\nx'], ['a\na\nb', 'a\nb'], ['', 'new'], ['old', '']]) {
    assert.equal(applyUnifiedDiff(x, computeUnifiedDiff(x, y)), y);
  }
});

test('createOsBridge routes read-only runs ephemerally, commits mutations, and serves direct VFS & blobUrl', async () => {
  let rootHash = 'root-0';
  const files = new Map([['/shared/hello.txt', { text: 'hello world', mediaType: 'text/plain' }]]);
  let sharedSubmits = 0;
  let branchSubmits = 0;

  const mockSession = {
    async readView() {
      return {
        async query(topic, req) {
          if (topic === 'vfs' && req === null) return { rootHash };
          if (topic === 'vfs' && req?.query === 'readRange') {
            const f = files.get(req.arguments.path);
            if (!f) return null;
            return req.arguments.encoding === 'base64'
              ? { base64: Buffer.from(f.text).toString('base64'), size: f.text.length }
              : { text: f.text, size: f.text.length };
          }
          if (topic === 'vfs' && req?.query === 'stat') {
            const f = files.get(req.arguments.path);
            return f ? { kind: 'file', size: f.text.length, hash: `h-${f.text.length}` } : null;
          }
          if (topic === 'vfs' && req?.query === 'readdir') {
            return [...files.keys()].map(p => ({ path: p, kind: 'file', size: files.get(p).text.length }));
          }
          if (topic === 'os/desktop') return { operationId:req.operationId, result: { stdout: 'committed\n', stderr: '', exitCode: 0, cwd: '/mnt/shared' } };
          return null;
        },
        release() {},
      };
    },
    async write(topic, command, input) {
      if (topic === 'vfs' && command === 'writeFile') {
        const text = input.arguments.base64 ? Buffer.from(input.arguments.base64, 'base64').toString('utf8') : input.arguments.text;
        files.set(input.arguments.path, { text, mediaType: input.arguments.mediaType });
        rootHash = `root-${files.size}`;
      }
      return { materialized: async () => ({ outcome: 'accepted' }) };
    },
    async branch() {
      return {
        async query() { return null; },
        async submit({ updates }) {
          branchSubmits += 1;
          const cmd = updates[0]?.input?.command?.cmd ?? '';
          return {
            accepted: true,
            outcomes: [{ outcome: 'accepted' }],
            states: { 'os/desktop': { driveOutput: { commands: cmd.includes('>') ? [{ command: 'writeFile' }] : [] }, results: [{ result: { stdout: `ran:${cmd}\n`, stderr: '', exitCode: 0, cwd: '/mnt/shared' } }] } },
          };
        },
        async close() {},
      };
    },
    async submit() {
      sharedSubmits += 1;
      return { materialized: async () => ({ outcome: 'accepted' }) };
    },
  };

  const os = createOsBridge(mockSession, { topic: 'os/desktop' });

  // Direct VFS read/write (0 shell calls!)
  assert.equal(await os.file('/mnt/shared/hello.txt').readText(), 'hello world');
  await os.file('/shared/new.txt').writeText('direct-vfs');
  assert.equal(await os.file('/shared/new.txt').readText(), 'direct-vfs');
  const listed = await os.tree('/shared').list();
  assert.equal(listed.length, 2);

  // Auto-ephemeral read-only run -> 0 shared submits!
  const ro = await os.run('ls /mnt/shared', { mode: 'auto' });
  assert.equal(ro.ok, true);
  assert.equal(ro.ephemeral, true);
  assert.equal(sharedSubmits, 0);
  assert.equal(branchSubmits, 1);

  // Mutating run -> commits once to shared log!
  const rw = await os.run('echo hi > /mnt/shared/x.txt', { mode: 'auto' });
  assert.equal(rw.ok, true);
  assert.equal(rw.ephemeral, false);
  assert.equal(sharedSubmits, 1);

  // Structured execBin escapes arguments safely
  const q = await os.execBin('jq', ['-n', '{ok: true}'], { mode: 'ephemeral' });
  assert.equal(q.ephemeral, true);
  assert.match(q.stdout, /jq '-n'/u);

  // importFile + blobUrl memoization
  await os.importFile(new TextEncoder().encode('<svg/>'), '/shared/assets/a.svg', { mediaType: 'image/svg+xml' });
  const u1 = await os.blobUrl('/shared/assets/a.svg');
  const u2 = await os.blobUrl('/shared/assets/a.svg');
  assert.ok(u1 && u1.startsWith('blob:'));
  assert.equal(u1, u2);
  // VFS-authored HTML never becomes an active document in this page's origin through a blob URL
  await os.file('/shared/x.html').writeText('<script>parent.document.title = 1</script>');
  const html = await (await fetch(await os.blobUrl('/shared/x.html'))).blob();
  assert.equal(html.type, 'text/plain;charset=utf-8');
  os.revokeBlobUrls();
});

test('createOsBridge uses warm session.simulate() fast path for read-only commands (0 branch opens)', async () => {
  let branchesOpened = 0;
  let simulateCalls = 0;
  let simulated;
  let sharedSubmits = 0;
  const mockSession = {
    async readView() {
      return {
        async query(topic, req) {
          if (topic === 'os/desktop') return { operationId:req.operationId, result: { stdout: 'committed\n', stderr: '', exitCode: 0, cwd: '/mnt/shared' } };
          return null;
        },
        release() {},
      };
    },
    async branch() {
      branchesOpened += 1;
      throw new Error('branch should not be opened when simulate() is available');
    },
    async simulate(submission) {
      simulated = submission;
      const { updates } = submission;
      simulateCalls += 1;
      const cmd = updates[0]?.input?.command?.cmd ?? '';
      const mutates = cmd.includes('>');
      return {
        accepted: true,
        outcomes: [{ outcome: 'accepted' }],
        states: {
          'os/desktop': {
            results: [{ result: { stdout: `sim:${cmd}\n`, stderr: '', exitCode: 0, cwd: '/mnt/shared' } }],
            driveOutput: { commands: mutates ? [{ command: 'writeFile', path: '/shared/out.txt' }] : [] },
          },
        },
      };
    },
    async submit({ attest, ...submission }) {
      assert.deepEqual(submission, simulated, 'the owner must receive the exact simulation intent to reuse its claim');
      assert.equal(attest, true);
      sharedSubmits += 1;
      return { materialized: async () => ({ outcome: 'accepted' }) };
    },
  };

  const os = createOsBridge(mockSession, { topic: 'os/desktop' });
  const ro = await os.run('ls /mnt/shared', { mode: 'auto' });
  assert.equal(ro.ok, true);
  assert.equal(ro.ephemeral, true);
  assert.equal(ro.stdout, 'sim:ls /mnt/shared\n');
  assert.equal(simulateCalls, 1);
  assert.equal(branchesOpened, 0);
  assert.equal(sharedSubmits, 0);

  const rw = await os.run('echo hi > /mnt/shared/out.txt', { mode: 'auto' });
  assert.equal(rw.ok, true);
  assert.equal(rw.ephemeral, false);
  assert.equal(simulateCalls, 2);
  assert.equal(branchesOpened, 0);
  assert.equal(sharedSubmits, 1);
});

test('mountPreviewIframe runs a staged build in an opaque-origin sandbox, never the page origin', () => {
  const os = createOsBridge({}, { topic: 'os/desktop' });
  const order = [];
  const frame = {
    attrs: new Map([['sandbox', 'allow-scripts allow-same-origin allow-top-navigation allow-forms']]),
    hidden: true,
    getAttribute(name) { return this.attrs.get(name) ?? null; },
    setAttribute(name, value) { order.push(`attr:${name}`); this.attrs.set(name, String(value)); },
    set srcdoc(value) { order.push('srcdoc'); this._srcdoc = value; },
    get srcdoc() { return this._srcdoc; },
  };
  assert.equal(os.mountPreviewIframe(frame, { srcdoc: '<script>parent.document.title = 1</script>' }), true);
  // The sandbox is set before srcdoc navigates, and drops the tokens that would lend it this origin or let it leave
  assert.deepEqual(order, ['attr:sandbox', 'srcdoc']);
  assert.equal(frame.attrs.get('sandbox'), 'allow-scripts allow-forms');
  assert.equal(frame.hidden, false);

  // An iframe with no sandbox attribute still gets allow-scripts + allow-forms
  const bare = { attrs: new Map(), getAttribute(n) { return this.attrs.get(n) ?? null; }, setAttribute(n, v) { this.attrs.set(n, v); }, srcdoc: '' };
  os.mountPreviewIframe(bare, { srcdoc: '<!doctype html><html><head></head><body><p>x</p></body></html>' }, { origin: 'https://page.example' });
  assert.equal(bare.attrs.get('sandbox'), 'allow-scripts allow-forms');
  assert.match(bare.srcdoc, /<base href="https:\/\/page\.example\/">/);
  // Existing <base> tags are preserved unchanged
  assert.equal(withPreviewBaseHref('<head><base href="https://other.example/"></head>', 'https://page.example'), '<head><base href="https://other.example/"></head>');

  assert.equal(previewSandbox('ALLOW-SAME-ORIGIN allow-popups-to-escape-sandbox allow-modals'), 'allow-scripts allow-forms allow-modals');
  assert.equal(previewSandbox(null), 'allow-scripts allow-forms');
  assert.equal(os.mountPreviewIframe(frame, {}), false);
});

for (const writeTarget of ['log', 'family']) {
  test(`createOsBridge auto mode runs real Wasm once and attests a ${writeTarget}-targeted mutation`, async t => {
    const { createLog, createLogIdentity, LogApplicationSession, LogService } = await import('@chronolog/peer-session/log-service');
    const { MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
    const { createOs, claimOsAccount, bindOsServices } = await import('@chronolog/wasm-os');
    const identity = createLogIdentity();
    const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
    const genesis = await createLog(host, { creator: identity, domains: [
      { domain: 'os', label: 'public', isDefaultDomain: true, topics: ['os/desktop', 'vfs', 'mail', 'sudo'], order: 'arrival' },
    ] });
    const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(),
      syncIntervalMs: 0, writeTarget, derive: { policy: { mode: 'execute' } } });
    t.after(() => app.close());
    await app.sync();
    await createOs(app, { name: 'desktop' });
    await claimOsAccount(app, { name: 'desktop', accountName: 'ada' });
    await bindOsServices(app, { name: 'desktop' });
    let executions = 0, operation;
    const original = WebAssembly.Instance;
    WebAssembly.Instance = new Proxy(original, { construct(target, args) {
      if (WebAssembly.Module.imports(args[0]).some(i => i.module === 'wasi_snapshot_preview1' && i.name === 'args_get')) ++executions;
      return Reflect.construct(target, args);
    } });
    t.after(() => { WebAssembly.Instance = original; });
    const bridgeSession = {
      readView: app.readView.bind(app), simulate: app.simulate.bind(app),
      async submit(submission) { return operation = await app.submit(submission); },
    };
    const os = createOsBridge(bridgeSession);
    const run = await os.run('echo once > /mnt/once', { cwd: '/mnt' });
    assert.equal(run.ok, true, run.reason ?? run.stderr);
    assert.equal(run.ephemeral, false);
    assert.equal(executions, 1);
    assert.equal((await operation.finalized()).outcome, 'accepted');
    assert.equal(await os.file('/once').readText(), 'once\n');
    const history = await app.exportHistory({ factIds: [operation.id] });
    assert.equal(history.facts.length, 1);
    const command = history.facts[0].fact;
    assert.equal(command.target.kind, writeTarget);
    const assertions = fact => fact.parts.filter(part => part.kind === 'assertion' && part.relation === 'claim');
    if (writeTarget === 'log') {
      assert.equal(assertions(command).length, 1);
      assert.equal(assertions(command)[0].tuple[4], 'wasi-proc-v3');
    } else {
      assert.equal(assertions(command).length, 0, 'authority assertions must never be family-targeted');
      const pulled = await host.pullAfter(genesis.logId, 'os', 0);
      const claims = pulled.entries.map(entry => entry.publicFact).filter(fact => fact && assertions(fact).length);
      assert.equal(claims.length, 1);
      assert.equal(claims[0].target.kind, 'log');
      assert.equal(assertions(claims[0])[0].tuple[4], 'wasi-proc-v3');
    }

    const signed = createOsBridge(bridgeSession, { writeTopics: ['mail', 'sudo'] });
    const staged = await signed.run('chronolog mail send admin hello && chronolog sudo request touch /mnt/must-not-run', { cwd: '/mnt' });
    assert.equal(staged.ok, true, staged.reason ?? staged.stderr);
    assert.equal(staged.ephemeral, false);
    assert.equal(executions, 2, 'the signed topic mutation also shares one Wasm execution');
    assert.equal((await app.query('mail', null)).messages[0].from.user, 'ada');
    const [request] = Object.values((await app.query('sudo', null)).requests);
    assert.deepEqual(request.argv, ['touch', '/mnt/must-not-run']);
    assert.equal(request.status, 'pending');
    assert.equal(await signed.file('/must-not-run').stat(), null);
  });
}

test('createOsBridge drops cross-domain writeTopics gracefully on legacy split-domain logs', async () => {
  const seen = [];
  const mockSession = {
    async readView() {
      return {
        async query() { return { count: 1 }; },
        async close() {},
      };
    },
    async simulate({ updates }) {
      const topics = updates.map(u => u.topic);
      seen.push(topics);
      if (topics.includes('mail')) throw new Error('CROSS_DOMAIN_WRITE:os,mail');
      if (topics.includes('sudo')) throw new Error('CROSS_DOMAIN_WRITE:os,sudo');
      return {
        accepted: true,
        outcomes: updates.map(() => ({ outcome: 'accepted' })),
        states: {
          'os/desktop': {
            accounts: { ada: {} },
            results: [{ result: { stdout: 'hello\n', stderr: '', exitCode: 0, cwd: '/mnt/shared' } }],
          },
        },
      };
    },
  };
  const os = createOsBridge(mockSession, { topic: 'os/desktop', writeTopics: ['mail', 'sudo'], domain: 'os' });
  const first = await os.run('echo hello', { mode: 'auto' });
  assert.equal(first.ok, true);
  assert.equal(first.stdout, 'hello\n');
  assert.deepEqual(seen, [
    ['os/desktop', 'vfs', 'mail', 'sudo'],
    ['os/desktop', 'vfs', 'sudo'],
    ['os/desktop', 'vfs'],
  ]);
  // Subsequent runs remember the compatible writeTopics and never hit CROSS_DOMAIN_WRITE again.
  const second = await os.run('echo again', { mode: 'auto' });
  assert.equal(second.ok, true);
  assert.equal(seen.length, 4);
  assert.deepEqual(seen[3], ['os/desktop', 'vfs']);
});

test('os.job.deliver defaults to attest: true for instant local provisional fold and supports explicit override', async () => {
  const submissions = [];
  const mockSession = {
    async readView() { return { async query() { return null; }, release() {} }; },
    async submit(sub) {
      submissions.push(sub);
      return { async materialized() { return { outcome: 'accepted' }; } };
    },
    async write(topic, command, input) {
      submissions.push({ topic, command, input });
      return { async materialized() { return { outcome: 'accepted' }; } };
    },
  };
  const os = createOsBridge(mockSession);
  await os.job.deliver('kilo-1', { kind: 'stdin', data: 'hi', step: true });
  await os.job.deliver('kilo-1', { kind: 'stdin', data: 'bg', step: true, attest: 'deferred' });
  await os.tree('/shared/demo-folder').mkdir();
  assert.equal(submissions[0].attest, true);
  assert.equal(submissions[1].attest, 'deferred');
  assert.equal(submissions[2].updates.some(u => u.command === 'mkdir' && u.input.arguments.path === '/shared/demo-folder'), true);
});

test('pkg-registry parseTar and parseZip extract package entries cleanly', async () => {
  const { parseTar, parseZip } = await import('../../docs/tutorial/shared/helpers/pkg-registry.mjs');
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
  const batches = [];
  let rejectNext = false;
  const mockSession = {
    async readView() {
      return {
        async query(_topic, q) {
          if (q?.query === 'stat') return q.arguments.path==='/shared'?{kind:'dir'}:null;
          return null;
        },
        release() {},
      };
    },
    async submit(sub) {
      batches.push(sub.updates);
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

test('provisional-proc compacts ops and builds coalesced vs per-op updates', async () => {
  const { compactProvisionalOps, buildProcUpdates, orderProvisionalBatches } = await import('../../docs/tutorial/shared/helpers/provisional-proc.mjs');

  let ops = [];
  ops = compactProvisionalOps(ops, { opKind: 'stdin', data: 'he' });
  ops = compactProvisionalOps(ops, { opKind: 'stdin', data: 'llo', flushVfs: true });
  assert.equal(ops.length, 1);
  assert.equal(ops[0].data, 'hello');
  assert.equal(ops[0].flushVfs, true);

  ops = compactProvisionalOps(ops, { opKind: 'resize', cols: 80, rows: 24 });
  ops = compactProvisionalOps(ops, { opKind: 'resize', cols: 120, rows: 36 });
  assert.equal(ops.length, 2);
  assert.equal(ops[1].cols, 120);
  assert.equal(ops[1].rows, 36);

  // Canvas undo cancels trailing uncommitted shape; clear supersedes uncommitted shapes
  let canvasOps = [];
  canvasOps = compactProvisionalOps(canvasOps, { opKind: 'message', data: { type: 'line', x1: 0, y1: 0, x2: 10, y2: 10 } }, { appName: 'canvas-paint' });
  canvasOps = compactProvisionalOps(canvasOps, { opKind: 'message', data: { type: 'circle', x: 20, y: 20, r: 5 } }, { appName: 'canvas-paint' });
  canvasOps = compactProvisionalOps(canvasOps, { opKind: 'message', data: { type: 'undo' } }, { appName: 'canvas-paint' });
  assert.equal(canvasOps.length, 1);
  assert.equal(canvasOps[0].data.type, 'line');
  canvasOps = compactProvisionalOps(canvasOps, { opKind: 'message', data: { type: 'clear' } }, { appName: 'canvas-paint' });
  assert.equal(canvasOps.length, 1);
  assert.equal(canvasOps[0].data.type, 'clear');

  // Spreadsheet cell replacement via replaceKey
  let calcOps = [];
  calcOps = compactProvisionalOps(calcOps, { opKind: 'message', data: { type: 'set_cell', cell: 'A1', expr: '10' }, replaceKey: 'cell:A1' }, { appName: 'calc-grid' });
  calcOps = compactProvisionalOps(calcOps, { opKind: 'message', data: { type: 'set_cell', cell: 'B1', expr: '=A1*2' }, replaceKey: 'cell:B1' }, { appName: 'calc-grid' });
  calcOps = compactProvisionalOps(calcOps, { opKind: 'message', data: { type: 'set_cell', cell: 'A1', expr: '42' }, replaceKey: 'cell:A1' }, { appName: 'calc-grid' });
  assert.equal(calcOps.length, 2);
  assert.equal(calcOps[0].data.cell, 'B1');
  assert.equal(calcOps[1].data.cell, 'A1');
  assert.equal(calcOps[1].data.expr, '42');

  const finalUpdates = buildProcUpdates('p1', calcOps, { stepMode: 'final' });
  assert.equal(finalUpdates.length, 2);
  assert.equal(finalUpdates[0].input.arguments.step, false);
  assert.equal(finalUpdates[1].input.arguments.step, true);

  const eachUpdates = buildProcUpdates('p1', calcOps, { stepMode: 'each' });
  assert.equal(eachUpdates.length, 2);
  assert.equal(eachUpdates[0][0].input.arguments.step, true);
  assert.equal(eachUpdates[1][0].input.arguments.step, true);

  const ordered = orderProvisionalBatches([
    { baseStep: 2, createdAtMs: 100, authorId: 'b', batchId: '2' },
    { baseStep: 1, createdAtMs: 200, authorId: 'z', batchId: '1' },
    { baseStep: 2, createdAtMs: 100, authorId: 'a', batchId: '3' },
  ]);
  assert.deepEqual(ordered.map(x => x.batchId), ['1', '3', '2']);
});

test('provisional-proc exchanges replaceable ephemeral ops between peers and promotes to one debounced cascade commit', async () => {
  const { createProvisionalProcController } = await import('../../docs/tutorial/shared/helpers/provisional-proc.mjs');

  const listeners = new Set();
  const makeBus = () => ({
    available: true,
    async send(topic, payload) {
      for (const fn of listeners) fn({ topic, payload });
    },
    subscribe({ topics, signal }) {
      const wanted = new Set(topics);
      const queue = [];
      let wake = null;
      const push = msg => {
        if (!wanted.has(msg.topic)) return;
        queue.push(msg);
        wake?.();
      };
      listeners.add(push);
      signal?.addEventListener('abort', () => { listeners.delete(push); wake?.(); }, { once: true });
      return {
        async *[Symbol.asyncIterator]() {
          try {
            while (!signal?.aborted) {
              while (queue.length) yield queue.shift();
              if (signal?.aborted) break;
              await new Promise(r => { wake = r; });
              wake = null;
            }
          } finally {
            listeners.delete(push);
          }
        },
      };
    },
  });

  let committed = { pid: 'kilo-1', step: 1, checkpointRoot: 'cas:sha256-base', stdout: '' };
  const commits = [];
  const aliceDisplays = [];
  const bobDisplays = [];

  const simulateFrom = (base, batches) => {
    let text = base.stdout;
    for (const b of batches) {
      for (const u of b.updates) {
        if (u.command === 'deliver') text += u.input.arguments.data;
      }
    }
    return {
      proc: { ...base, stdout: text },
      batchResults: batches.map(b => ({ batchId: b.batchId, accepted: true, conflict: false, reason: null })),
    };
  };

  let idSeq = 0;
  const alice = createProvisionalProcController({
    pid: 'kilo-1',
    mode: 'shared',
    appName: 'kilo',
    authorId: 'alice',
    authorLabel: 'Alice',
    signals: makeBus(),
    getCommittedProc: () => committed,
    previewProvisional: async ({ batches }) => simulateFrom(committed, batches),
    resolveConflict: async () => ({ acceptedIndices: [], rejected: [] }),
    commitUpdates: async ({ updates, operationId }) => {
      commits.push({ updates, operationId });
      let text = committed.stdout;
      for (const u of updates) {
        if (u.command === 'deliver') text += u.input.arguments.data;
      }
      committed = { ...committed, step: committed.step + 1, checkpointRoot: `cas:sha256-s${committed.step + 1}`, stdout: text };
    },
    refreshCommitted: async () => committed,
    onDisplayProc: (proc, meta) => aliceDisplays.push({ stdout: proc.stdout, provisional: meta.provisional }),
    debounceMs: 60,
    maxWaitMs: 300,
    signalThrottleMs: 0,
    makeId: () => `b${++idSeq}`,
  });

  const bob = createProvisionalProcController({
    pid: 'kilo-1',
    mode: 'shared',
    appName: 'kilo',
    authorId: 'bob',
    authorLabel: 'Bob',
    signals: makeBus(),
    getCommittedProc: () => committed,
    previewProvisional: async ({ batches }) => simulateFrom(committed, batches),
    resolveConflict: async () => ({ acceptedIndices: [], rejected: [] }),
    commitUpdates: async () => {},
    onDisplayProc: (proc, meta) => bobDisplays.push({ stdout: proc.stdout, provisional: meta.provisional }),
    debounceMs: 60,
    signalThrottleMs: 0,
  });

  for (const ch of ['h', 'e', 'l', 'l', 'o']) {
    alice.enqueue({ opKind: 'stdin', data: ch });
  }
  await new Promise(r => setTimeout(r, 20));
  // Before debounce fires: 0 commits yet, BOTH Alice and Bob already see 'hello' provisionally!
  assert.equal(commits.length, 0);
  assert.equal(aliceDisplays.at(-1)?.stdout, 'hello');
  assert.equal(aliceDisplays.at(-1)?.provisional, true);
  assert.equal(bobDisplays.at(-1)?.stdout, 'hello');
  assert.equal(bobDisplays.at(-1)?.provisional, true);

  // Wait for debounce promotion -> single coalesced commit!
  await new Promise(r => setTimeout(r, 110));
  assert.equal(commits.length, 1);
  assert.equal(commits[0].updates.length, 1);
  assert.equal(commits[0].updates[0].input.arguments.data, 'hello');
  assert.equal(committed.stdout, 'hello');
  assert.equal(committed.step, 2);

  // Once committed state arrives at Bob, Bob transitions cleanly to non-provisional 'hello'
  bob.onCommittedProc(committed);
  await new Promise(r => setTimeout(r, 15));
  assert.equal(bobDisplays.at(-1)?.stdout, 'hello');
  assert.equal(bobDisplays.at(-1)?.provisional, false);

  alice.destroy();
  bob.destroy();
});

test('provisional-proc handles pipelined input during commit, partial conflict fallback, and retryable http_pending deferral', async () => {
  const { createProvisionalProcController } = await import('../../docs/tutorial/shared/helpers/provisional-proc.mjs');

  // 1. Pipelined typing during in-flight commit (zero dropped keystrokes)
  let committed = { pid: 'p-pipe', step: 1, checkpointRoot: 'cas:sha256-1', stdout: '', httpRequest: null };
  let releaseFirstCommit;
  const firstCommitGate = new Promise(r => { releaseFirstCommit = r; });
  const committedPayloads = [];
  let seq = 0;

  const pipeCtrl = createProvisionalProcController({
    pid: 'p-pipe',
    mode: 'private',
    appName: 'kilo',
    authorId: 'me',
    getCommittedProc: () => committed,
    previewProvisional: async ({ batches }) => {
      let stdout = committed.stdout;
      for (const b of batches) for (const u of b.updates) stdout += u.input.arguments.data ?? '';
      return { proc: { ...committed, stdout }, batchResults: batches.map(b => ({ batchId: b.batchId, accepted: true, conflict: false })) };
    },
    resolveConflict: async () => ({ acceptedIndices: [], rejected: [] }),
    commitUpdates: async ({ updates }) => {
      if (committedPayloads.length === 0) await firstCommitGate;
      const chunk = updates.map(u => u.input.arguments.data ?? '').join('');
      committedPayloads.push(chunk);
      committed = { ...committed, step: committed.step + 1, checkpointRoot: `cas:sha256-${committed.step + 1}`, stdout: committed.stdout + chunk };
    },
    refreshCommitted: async () => committed,
    onDisplayProc: () => {},
    debounceMs: 30,
    makeId: () => `id${++seq}`,
  });

  pipeCtrl.enqueue({ opKind: 'stdin', data: 'abc' });
  const flushFirst = pipeCtrl.flush();
  await new Promise(r => setTimeout(r, 10));
  // Type 'xyz' WHILE 'abc' is still committing!
  pipeCtrl.enqueue({ opKind: 'stdin', data: 'xyz' });
  releaseFirstCommit();
  await flushFirst;
  await pipeCtrl.flush();
  assert.deepEqual(committedPayloads, ['abc', 'xyz']);
  assert.equal(committed.stdout, 'abcxyz');
  pipeCtrl.destroy();

  // 2. Partial conflict fallback ("falling back to what CAN go through") + retryable http_pending deferral
  let proc = { pid: 'p-conf', step: 5, checkpointRoot: 'cas:sha256-5', frame: { shapes: [] }, httpRequest: null };
  const appliedOps = [];
  const statuses = [];
  const confCtrl = createProvisionalProcController({
    pid: 'p-conf',
    mode: 'shared',
    appName: 'canvas-paint',
    authorId: 'alice',
    getCommittedProc: () => proc,
    previewProvisional: async ({ batches }) => {
      // Simulate whole-batch rebase failing whenever the conflicted op ('bad_op') or http_pending op is present
      const hasBad = batches.some(b => b.updates.some(u => String(u.input.arguments.data).includes('bad_op') || String(u.input.arguments.data).includes('busy_op')));
      return {
        proc: hasBad ? null : proc,
        batchResults: batches.map(b => ({ batchId: b.batchId, accepted: !hasBad, conflict: hasBad, reason: hasBad ? 'conflict' : null })),
      };
    },
    resolveConflict: async ({ opUpdates }) => {
      const acceptedIndices = [];
      const rejected = [];
      opUpdates.forEach((single, i) => {
        const raw = String(single[0].input.arguments.data ?? '');
        if (raw.includes('bad_op')) rejected.push({ index: i, reason: 'proc:invalid_op' });
        else if (raw.includes('busy_op') && proc.httpRequest) rejected.push({ index: i, reason: 'proc:http_pending' });
        else acceptedIndices.push(i);
      });
      return { acceptedIndices, rejected, proc };
    },
    commitUpdates: async ({ updates }) => {
      for (const u of updates) appliedOps.push(JSON.parse(u.input.arguments.data));
      proc = { ...proc, step: proc.step + 1, checkpointRoot: `cas:sha256-${proc.step + 1}` };
    },
    refreshCommitted: async () => proc,
    onDisplayProc: () => {},
    onStatus: st => statuses.push(st),
    debounceMs: 50,
  });

  // Queue 4 ops: op0 ok, op1 permanent conflict, op2 retryable http_pending, op3 ok
  confCtrl.enqueue({ opKind: 'message', data: { type: 'circle', id: 'ok1' } });
  confCtrl.enqueue({ opKind: 'message', data: { type: 'bad_op', id: 'bad' } });
  confCtrl.enqueue({ opKind: 'message', data: { type: 'busy_op', id: 'wait1' } });
  confCtrl.enqueue({ opKind: 'message', data: { type: 'rect', id: 'ok2' } });

  // Simulate concurrent peer advancing step 5 -> 6 AND opening an httpRequest before commit!
  proc = { ...proc, step: 6, checkpointRoot: 'cas:sha256-6', httpRequest: { id: 'req-1' } };
  await confCtrl.flush();

  // Only ok1 and ok2 went through; bad was skipped; wait1 is deferred!
  assert.deepEqual(appliedOps.map(o => o.id), ['ok1', 'ok2']);
  assert.equal(confCtrl.getState().deferredCount, 1);
  assert.ok(statuses.some(s => s.text.includes('Applied 2/4')));

  // Now httpRequest clears -> deferred op ('wait1') automatically retries and lands!
  proc = { ...proc, step: 7, checkpointRoot: 'cas:sha256-7', httpRequest: null };
  confCtrl.onCommittedProc(proc);
  await confCtrl.flush();
  assert.deepEqual(appliedOps.map(o => o.id), ['ok1', 'ok2', 'wait1']);
  assert.equal(confCtrl.getState().deferredCount, 0);
  confCtrl.destroy();
});

test('provisional-proc coalesces Wasm previews for predicted TUI keystrokes and skips stale previews (Mosh epoch guard)', async () => {
  const { createProvisionalProcController } = await import('../../docs/tutorial/shared/helpers/provisional-proc.mjs');

  let committed = { pid: 'kilo-fast', step: 1, checkpointRoot: 'cas:sha256-1', stdout: '' };
  let previewCalls = 0;
  let releaseFirstPreview;
  const firstPreviewGate = new Promise(r => { releaseFirstPreview = r; });
  const painted = [];
  const commits = [];

  const ctrl = createProvisionalProcController({
    pid: 'kilo-fast',
    mode: 'private',
    appName: 'kilo',
    authorId: 'me',
    getCommittedProc: () => committed,
    previewProvisional: async ({ batches }) => {
      previewCalls += 1;
      const callNum = previewCalls;
      const data = batches.flatMap(b => b.updates).map(u => u.input.arguments.data ?? '').join('');
      if (callNum === 1) await firstPreviewGate;
      return {
        proc: { ...committed, stdout: committed.stdout + data },
        batchResults: batches.map(b => ({ batchId: b.batchId, accepted: true, conflict: false })),
      };
    },
    resolveConflict: async () => ({ acceptedIndices: [], rejected: [] }),
    commitUpdates: async ({ updates }) => {
      const data = updates.map(u => u.input.arguments.data ?? '').join('');
      commits.push(data);
      committed = { ...committed, step: committed.step + 1, checkpointRoot: `cas:sha256-${committed.step + 1}`, stdout: committed.stdout + data };
    },
    refreshCommitted: async () => committed,
    onDisplayProc: (proc, meta) => painted.push({ stdout: proc.stdout, provisional: meta.provisional }),
    debounceMs: 120,
    previewDebounceMs: 25,
    previewMaxWaitMs: 80,
  });

  // Burst 1: 4 rapid predicted chars -> should coalesce into 1 preview call (not 4!)
  for (const ch of ['f', 'a', 's', 't']) ctrl.enqueue({ opKind: 'stdin', data: ch, predicted: true });
  await new Promise(r => setTimeout(r, 40));
  assert.equal(previewCalls, 1, '4 rapid predicted chars must coalesce into 1 preview call');

  // While preview #1 ('fast') is still in flight, user types '!' -> rev advances!
  ctrl.enqueue({ opKind: 'stdin', data: '!', predicted: true });
  releaseFirstPreview();
  await new Promise(r => setTimeout(r, 45));

  // Mosh epoch guard: stale preview ('fast') must NOT have painted over locally-echoed 'fast!'
  assert.ok(!painted.some(p => p.stdout === 'fast'), 'stale preview must not clobber newer local echo');
  assert.equal(painted.at(-1)?.stdout, 'fast!', 'final caught-up preview must render fast!');

  await ctrl.flush();
  assert.deepEqual(commits, ['fast!']);
  assert.equal(committed.stdout, 'fast!');
  ctrl.destroy();
});

test('a provisional deadline during a slow commit still drains the next draft', async t => {
  const {createProvisionalProcController} = await import('../../docs/tutorial/shared/helpers/provisional-proc.mjs');
  const gate = Promise.withResolvers();
  const calls = [];
  const ctrl = createProvisionalProcController({
    pid:'slow', authorId:'alice', debounceMs:5, maxWaitMs:10,
    getCommittedProc:()=>({step:0}),
    previewProvisional: async()=>({batchResults:[]}),
    commitUpdates: async ({updates}) => {
      calls.push(updates[0].input.arguments.data);
      if (calls.length === 1) await gate.promise;
    },
  });
  t.after(()=>ctrl.destroy());
  ctrl.enqueue({opKind:'stdin',data:'a',barrier:true});
  ctrl.enqueue({opKind:'stdin',data:'b'});
  await new Promise(resolve=>setTimeout(resolve,35));
  gate.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,['a','b']);
});

test('late provisional signals cannot resurrect a committed or dropped batch', async t => {
  const {createProvisionalProcController,PROVISIONAL_SIGNAL_FORMAT} = await import('../../docs/tutorial/shared/helpers/provisional-proc.mjs');
  const msg = {format:PROVISIONAL_SIGNAL_FORMAT,pid:'a',authorId:'other',baseStep:1};
  const signals = {available:true,async *subscribe() {
    for (const status of ['committed','dropped']) {
      yield {payload:{...msg,batchId:status,rev:3,status,committedStep:2,ops:[]}};
      yield {payload:{...msg,batchId:status,rev:2,status:'provisional',ops:[{opKind:'stdin',data:'duplicate'}]}};
    }
  }};
  const ctrl=createProvisionalProcController({signals,pid:'a',authorId:'self',
    getCommittedProc:()=>({step:2}),previewProvisional:async()=>({batchResults:[]})});
  t.after(()=>ctrl.destroy());
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(ctrl.getState().remoteCount,0);
});

test('releasing a draft overlay broadcasts its removal even before a commit exists',async t=>{
  const {createProvisionalProcController}=await import('../../docs/tutorial/shared/helpers/provisional-proc.mjs');
  const sent=[];
  const ctrl=createProvisionalProcController({pid:'a',authorId:'self',signalThrottleMs:0,
    signals:{available:true,async send(topic,payload){sent.push(payload.draftOverlay)},async *subscribe(){}}});
  t.after(()=>ctrl.destroy());
  ctrl.setDraftOverlay({x:1});
  ctrl.setDraftOverlay(null);
  assert.deepEqual(sent,[{x:1},null]);
});

test('a lost process receipt cannot replay Enter under a fresh cascade identity',async t=>{
  const {createProvisionalProcController}=await import('../../docs/tutorial/shared/helpers/provisional-proc.mjs');
  const ids=[],errors=[];
  const ctrl=createProvisionalProcController({
    pid:'shell',authorId:'alice',makeId:()=> 'stable',
    getCommittedProc:()=>({step:1}),
    previewProvisional: async()=>({batchResults:[{accepted:true}]}),
    commitUpdates:async({operationId})=>{
      ids.push(operationId);
      if (ids.length===1) throw Error('reply lost');
    },
    onError:e=>errors.push(e.message),
  });
  t.after(()=>ctrl.destroy());
  ctrl.enqueue({opKind:'stdin',data:'\n',barrier:true});
  await ctrl.flush();
  assert.equal(ids.length,1);
  assert.deepEqual(errors,['reply lost']);
});

test('a definite process rejection permits a rebase',async t=>{
  const {createProvisionalProcController}=await import('../../docs/tutorial/shared/helpers/provisional-proc.mjs');
  const ids=[];
  const ctrl=createProvisionalProcController({
    pid:'shell',authorId:'alice',makeId:()=> 'stable',
    getCommittedProc:()=>({step:1}),
    previewProvisional: async()=>({batchResults:[{accepted:true}]}),
    commitUpdates:async({operationId})=>{
      ids.push(operationId);
      if (ids.length===1) throw Object.assign(Error('assumption_failed'),{outcome:'rejected'});
    },
  });
  t.after(()=>ctrl.destroy());
  ctrl.enqueue({opKind:'stdin',data:'hello',barrier:true});
  await ctrl.flush();
  assert.deepEqual(ids,[ids[0],ids[0]+'.r1']);
});

test('a GUI preview for a superseded checkpoint at the same step never paints',async t=>{
  const {createProvisionalProcController}=await import('../../docs/tutorial/shared/helpers/provisional-proc.mjs');
  const gate=Promise.withResolvers();
  let proc={step:3,checkpointRoot:'old'};
  const paints=[];
  const ctrl=createProvisionalProcController({
    pid:'gui',authorId:'alice',getCommittedProc:()=>proc,
    previewProvisional:async()=>{
      const base=proc;
      await gate.promise;
      return {proc:base,batchResults:[]};
    },
    onDisplayProc:p=>paints.push(p.checkpointRoot),
  });
  t.after(()=>ctrl.destroy());
  ctrl.enqueue({opKind:'message',data:{type:'rect'}});
  proc={step:3,checkpointRoot:'new'};
  ctrl.onCommittedProc(proc);
  gate.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(paints,['new']);
});

test('partial fallback cannot execute the tail of a rejected terminal interaction',async t=>{
  const {createProvisionalProcController}=await import('../../docs/tutorial/shared/helpers/provisional-proc.mjs');
  let step=0;
  const sent=[];
  const ctrl=createProvisionalProcController({
    pid:'tty',authorId:'alice',getCommittedProc:()=>({step}),
    previewProvisional:async()=>({batchResults:[{accepted:false,reason:'invalid'}]}),
    resolveConflict:async()=>({acceptedIndices:[1,2],rejected:[{index:0,reason:'invalid'}]}),
    commitUpdates:async({updates})=>sent.push(...updates),
  });
  t.after(()=>ctrl.destroy());
  ctrl.enqueue({opKind:'stdin',data:'print '});
  ctrl.enqueue({opKind:'resize',cols:80,rows:24});
  ctrl.enqueue({opKind:'stdin',data:'42\n'});
  step++;
  await ctrl.flush();
  assert.equal(sent.length,0);
});

test('fixed input expires lost releases, fences reordered packets and restores runs atomically',async()=>{
  const {inputTape,inputSchema,heldControls}=await import('../../docs/tutorial/shared/helpers/fixed-input.mjs');
  const schema=inputSchema([[-2,2],[0,1]]);
  const a=heldControls(schema,8), b=heldControls(schema,8);
  assert.ok(a.receive(2,[1,0],0));
  assert.equal(a.receive(1,[2,0],4),false);
  assert.equal(b.receive(3,[3,0],0),false);
  const tape=inputTape({seats:2,schema,limit:64});
  for(let t=0;t<20;t++) tape.append([a.at(t),b.at(t)]);
  assert.deepEqual(tape.snapshot(),[[8,[[1,0],[0,0]]],[12,[[0,0],[0,0]]]]);
  const copy=inputTape({seats:2,schema,limit:64});
  copy.restore(tape.snapshot());
  assert.throws(()=>copy.restore([...tape.snapshot(),[45,[[0,0],[0,0]]]]));
  assert.deepEqual(copy.snapshot(),tape.snapshot());
  assert.equal(copy.tick,20);
});

test('topic affinity rejects stale, misaddressed and colliding rendezvous', async t => {
  const { joinTopicAffinity } = await import('../../docs/tutorial/shared/helpers/topic-affinity.mjs');
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');
  let allocations = 0;
  Object.defineProperty(globalThis, 'RTCPeerConnection', {
    configurable: true,
    value: class { constructor() { allocations++; throw Error('unapproved connection'); } },
  });
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, 'RTCPeerConnection', saved);
    else delete globalThis.RTCPeerConnection;
  });
  const incoming = Promise.withResolvers();
  const seen = Promise.withResolvers();
  const sends = [];
  await assert.rejects(joinTopicAffinity({
    identity:{publicKey:'aa'.repeat(32)},isReader:async()=>false,
    signals:{send:()=>assert.fail('guest sent a signal'),subscribe:()=>assert.fail('guest subscribed')},
  },{topic:'room'}), /require page membership/);
  const affinity = await joinTopicAffinity({
    identity: { publicKey: 'aa'.repeat(32) },
    signals: {
      async send(topic, payload, { to }) { sends.push({ topic, payload, to }); },
      async *subscribe({ signal }) {
        for (const envelope of await incoming.promise) yield envelope;
        seen.resolve();
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      },
    },
  }, { topic: 'room/🗝', id: 'alice' });
  t.after(() => affinity.close());
  const [{ topic, payload: local }] = sends;
  const now = Date.now();
  const other = 'bb'.repeat(32);
  const remote = { format: local.format, kind: 'hello', id: 'bob', from: '01'.repeat(16), to: null };
  const envelope = { topic, authorId: other, payload: remote, sentAtMs: now };
  incoming.resolve([
    { ...envelope, sentAtMs: now - 60_000 },
    { ...envelope, topic: `${topic}-other` },
    { ...envelope, payload: { ...remote, kind: 'welcome', to: '02'.repeat(16) } },
    envelope,
    { ...envelope, authorId: 'cc'.repeat(32), payload: { ...remote, from: '03'.repeat(16) } },
    { ...envelope, authorId: 'cc'.repeat(32), payload: { ...remote, kind: 'ready', to: local.from } },
  ]);
  await seen.promise;
  assert.equal(allocations, 0);
  assert.equal(affinity.stats().rendezvousReceived, 1);
  assert.deepEqual(sends.map(({ payload, to }) => [payload.kind, to]), [['hello', undefined], ['welcome', other]]);
  assert.equal(affinity.send({ pending: true }), 0);
  assert.equal(affinity.stats().pending, 1);
  affinity.close();
  assert.equal(affinity.stats().pending, 0);
  assert.ok(affinity.stats().closed);
});

test('topic affinity uses authenticated rendezvous and an ordered direct channel between browsers', {
  timeout: 45_000,
  skip: process.env.TENDRILLER_TOPIC_AFFINITY_BROWSER !== '1' ? 'Set TENDRILLER_TOPIC_AFFINITY_BROWSER=1 for the real-browser RTC test' : false,
}, async t => {
  const { chromium } = await import('playwright');
  const { readFile } = await import('node:fs/promises');
  const { MemoryBytesStore } = await import('@chronolog/peer-session');
  const log = await import('@chronolog/peer-session/log-service');
  const { createNodeLogServiceServer } = await import('../../server/node-service.mjs');
  const source = await readFile(new URL('../../docs/tutorial/shared/helpers/topic-affinity.mjs', import.meta.url), 'utf8');
  const server = await createNodeLogServiceServer({ port: 0, host: '127.0.0.1' });
  const browsers = [];
  const apps = [];
  t.after(async () => {
    await Promise.all(browsers.map(browser => browser.close()));
    await Promise.all(apps.map(app => app.close()));
    await server.close();
  });
  const host = log.connectLogService(`${server.url}/log`);
  const identities = Array.from({ length: 3 }, () => log.createLogIdentity());
  const genesis = await log.createLog(host, {
    creator: identities[0],
    domains: [{ domain: 'notes', label: 'public', isDefaultDomain: true, topics: ['notes'], order: 'arrival' }],
  });
  const openApp = async identity => {
    const app = await log.LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 600_000 });
    apps.push(app);
    await app.sync();
    return app;
  };
  const alice = await openApp(identities[0]);
  for (const identity of identities.slice(1)) await alice.admitMember({ principalHex: identity.publicKeyHex, role: 'writer' });
  const bob = await openApp(identities[1]);
  const spectator = await openApp(identities[2]);
  const browserOptions = { headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined };
  browsers.push(await chromium.launch(browserOptions));
  browsers.push(await chromium.launch(browserOptions));
  const sent = [];

  // Playwright bindings expose only the signal API. Every envelope is sent
  // and received by an independently signed session on the real Node relay.
  async function tab(browser, app) {
    const page = await browser.newPage();
    let nextStream = 0;
    const streams = new Map();
    await page.route('http://127.0.0.1:49130/**', route => route.request().url().endsWith('.mjs')
      ? route.fulfill({ contentType: 'text/javascript', body: source })
      : route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8">' }));
    await page.exposeFunction('sendSignal', async (topic, payload, to) => {
      sent.push({ authorId: app.publicKeyHex, topic, payload, to });
      return app.signals.send(topic, payload, { to });
    });
    await page.exposeFunction('openSignals', topics => {
      const stop = new AbortController();
      const iterator = app.signals.subscribe({ topics, signal: stop.signal })[Symbol.asyncIterator]();
      const stream = ++nextStream;
      streams.set(stream, { stop, iterator });
      return stream;
    });
    await page.exposeFunction('nextSignal', stream => streams.get(stream)?.iterator.next() ?? { done: true });
    await page.exposeFunction('closeSignals', stream => {
      streams.get(stream)?.stop.abort();
      streams.delete(stream);
    });
    await page.goto('http://127.0.0.1:49130/');
    await page.evaluate(async ({ publicKey }) => {
      const { joinTopicAffinity, liveTopicSignals } = await import('/topic-affinity.mjs');
      const session = {
        identity: { publicKey },
        signals: {
          available: true,
          send: (topic, payload, { to }) => globalThis.sendSignal(topic, payload, to),
          async *subscribe({ topics, signal }) {
            const stream = await globalThis.openSignals(topics);
            const close = () => { void globalThis.closeSignals(stream); };
            signal.addEventListener('abort', close, { once: true });
            try {
              while (!signal.aborted) {
                const next = await globalThis.nextSignal(stream);
                if (next.done || signal.aborted) return;
                yield next.value;
              }
            } finally {
              signal.removeEventListener('abort', close);
              close();
            }
          },
        },
      };
      globalThis.affinityTest = { messages: [], peers: [], configurations: [], pcs: [] };
      const RTC = globalThis.RTCPeerConnection;
      globalThis.RTCPeerConnection = class extends RTC {
        constructor(config) {
          super(config);
          affinityTest.configurations.push(config);
          affinityTest.pcs.push(this);
        }
      };
      globalThis.makeLive = (id,target) => {
        globalThis.live=liveTopicSignals(session,{id,topic:'proc/test',topics:['cursor','draft'],targets:[target]});
        globalThis.items=[];
        void (async()=>{for await(const item of live.signals.subscribe({topics:['draft']})) items.push(item);})();
      };
      globalThis.join = async (id, topic, denied = false) => {
        affinityTest.stop = new AbortController();
        globalThis.affinity = await joinTopicAffinity(session, {
          id, topic, signal: affinityTest.stop.signal,
          allowPeer: () => !denied,
          onMessage: event => affinityTest.messages.push(event),
          onPeer: event => affinityTest.peers.push(event),
        });
      };
    }, { publicKey: app.publicKeyHex });
    return page;
  }

  const [a, b, other] = await Promise.all([tab(browsers[0], alice), tab(browsers[1], bob), tab(browsers[0], spectator)]);
  await Promise.all([
    a.evaluate(() => join('alice-tab', 'play:identical')),
    b.evaluate(() => join('bob-tab', 'play:identical')),
    other.evaluate(() => join('spectator-tab', 'play:identical/other')),
  ]);
  await Promise.all([a, b].map(page => page.waitForFunction(() => affinity.peers().length === 1)));
  assert.deepEqual(await a.evaluate(() => affinity.peers()), [{ id: 'bob-tab', authorId: bob.publicKeyHex }]);
  assert.deepEqual(await b.evaluate(() => affinity.peers()), [{ id: 'alice-tab', authorId: alice.publicKeyHex }]);
  assert.deepEqual(await other.evaluate(() => affinity.peers()), []);
  assert.equal(new Set(sent.map(entry => entry.topic)).size, 2);
  assert.ok(sent.some(entry => entry.payload.kind === 'ready' && entry.to));
  assert.ok(sent.some(entry => entry.payload.kind === 'offer' && entry.to));
  assert.ok(sent.some(entry => entry.payload.kind === 'answer' && entry.to));
  for (const page of [a, b]) {
    assert.deepEqual(await page.evaluate(() => affinityTest.configurations), [{ iceServers: [], iceCandidatePoolSize: 0 }]);
    assert.deepEqual(await page.evaluate(async () => {
      const stats = await affinityTest.pcs[0].getStats();
      const transport = [...stats.values()].find(record => record.type === 'transport' && record.selectedCandidatePairId);
      const pair = stats.get(transport.selectedCandidatePairId);
      return [stats.get(pair.localCandidateId).candidateType, stats.get(pair.remoteCandidateId).candidateType];
    }), ['host', 'host']);
  }

  const before = sent.length;
  const delivered = await a.evaluate(() => Array.from({ length: 60 }, (_, frame) => affinity.send({ frame }, { to: 'bob-tab' })));
  assert.deepEqual(delivered, Array(60).fill(1));
  await b.waitForFunction(() => affinityTest.messages.length === 60);
  assert.equal(await b.evaluate(() => affinity.send(['reply'])), 1);
  await a.waitForFunction(() => affinityTest.messages.length === 1);
  assert.deepEqual(await b.evaluate(() => affinityTest.messages.map(event => event.data.frame)), Array.from({ length: 60 }, (_, n) => n));
  assert.deepEqual(await a.evaluate(() => affinityTest.messages[0].data), ['reply']);
  assert.equal(await a.evaluate(() => affinity.send('unmatched recipient', { to: 'spectator-tab' })), 0);
  await assert.rejects(a.evaluate(() => affinity.send('€'.repeat(6_000))), /limited to 16 KiB/u);
  assert.deepEqual(await other.evaluate(() => affinityTest.messages), []);
  assert.equal(sent.length, before, 'Direct packets produce zero rendezvous traffic');
  assert.equal((await a.evaluate(() => affinity.stats())).directMessagesSent, 60);
  assert.equal((await b.evaluate(() => affinity.stats())).directMessagesReceived, 60);

  await b.evaluate(() => affinityTest.stop.abort());
  await a.waitForFunction(() => affinity.peers().length === 0);
  assert.equal(await a.evaluate(() => affinity.send('after leaving')), 0);
  assert.equal((await b.evaluate(() => affinity.stats())).closed, true);
  assert.deepEqual(await a.evaluate(() => affinityTest.peers.map(event => event.state)), ['connected', 'disconnected']);

  await other.evaluate(() => affinity.close());
  await other.evaluate(() => join('spectator-tab', 'play:identical', true));
  await a.waitForFunction(() => affinity.stats().pending === 1);
  await assert.rejects(other.waitForFunction(() => affinity.peers().length > 0, null, { timeout: 300 }), /Timeout/u);
  assert.ok(sent.some(entry => entry.payload.kind === 'welcome' && entry.to === spectator.publicKeyHex));
  assert.ok(!sent.some(entry => entry.to === spectator.publicKeyHex && entry.payload.sdp));
  assert.equal(await other.evaluate(() => affinityTest.configurations.length), 0);
  await Promise.all([a, b, other].map(page => page.evaluate(() => affinity.close())));

  const start = sent.length;
  await a.evaluate(target=>makeLive('a',target),bob.publicKeyHex);
  await b.evaluate(target=>makeLive('b',target),alice.publicKeyHex);
  assert.equal(await a.evaluate(()=>live.signals.send('draft','before join')),0);
  assert.equal(sent.length,start);
  await Promise.all([a,b].map(page=>page.evaluate(()=>live.join())));
  await Promise.all([a,b].map(page=>page.waitForFunction(()=>live.stats().peers===1)));
  assert.ok(sent.slice(start).every(e=>e.to && e.to!==spectator.publicKeyHex),'roster discovery is addressed');
  const setup=sent.length;
  assert.equal(await a.evaluate(()=>live.signals.send('cursor',{x:3})),1);
  assert.equal(await a.evaluate(()=>live.signals.send('draft',{rev:4})),1);
  await assert.rejects(a.evaluate(()=>live.signals.send('unexpected',{})),/Undeclared/);
  await b.waitForFunction(()=>items.length===1);
  assert.deepEqual(await b.evaluate(()=>items),[{topic:'draft',peerId:'a',authorId:alice.publicKeyHex,payload:{rev:4}}]);
  assert.equal(sent.length,setup,'two lanes share one direct link');
  await a.evaluate(()=>live.leave());
  assert.equal(await a.evaluate(()=>live.signals.send('draft','after leave')),0);
  await Promise.all([a,b].map(page=>page.evaluate(()=>live.close())));
});

test('pause waits for the last ordered sample before exporting replay',async t=>{
  const {fixedSession}=await import('../../docs/tutorial/shared/helpers/fixed-session.mjs');
  const gate=Promise.withResolvers();
  const messages=[];
  const clock=fixedSession({profile:{hz:35,seats:2,fields:[['x',1,[]]],maxSeconds:10},seat:0,epoch:3,
    initial:{runs:[],digest:'first'},send:m=>messages.push(m),step:()=>gate.promise,
    onState(){},onError:e=>assert.fail(e)});
  t.after(()=>clock.close());
  clock.receive(1,{epoch:2,type:'ready',tick:0,digest:'first'});
  assert.equal(clock.start(),false);
  clock.receive(1,{epoch:3,type:'ready',tick:0,digest:'first'});
  assert.equal(clock.start(),true);
  const paused=clock.pause();
  assert.equal(messages.at(-1).tick,1);
  gate.resolve({digest:'second'});
  await paused;
  assert.deepEqual(clock.snapshot(),{runs:[[1,[[0],[0]]]],tick:1,digest:'second'});
});

test('a silent clock stops the follower even if the data channel stays open', async t=>{
  const {fixedSession}=await import('../../docs/tutorial/shared/helpers/fixed-session.mjs');
  t.mock.timers.enable({apis:['setTimeout']});
  const errors=[];
  const guest=fixedSession({profile:{hz:35,seats:2,fields:[['x',1,[]]],maxSeconds:10},seat:1,epoch:1,
    initial:{runs:[],digest:'first'},send(){},step:async()=>({digest:'second'}),
    onState(){},onError:e=>errors.push(e.message)});
  t.after(()=>guest.close());
  guest.receive(0,{epoch:1,type:'play',tick:0});
  t.mock.timers.tick(1900);
  assert.deepEqual(errors,[]);
  guest.receive(0,{epoch:0,type:'tick',tick:0,values:[[0],[0]]});
  t.mock.timers.tick(101);
  assert.deepEqual(errors,['Peer timed out. Rejoin from the last shared save.']);
});

test('waiting for live collaborators becomes passive after three discovery rounds',async t=>{
  const {joinTopicAffinity}=await import('../../docs/tutorial/shared/helpers/topic-affinity.mjs');
  t.mock.timers.enable({apis:['setInterval','setTimeout']});
  const rtc=Object.getOwnPropertyDescriptor(globalThis,'RTCPeerConnection');
  Object.defineProperty(globalThis,'RTCPeerConnection',{configurable:true,value:class {}});
  t.after(()=>{if(rtc) Object.defineProperty(globalThis,'RTCPeerConnection',rtc);else delete globalThis.RTCPeerConnection;});
  let sent=0;
  const link=await joinTopicAffinity({
    identity:{publicKey:'ab'.repeat(32)},
    signals:{
      async send(){sent++;},
      async *subscribe({signal}) {await new Promise(r=>signal.addEventListener('abort',r,{once:true}));},
    },
  },{topic:'quiet'});
  t.after(()=>link.close());
  for(let i=0;i<15;i++){
    await new Promise(resolve=>setImmediate(resolve));
    t.mock.timers.tick(20000);
  }
  assert.equal(sent,3);
  assert.equal(link.stats().closed,false);
});

test('pkg-registry cargo FOD vendorer verifies SHA-256 checksums, unpacks transitive crates, and refuses tampered bytes', async () => {
  const { cratesIndexPath, installCargoCrate } = await import('../../docs/tutorial/shared/helpers/pkg-registry.mjs');
  const { gzipSync } = await import('node:zlib');
  const { createHash } = await import('node:crypto');

  assert.equal(cratesIndexPath('a'), '1/a');
  assert.equal(cratesIndexPath('ab'), '2/ab');
  assert.equal(cratesIndexPath('cfg'), '3/c/cfg');
  assert.equal(cratesIndexPath('itoa'), 'it/oa/itoa');

  const makeTar = entries => {
    const blocks = [];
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

  const vfs = new Map();
  const fakeOs = {
    file: path => ({
      async readText() { return vfs.get(path) ?? null; },
      async readSnapshot() { return {text:vfs.get(path) ?? null,expectedVersion:vfs.has(path)?1:0}; },
    }),
    async writeFiles(writes) {
      for (const w of writes) vfs.set(w.path, w.text ?? w.bytes);
    },
  };

  const okFetch = async url => {
    const s = String(url);
    if (s.endsWith('/de/mo/demo')) {
      return { ok: true, text: async () => JSON.stringify({ name: 'demo', vers: '1.2.3', cksum: mainSha, yanked: false, deps: [{ name: 'dep', kind: 'normal', optional: false, target: null }] }) };
    }
    if (s.endsWith('/3/d/dep')) {
      return { ok: true, text: async () => JSON.stringify({ name: 'dep', vers: '0.1.0', cksum: depSha, yanked: false, deps: [] }) };
    }
    if (s.endsWith('demo-1.2.3.crate')) return { ok: true, arrayBuffer: async () => mainGz };
    if (s.endsWith('dep-0.1.0.crate')) return { ok: true, arrayBuffer: async () => depGz };
    return { ok: false, status: 404 };
  };

  const res = await installCargoCrate(fakeOs, 'demo', { fetchImpl: okFetch });
  assert.equal(res.name, 'demo');
  assert.equal(res.version, '1.2.3');
  assert.equal(res.sha256, mainSha);
  assert.deepEqual(res.transitive, ['dep@0.1.0']);
  assert.match(vfs.get('/shared/Cargo.toml'), /demo = "1.2.3"/);
  assert.match(vfs.get('/shared/Cargo.lock'), new RegExp(mainSha));
  assert.match(vfs.get('/shared/.cargo/config.toml'), /vendored-sources/);
  assert.match(vfs.get('/shared/vendor/dep-0.1.0/src/lib.rs'), /pub fn v/);

  // Tampered crate tarball must be rejected by FOD SHA-256 check
  const badFetch = async url => String(url).endsWith('.crate')
    ? { ok: true, arrayBuffer: async () => Buffer.from('tampered') }
    : okFetch(url);
  await assert.rejects(installCargoCrate(fakeOs, 'demo', { fetchImpl: badFetch }), /SHA-256 mismatch/);
});

test('wasm-builder compiles C (wcc) & WAT (wasm-tools) inside real Chronolog OS, strips custom sections, consumes the derived build, and executes RGBA-Wasm', async t => {
  const { readFileSync } = await import('node:fs');
  const { LogApplicationSession, LogService, createLog, createLogIdentity } = await import('@chronolog/peer-session/log-service');
  const { MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
  const { createOs, claimOsAccount, installOsPackage } = await import('@chronolog/wasm-os');
  const { importWasmOsModule, resolveWasmArtifact } = await import('../../tools/cli/lib/wasm-os-runtime.mjs');
  const { putWasiToolPackage } = await importWasmOsModule('registry.mjs');
  const { extractZipEntries } = await importWasmOsModule('env.mjs');
  const { createOsBridge } = await import('../../session/os-bridge.mjs');
  const { compileAppInSandbox, STARTER_BUILD_APPS, stripWasmCustomSections } = await import('../../docs/tutorial/shared/helpers/wasm-builder.mjs');
  const { inspectPackage } = await import('../../docs/tutorial/templates/desktop/portable-apps.mjs');

  // 1. Unit check stripWasmCustomSections removes custom section id=0 while keeping valid Wasm
  const baseModule = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const withCustom = Uint8Array.from([...baseModule, 0x00, 0x05, 0x04, 0x6e, 0x61, 0x6d, 0x65]);
  const stripped = stripWasmCustomSections(withCustom);
  assert.deepEqual([...stripped.bytes], [...baseModule]);
  assert.deepEqual(stripped.strippedSections, ['name']);
  assert.equal(stripped.savedBytes, 7);

  // 2. Real in-sandbox compilation of starter C (wcc) + WAT (wasm-tools) apps!
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const identity = createLogIdentity({ accountId: 'builder-test' });
  const genesis = await createLog(host, {
    creator: identity,
    watermarkLagMs: 0,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['os/desktop', 'vfs','wm'], order: 'arrival' }],
  });
  const {nativeJets}=await import('../../docs/tutorial/shared/helpers/native-jets.mjs');
  const jetRegistry=await nativeJets();
  const app = await LogApplicationSession.open({
    jetRegistry,
    genesis, host, identity, store: new MemoryBytesStore(),
    syncIntervalMs: 0, derive: { policy: { mode: 'execute' }, attest: true },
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

  const {imports,topics}=await import('../../docs/tutorial/templates/desktop/domain.mjs');
  const {bindPageTopics}=await import('../../session/log-page.mjs');
  await bindPageTopics(app,{cas:app.cas,topics:{wm:topics.wm},imports});
  const os = createOsBridge(app, { topic: 'os/desktop' });
  const plasma = STARTER_BUILD_APPS.find(a => a.id === 'plasma-c');
  const mandel = STARTER_BUILD_APPS.find(a => a.id === 'mandelbrot-wat');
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
    const wm=await app.query('wm',{query:'wm',arguments:{}});
    const receipt=wm.builds[compiled.drvHash];
    assert.equal(receipt.rawDigest,compiled.receipt.rawDigest);
    assert.deepEqual(receipt.usage,compiled.receipt.usage);
    assert.ok(receipt.usage.wasmOps>0);
    assert.equal(receipt.operationId,compiled.receipt.operationId);
    const {publishCompiledRoomApp}=await import('../../docs/tutorial/shared/helpers/wasm-builder.mjs');
    const wmCommand=async(command,args)=>{
      const op=await app.submit({domain:'os',updates:[{topic:'wm',command,input:{command,arguments:args}}]});
      const result=await op.finalized();
      if(result.outcome!=='accepted')throw Error(result.rejectionCode);
    };
    await publishCompiledRoomApp({os,compiled,wmCommand,prefix:'/shared/packages'});
    const after=await app.query('wm',{query:'wm',arguments:{}});
    assert.equal(after.packages['pkg-'+starter.name].derivation.intent,receipt.intent);
    const {buildPackage}=await import('../../docs/tutorial/shared/helpers/build-plan.mjs');
    const fake=buildPackage(receipt.drv,receipt.drvHash,'AAAA');
    const {sha256Hex}=await import('../../docs/tutorial/shared/helpers/wasm-builder.mjs');
    const forged={name:'pkg-'+starter.name,title:starter.title,bytes:fake.length,build:await sha256Hex(fake),
      base:compiled.packageBuild,prefix:'/shared/packages',recipe:receipt.drvHash,artifact:'AAAA'};
    await assert.rejects(wmCommand('installPackage',forged),/wm:artifact_mismatch/);
    const cold=await LogApplicationSession.open({
      genesis, host, identity, store:new MemoryBytesStore(), syncIntervalMs:0,
      derive:{policy:{mode:'execute'},attest:false},
    });
    t.after(()=>cold.close());
    await cold.sync();
    const cache=(await cold.query('wm',{query:'wm',arguments:{}})).builds;
    const cachedOs=createOsBridge(cold,{topic:'os/desktop'});
    const again=await compileAppInSandbox({...cachedOs,run:()=>assert.fail('recompiled'),writeFiles:()=>assert.fail('rewrote unchanged files')},{...starter,builds:cache});
    assert.equal(again.reused,true);
    assert.deepEqual(again.receipt,compiled.receipt);
    // A competing file write can land between staging and the signed install.
    const tamper={...os,run:async(...args)=>{
      await os.writeFiles([{path:'/shared/packages/pkg-'+compiled.packageBuild+'-0',bytes:new Uint8Array([0])}],{settle:true});
      await new Promise(resolve=>setTimeout(resolve,2));
      return os.run(...args);
    }};
    await assert.rejects(publishCompiledRoomApp({os:tamper,compiled:again,existingPackages:after.packages}),/wm:stale_build/);
    const damaged=compiled.buildDir+'/'+starter.name+'.opt.wasm';
    await os.writeFiles([{path:damaged,bytes:new Uint8Array([0])}]);
    const repairs=[];
    const repair=await compileAppInSandbox({...os,writeFiles:async(files,options)=>{
      repairs.push(...files.map(file=>file.path));
      return os.writeFiles(files,options);
    }},{...starter,builds:after.builds});
    assert.equal(repair.reused,true);
    assert.deepEqual(repairs,[damaged]);
    await os.writeFiles([{path:starter.sourcePath,text:starter.source+'\n',mediaType:'text/plain'}]);
    await assert.rejects(publishCompiledRoomApp({os,compiled:again,existingPackages:after.packages}),/wm:stale_build/);
    const inspected = await inspectPackage(compiled.packageBytes);
    assert.equal(inspected.id, `pkg-${starter.name}`);
    // Actually instantiate and step the compiled Wasm module!
    const mem = new WebAssembly.Memory({ initial: 1 });
    const inst = await WebAssembly.instantiate(await WebAssembly.compile(inspected.module), { env: { memory: mem } });
    inst.exports.step(0, 0, 0);
    const pixels = new Uint8Array(mem.buffer, starter.stateBytes, starter.width * starter.height * 4);
    assert.equal(pixels[3], 255, `${starter.name} rendered opaque RGBA pixels`);
    const { linkStep } = await import('../../docs/tutorial/shared/helpers/step-link.mjs');
    const { executeWasiProcV3 } = await import('@chronolog/peer-session/kernel');
    const program='cas:sha256-'+await app.cas.put(linkStep(inspected.module, inspected.length), [], 'public');
    const { output }=await executeWasiProcV3({cas:app.cas,partition:'public',context:null,inputs:{stdinBase64:'AAAA'},
      descriptor:{format:'chronolog-wasi-process-descriptor/v2',profile:'wasi-proc-v3',maxMemoryBytes:196608,maxFuel:100000000,program}});
    assert.equal(output.exitCode,0,output.rejected);
    assert.deepEqual(Buffer.from(output.stdout,'base64'),Buffer.from(mem.buffer,0,inspected.length));
  }
  if(jetRegistry){
    const diagnostics=jetRegistry.diagnostics();
    console.log('Build jets',JSON.stringify(diagnostics).slice(0,480));
    assert.deepEqual(diagnostics.divergences,[]);
    assert.ok(diagnostics.hits >= 3, 'two compiler commands must hit the jet after registration');
    const rate = Number(process.env.CHRONOLOG_JET_AUDIT_RATE ?? 0);
    if (rate === 0) assert.equal(diagnostics.audits, 0, 'trusted local jet avoids duplicate execution');
    if (rate === 1) assert.ok(diagnostics.audits >= 2, 'strict mode compares both compiler commands');
  }
});

test('Nix export reuses exact recipe bytes, separates policies and repairs torn files', async () => {
  const { exportNixpkgsPort } = await import('../../docs/tutorial/shared/helpers/pkg-registry.mjs');
  const files = new Map(), writes = [];
  const os = {
    file:path=>({readBytes:async()=>files.get(path)}),
    async writeFiles(batch,{settle}) {
      assert.equal(settle,true);
      for (const {path,text} of batch) {
        writes.push(path);
        files.set(path,new TextEncoder().encode(text));
      }
    },
  };
  const save = policy => exportNixpkgsPort(os,'nixpkgs#cmark',{policy});
  const first = await save('local-only');
  assert.ok(first.drvPath.includes(first.drvHash));
  assert.equal((await save('local-only')).reused,true);
  const next = await save('signed-channel');
  assert.notEqual(first.drvPath,next.drvPath);
  files.set(first.drvPath,Uint8Array.of(0));
  assert.equal((await save('local-only')).reused,false);
  assert.deepEqual(writes,[first.drvPath,next.drvPath,first.drvPath]);
  await assert.rejects(exportNixpkgsPort(os,'../oops'),/Invalid nixpkgs/);
});

test('the installed OS and Desktop kit use the pinned peer session operation implementation', async () => {
  const [session, os, kit] = await Promise.all([
    import('@chronolog/peer-session/browser'),
    import('@chronolog/wasm-os/operation'),
    import('../../docs/tutorial/shared/helpers/operation.mjs'),
  ]);
  for (const name of ['operation', 'operationStatus', 'planOperations', 'invalidated', 'mergeFields', 'compareSuccessors']) {
    assert.equal(typeof session[name], 'function', name);
    assert.equal(os[name], session[name], 'OS ' + name);
    assert.equal(kit[name], session[name], 'Desktop ' + name);
  }
});

test('opening a process and its window never falls back to two facts', async () => {
  const { submitProcessWindow } = await import('../../docs/tutorial/shared/helpers/proc-operation.mjs');
  const proc = { topic: 'procs', command: 'fork' };
  const window = { id: 'win-child', pid: 'child' };
  const attempts = [];
  let result;
  const session = { async submit(spec) {
    attempts.push(spec);
    if (!result) throw Error('CROSS_DOMAIN_WRITE');
    return { finalized: async () => result };
  } };
  const send = () => submitProcessWindow(session, proc, window, 'proc.fork.child');
  await assert.rejects(send, /CROSS_DOMAIN_WRITE/);
  assert.equal(attempts.length, 1);
  result = { outcome: 'accepted', conflictRecorded: true };
  await assert.rejects(send, /refused/);
  result = { outcome: 'accepted' };
  assert.equal(await send(), result);
  for (const spec of attempts) {
    assert.equal(spec.operationId, 'proc.fork.child');
    assert.deepEqual(spec.updates, [proc, { topic: 'wm', command: 'openWindow',
      input: { command: 'openWindow', arguments: window } }]);
  }
});

test('interrupted reads, missing receipts and stale editors never report success',async()=>{
  let submissions=0, interrupted=true, captured;
  const os=createOsBridge({
    readView:async()=>({query:async(_,q)=>{
      if(interrupted)throw Error('FOLD_INTERRUPTED');
      if(q.query==='readRange')return {text:'',version:7,pageRoot:'root'};
      return null;
    }}),
    submit:async()=>{submissions++;return {materialized:async()=>({outcome:'accepted'})}},
    write:async(_,cmd,input)=>{captured=input.arguments;return {materialized:async()=>({outcome:'rejected',rejectionCode:'vfs:version_conflict'})}},
  });
  const file=os.file('/test');
  for(const read of [file.stat,file.readText,file.readBytes,os.tree('/').list])await assert.rejects(read,/FOLD_INTERRUPTED/);
  await assert.rejects(os.run('ls',{mode:'commit',operationId:'first'}),e=>e.operationId==='first'&&e.accepted&&e.cause.message==='FOLD_INTERRUPTED');
  interrupted=false;
  await assert.rejects(os.run('ls',{mode:'commit',operationId:'second'}),/no longer retained/);
  assert.equal(submissions,2);
  const draft=await file.readSnapshot();
  assert.equal(draft.text,'');
  await assert.rejects(file.writeText('draft',draft),/version_conflict/);
  assert.equal(captured.expectedVersion,7);
  assert.equal(captured.expectedPageRoot,'root');
  assert.equal(captured.onConflict,'reject');
});

test('batch stats share one view, cap concurrency and drain in-flight reads before release',async()=>{
  let active=0, peak=0, views=0, writes=0, released=0, fail=false;
  const os=createOsBridge({
    async readView(){
      views++;
      return {
        async query(topic,q){
          assert.equal(topic,'vfs');
          assert.equal(q.query,'stat');
          if (fail && q.arguments.path==='/shared/item-1') throw Error('read interrupted');
          peak=Math.max(peak,++active);
          await new Promise(resolve=>setImmediate(resolve));
          active--;
          return null;
        },
        release(){assert.equal(active,0);released++},
      };
    },
    async submit({updates}){
      writes+=updates.length;
      return {materialized:async()=>({outcome:'accepted'})};
    },
  });
  const entries=Array.from({length:35},(_,i)=>({path:'/shared/item-'+i,text:'hello'}));
  await os.writeFiles(entries);
  assert.deepEqual({views,peak,released,writes},{views:1,peak:16,released:1,writes:35});
  fail=true;
  await assert.rejects(os.writeFiles(entries),/read interrupted/);
  assert.deepEqual({views,released,writes},{views:2,released:2,writes:35});
});
