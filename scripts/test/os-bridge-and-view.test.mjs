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
      let localRoot = rootHash;
      return {
        async query(topic) { return topic === 'vfs' ? { rootHash: localRoot } : null; },
        async submit({ updates }) {
          branchSubmits += 1;
          const cmd = updates[0]?.input?.command?.cmd ?? '';
          if (cmd.includes('>')) localRoot = 'root-mutated';
          return {
            accepted: true,
            outcomes: [{ outcome: 'accepted' }],
            states: { 'os/desktop': { results: [{ result: { stdout: `ran:${cmd}\n`, stderr: '', exitCode: 0, cwd: '/mnt/shared' } }] } },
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
    async simulate({ updates }) {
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
    async submit() {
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
