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
          if (topic === 'os/desktop') return { results: [{ result: { stdout: 'committed\n', stderr: '', exitCode: 0, cwd: '/mnt/shared' } }] };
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
        async query(topic) {
          if (topic === 'os/desktop') return { results: [{ result: { stdout: 'committed\n', stderr: '', exitCode: 0, cwd: '/mnt/shared' } }] };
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
          if (q?.query === 'stat') return { kind: 'dir' };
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
  assert.equal(batches.length, 4, '108 KiB single file must chunk into 4 <=44K ops');
  assert.equal(batches[0][0].command, 'writeFile');
  assert.equal(batches[1][0].command, 'append');
  assert.equal(batches[2][0].command, 'append');
  assert.equal(batches[3][0].command, 'append');

  rejectNext = true;
  await assert.rejects(
    () => os.writeFiles([{ path: '/shared/fail.js', text: 'x' }]),
    /vfs_write_rejected:vfs:file_too_large/,
  );
});
