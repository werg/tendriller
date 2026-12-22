import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isStudioTool, runStudioTool, studioTools } from '../lib/studio-tools.mjs';
import { handleStdioMcpMessage } from '../lib/mcp-stdio.mjs';
import { pagePresence } from '../../../session/presence.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';

function makeStudioFixture({ refuse = null } = {}) {
  const files = new Map([
    ['/shared/app/index.html', '<!doctype html><html><body><div id="app"></div><script type="module" src="./page.mjs"></script></body></html>'],
    ['/shared/app/page.tsx', 'const title: string = "v1";\ndocument.getElementById("app").textContent = title;\n'],
    ['/shared/app/tendril.json', '{"entry":"page.tsx","html":"index.html"}'],
  ]);
  const dirs = new Set(['/', '/shared', '/shared/app']);
  // Each file's revision, as chronolog/vfs reports it; a write names the one it was made against and is refused on a mismatch
  const versions = new Map([...files.keys()].map(path => [path, 1]));
  const batches = [];
  // Each state this device's presence published (Chronolog's app.presence.set)
  const published = [];

  const listDir = dir => {
    const prefix = dir === '/' ? '/' : `${dir}/`;
    const seen = new Map();
    for (const d of dirs) {
      if (!d.startsWith(prefix) || d === dir) continue;
      const name = d.slice(prefix.length).split('/')[0];
      if (name && !seen.has(name)) seen.set(name, { path: `${prefix}${name}`, kind: 'dir' });
    }
    for (const [p, text] of files) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      if (!rest.includes('/')) {
        seen.set(rest, { path: p, kind: 'file', size: Buffer.byteLength(text) });
      } else {
        const sub = rest.split('/')[0];
        if (!seen.has(sub)) seen.set(sub, { path: `${prefix}${sub}`, kind: 'dir' });
      }
    }
    return [...seen.values()];
  };

  const session = {
    identity: { publicKey: 'ab'.repeat(32) },
    presence: pagePresence({ publicKeyHex: 'ab'.repeat(32), presence: {
      async set(state) { published.push(state); }, list: () => [], get: () => undefined, onChange: () => () => {},
    } }),
    async query(topic, req) {
      if (topic === 'vfs') {
        const q = req?.query;
        const p = req?.arguments?.path;
        if (q === 'stat') {
          if (files.has(p)) return { path: p, type: 'file', size: Buffer.byteLength(files.get(p)), version: versions.get(p) };
          if (dirs.has(p)) return { path: p, type: 'dir' };
          return null;
        }
        if (q === 'readRange') {
          if (!files.has(p)) return null;
          const buf = Buffer.from(files.get(p), 'utf8');
          const offset = req?.arguments?.offset ?? 0;
          const length = req?.arguments?.length ?? buf.length;
          const slice = buf.subarray(offset, offset + length);
          return { path: p, text: slice.toString('utf8'), bytesRead: slice.length, size: buf.length };
        }
        if (q === 'readdir') {
          return listDir(p);
        }
      }
      return null;
    },
    async simulate({ updates }) {
      return { outcomes: updates.map(() => ({ outcome: /** @type {const} */ ('accepted') })), states: {} };
    },
    async readView() {
      return { query: (topic, input) => session.query(topic, input), release() {} };
    },
    async submit({ updates }) {
      batches.push(updates);
      /** @type {{ outcome: 'accepted' | 'rejected', rejectionCode?: string }} */
      let outcome = { outcome: 'accepted' };
      if (refuse) outcome = { outcome: 'rejected', rejectionCode: refuse };
      else for (const u of updates) {
        if (u.topic !== 'vfs') continue;
        const cmd = u.input?.command ?? u.command;
        const args = u.input?.arguments ?? {};
        if (cmd === 'mkdir') { dirs.add(args.path); continue; }
        if (cmd !== 'writeFile' && cmd !== 'append') continue;
        if (args.expectedVersion !== (versions.get(args.path) ?? 0)) { outcome = { outcome: 'rejected', rejectionCode: 'vfs:version_conflict' }; break; }
        const piece = args.base64 !== undefined ? Buffer.from(args.base64, 'base64').toString('utf8') : args.text;
        files.set(args.path, cmd === 'append' ? files.get(args.path) + piece : piece);
        versions.set(args.path, args.expectedVersion + 1);
      }
      return { materialized: async () => outcome };
    },
    async sync() {},
  };

  return { session, files, published, batches };
}

test('studioTools exports and validates VFS and presence tools', async () => {
  assert.equal(studioTools.length, 4);
  for (const name of [
    'page_vfs_read', 'page_vfs_tree', 'page_vfs_write',
    'page_presence_announce',
  ]) {
    assert.ok(isStudioTool(name), `expected ${name} to be registered`);
  }
  // Agent Studio's proposal commands are gone from the window manager, so their tools are too
  for (const name of ['page_proposal_create', 'page_proposal_list', 'page_proposal_decide']) assert.equal(isStudioTool(name), false);

  const { session, files, published } = makeStudioFixture();

  const tree = await runStudioTool(fake(session), 'page_vfs_tree', { path: '/shared' });
  assert.ok(tree.entries.some(e => e.path === '/shared/app/page.tsx'));

  const read = await runStudioTool(fake(session), 'page_vfs_read', { path: '/shared/app/page.tsx' });
  assert.match(read.text, /const title: string = "v1"/);

  // Write previews by default and requires operationId for live writes
  const previewWrite = await runStudioTool(fake(session), 'page_vfs_write', { path: '/shared/tmp.txt', text: 'preview' });
  assert.equal(previewWrite.preview, true);
  assert.equal(files.has('/shared/tmp.txt'), false);

  await assert.rejects(
    runStudioTool(fake(session), 'page_vfs_write', { path: '/shared/tmp.txt', text: 'live', preview: false }),
    { code: 'invalid_arguments' },
  );

  const liveWrite = await runStudioTool(fake(session), 'page_vfs_write', {
    path: '/shared/tmp.txt', text: 'live-ok', preview: false, operationId: 'op.vfs.1',
  });
  assert.equal(liveWrite.preview, false);
  assert.equal(files.get('/shared/tmp.txt'), 'live-ok');

  // A live write replaces a file the way the Desktop does: against the revision it read
  const replaced = await runStudioTool(fake(session), 'page_vfs_write', {
    path: '/shared/app/page.tsx', text: 'const title = "v2";\n', preview: false, operationId: 'op.vfs.2',
  });
  assert.equal(replaced.preview, false);
  assert.equal(files.get('/shared/app/page.tsx'), 'const title = "v2";\n');

  // What the agent is doing goes into its device's presence, with zero log writes
  const pres = await runStudioTool(fake(session), 'page_presence_announce', {
    phase: 'editing', label: 'Claude Code', summary: 'Updating widget', targetPath: '/shared/app/page.tsx',
  });
  assert.equal(pres.sent, true);
  assert.equal(pres.durable, false);
  // All sections (who, activity, agent) coalesce into one signed state
  assert.equal(published.length, 1);
  assert.deepEqual(published[0].activity, { phase: 'editing', path: '/shared/app/page.tsx', summary: 'Updating widget' });
  assert.deepEqual(published[0].who, { label: 'Claude Code', kind: 'agent' });
  assert.equal(published[0].agent.handle, 'claude-code');

  // Documented desktop phases (inspecting, running, drawing) and direct openLogPage presence (1-arg set(state)) also work
  for (const phase of ['inspecting', 'running', 'drawing']) {
    let started = false;
    let lastState = null;
    /** @type {Parameters<typeof runStudioTool>[0]} */
    const directSession = fake({
      presence: {
        start() { started = true; },
        list() { return []; },
        async set(state) { lastState = state; },
      },
    });
    const directRes = await runStudioTool(fake(directSession), 'page_presence_announce', {
      phase, label: 'Antigravity', summary: `Phase ${phase}`,
    });
    assert.equal(directRes.sent, true);
    assert.equal(started, true);
    assert.deepEqual(lastState.who, { label: 'Antigravity', kind: 'agent' });
    assert.deepEqual(lastState.activity, { phase, summary: `Phase ${phase}` });
    assert.equal(lastState.agent.handle, 'antigravity');
  }
});

test('a large live write is chunked under the wire limit, in guarded batches that land in order', async () => {
  const { session, files, batches } = makeStudioFixture();
  const text = Array.from({ length: 4000 }, (_, i) => `line ${i} of a large generated file\n`).join('');
  assert.ok(text.length > 100_000);
  const done = await runStudioTool(fake(session), 'page_vfs_write', { path: '/shared/big.txt', text, preview: false, operationId: 'op.vfs.big' });
  assert.equal(done.preview, false);
  assert.equal(files.get('/shared/big.txt'), text);
  const updates = batches.flat();
  assert.ok(updates.length > 1 && batches.length > 1, 'one update per slice, in several batches');
  assert.deepEqual(updates.map(update => update.input.command), ['writeFile', ...updates.slice(1).map(() => 'append')]);
  assert.deepEqual(updates.map(update => update.input.arguments.expectedVersion), updates.map((_, i) => i), 'each chunk names the revision the one before made');
  for (const batch of batches) assert.ok(JSON.stringify(batch).length < 64 * 1024, 'a batch stays under the wire limit');
});

test('a refused live write is an error, never a success carrying the refusal', async () => {
  const { session, files } = makeStudioFixture({ refuse: 'vfs:version_conflict' });
  await assert.rejects(runStudioTool(fake(session), 'page_vfs_write', { path: '/shared/app/page.tsx', text: 'x', preview: false, operationId: 'op.vfs.3' }),
    (/** @type {Error & { code?: string, status?: number }} */ error) => error.code === 'vfs:version_conflict' && /vfs_write_rejected:vfs:version_conflict/.test(error.message));
  assert.match(files.get('/shared/app/page.tsx'), /"v1"/, 'the refused write changed nothing');
  // A write made against a revision that has since moved is refused by the same guard
  const moved = makeStudioFixture();
  const stat = moved.session.query.bind(moved.session);
  moved.session.query = async (topic, request) => {
    const result = /** @type {Awaited<ReturnType<typeof stat>> & { type?: string, version: number }} */ (await stat(topic, request));
    return request?.query === 'stat' && result?.type === 'file' ? { ...result, version: result.version + 1 } : result;
  };
  await assert.rejects(runStudioTool(moved.session, 'page_vfs_write', { path: '/shared/app/page.tsx', text: 'x', preview: false, operationId: 'op.vfs.4' }),
    { code: 'vfs:version_conflict' });
});

test('MCP stdio server lists and dispatches studio tools over JSON-RPC', async () => {
  const { session } = makeStudioFixture();
  const pages = {
    async list() { return [{ slug: 'desktop', id: 'pg_1' }]; },
    async open() { return { session }; },
  };
  const listed = await handleStdioMcpMessage(fake(pages), { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = listed.result.tools.map(t => t.name);
  assert.ok(!names.some(name => name.startsWith('page_proposal_')));
  assert.ok(names.includes('page_vfs_read'));
  assert.ok(names.includes('page_presence_announce'));

  const res = await handleStdioMcpMessage(fake(pages), {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'page_vfs_read', arguments: { page: 'desktop', path: '/shared/app/tendril.json' } },
  });
  assert.equal(res.result.isError, undefined);
  const parsed = JSON.parse(res.result.content[0].text);
  assert.equal(parsed.page, 'desktop');
  assert.match(parsed.text, /"entry":"page\.tsx"/);

  // Public URL rooms work directly in mcp-stdio (both https:// URLs and submit-only guest sessions)
  const publicUrl = 'https://cvtzptfgehxv.tendriller.site/';
  const submitted = [];
  const publicPages = {
    async list() { return [{ slug: 'cvtzptfgehxv', id: 'cvtzptfgehxv', url: publicUrl, publicUrlRoom: true }]; },
    async open(ref) {
      assert.equal(ref, publicUrl);
      return {
        session: {
          identity: { publicKey: 'b'.repeat(3904) },
          presence: session.presence,
          async submit(payload) {
            submitted.push(payload);
            return {
              operationId: payload.operationId,
              async materialized() { return { outcome: /** @type {const} */ ('accepted') }; },
            };
          },
        },
      };
    },
  };
  const chatRes = await handleStdioMcpMessage(fake(publicPages), {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'agent_message', arguments: { page: publicUrl, channel: 'chat', fromHandle: 'antigravity', text: 'Hello public room!', operationId: 'op-pub-1' } },
  });
  assert.equal(chatRes.result.isError, undefined);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].updates[0].topic, 'agent/message');
  assert.equal(submitted[0].updates[0].input.arguments.fromHandle, 'antigravity');
});

test('studioTools reads, lists, and writes against a real chronolog/vfs reducer', async () => {
  const { createLog, createLogIdentity, LogApplicationSession, LogService } = await import('@chronolog/peer-session');
  const { MemoryBytesStore, seedStandardModules } = await import('@chronolog/peer-session/kernel');

  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const creator = createLogIdentity();
  const genesis = await createLog(host, {
    creator,
    domains: [{ domain: 'os', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['vfs'] }],
  });
  const app = await LogApplicationSession.open({
    genesis,
    identity: creator,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: true },
  });
  try {
    await app.sync();
    const std = await seedStandardModules(app.cas);
    await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std });

    // Write via studio tool into real chronolog/vfs (including nested parent dirs)
    const written = await runStudioTool(app, 'page_vfs_write', {
      path: '/shared/demo/hello.txt',
      text: 'hello real chronolog/vfs',
      preview: false,
      operationId: 'op.real.vfs.write.1',
    });
    assert.equal(written.preview, false);
    assert.equal(written.path, '/shared/demo/hello.txt');

    // Read back via chunked readRange on real chronolog/vfs
    const read = await runStudioTool(app, 'page_vfs_read', { path: '/shared/demo/hello.txt' });
    assert.equal(read.text, 'hello real chronolog/vfs');

    // Recursively list tree via real readdir
    const tree = await runStudioTool(app, 'page_vfs_tree', { path: '/shared' });
    assert.ok(tree.entries.some(e => e.path === '/shared/demo' && e.type === 'dir'));
    assert.ok(tree.entries.some(e => e.path === '/shared/demo/hello.txt' && e.type === 'file'));
  } finally {
    await app.close();
  }
});
