import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isStudioTool, runStudioTool, studioTools } from '../lib/studio-tools.mjs';
import { handleStdioMcpMessage } from '../lib/mcp-stdio.mjs';
import { pagePresence } from '../../../session/presence.mjs';

function makeStudioFixture() {
  const files = new Map([
    ['/shared/app/index.html', '<!doctype html><html><body><div id="app"></div><script type="module" src="./page.mjs"></script></body></html>'],
    ['/shared/app/page.tsx', 'const title: string = "v1";\ndocument.getElementById("app").textContent = title;\n'],
    ['/shared/app/tendril.json', '{"entry":"page.tsx","html":"index.html"}'],
  ]);
  const dirs = new Set(['/', '/shared', '/shared/app']);
  // Each state this device's presence published (Chronolog's app.presence.set)
  const published = [];
  const proposals = {};
  let appRevision = 1;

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
          if (files.has(p)) return { path: p, type: 'file', size: Buffer.byteLength(files.get(p)) };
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
      if (topic === 'wm') {
        return {
          appRevision,
          proposals,
          proposalList: Object.values(proposals),
        };
      }
      if (topic === 'os/desktop') {
        return { packages: { 'tendril-build': { ref: 'cas:sha256-' + '1'.repeat(64) } } };
      }
      return null;
    },
    async simulate({ updates }) {
      return { outcomes: updates.map(() => ({ outcome: 'accepted' })), states: {} };
    },
    async submit({ updates }) {
      for (const u of updates) {
        if (u.topic === 'vfs') {
          const cmd = u.input?.command ?? u.command;
          const args = u.input?.arguments ?? {};
          if (cmd === 'mkdir') dirs.add(args.path);
          if (cmd === 'writeFile') files.set(args.path, args.text);
        }
      }
      return {
        materialized: async () => ({ outcome: 'accepted' }),
      };
    },
    async command(cmd, args) {
      if (cmd === 'openProposal') {
        proposals[args.id] = { ...args, status: 'open', createdAtMs: Date.now(), updatedAtMs: Date.now() };
      } else if (cmd === 'acceptProposal') {
        proposals[args.id] = { ...proposals[args.id], status: 'accepted' };
        appRevision += 1;
      } else if (cmd === 'rejectProposal') {
        proposals[args.id] = { ...proposals[args.id], status: 'rejected' };
      }
      return {
        materialized: async () => ({ outcome: 'accepted' }),
      };
    },
    async sync() {},
  };

  return { session, files, published, proposals, getRev: () => appRevision };
}

test('studioTools exports and validates VFS, presence, and proposal tools', async () => {
  assert.equal(studioTools.length, 7);
  for (const name of [
    'page_vfs_read', 'page_vfs_tree', 'page_vfs_write',
    'page_presence_announce', 'page_proposal_create', 'page_proposal_list', 'page_proposal_decide',
  ]) {
    assert.ok(isStudioTool(name), `expected ${name} to be registered`);
  }

  const { session, files, published } = makeStudioFixture();

  const tree = await runStudioTool(session, 'page_vfs_tree', { path: '/shared' });
  assert.ok(tree.entries.some(e => e.path === '/shared/app/page.tsx'));

  const read = await runStudioTool(session, 'page_vfs_read', { path: '/shared/app/page.tsx' });
  assert.match(read.text, /const title: string = "v1"/);

  // Write previews by default and requires operationId for live writes
  const previewWrite = await runStudioTool(session, 'page_vfs_write', { path: '/shared/tmp.txt', text: 'preview' });
  assert.equal(previewWrite.preview, true);
  assert.equal(files.has('/shared/tmp.txt'), false);

  await assert.rejects(
    runStudioTool(session, 'page_vfs_write', { path: '/shared/tmp.txt', text: 'live', preview: false }),
    { code: 'invalid_arguments' },
  );

  const liveWrite = await runStudioTool(session, 'page_vfs_write', {
    path: '/shared/tmp.txt', text: 'live-ok', preview: false, operationId: 'op.vfs.1',
  });
  assert.equal(liveWrite.preview, false);
  assert.equal(files.get('/shared/tmp.txt'), 'live-ok');

  // What the agent is doing goes into its device's presence, with zero log writes
  const pres = await runStudioTool(session, 'page_presence_announce', {
    phase: 'editing', label: 'Claude Code', summary: 'Updating widget', targetPath: '/shared/app/page.tsx',
  });
  assert.equal(pres.sent, true);
  assert.equal(pres.durable, false);
  // Both sections coalesce into one signed state
  assert.deepEqual(published, [{
    activity: { phase: 'editing', path: '/shared/app/page.tsx', summary: 'Updating widget' },
    who: { label: 'Claude Code', kind: 'agent' },
  }]);
});

test('page_proposal_create stages files, emits diff & presence, and page_proposal_decide promotes to live', async () => {
  const { session, files, published, proposals, getRev } = makeStudioFixture();
  const nextSource = 'const title: string = "v2 from MCP";\ndocument.getElementById("app").textContent = title;\n';

  const created = await runStudioTool(session, 'page_proposal_create', {
    title: 'Upgrade widget via MCP',
    targetPath: '/shared/app/page.tsx',
    content: nextSource,
    actorLabel: 'Antigravity MCP',
  });

  assert.match(created.proposalId, /^prop-/);
  assert.equal(created.targetPath, '/shared/app/page.tsx');
  assert.match(created.diff, /-const title: string = "v1";/);
  assert.match(created.diff, /\+const title: string = "v2 from MCP";/);
  assert.equal(files.get(`${created.stagingDir}/page.tsx`), nextSource);
  assert.ok(files.has(`${created.stagingDir}/diff.patch`));
  assert.equal(proposals[created.proposalId].status, 'open');
  // Original file must remain untouched until Accept!
  assert.match(files.get('/shared/app/page.tsx'), /"v1"/);
  for (const phase of ['editing', 'compiling', 'ready']) assert.ok(published.some(state => state.activity.phase === phase), phase);

  const listed = await runStudioTool(session, 'page_proposal_list', {});
  assert.equal(listed.appRevision, 1);
  assert.equal(listed.proposals.length, 1);

  const accepted = await runStudioTool(session, 'page_proposal_decide', {
    proposalId: created.proposalId,
    decision: 'accept',
    actorLabel: 'Antigravity MCP',
  });
  assert.equal(accepted.decision, 'accept');
  assert.equal(accepted.appRevision, 2);
  assert.equal(getRev(), 2);
  assert.equal(files.get('/shared/app/page.tsx'), nextSource);
});

test('page_proposal_decide promotes the staged target, not a sibling with the same file name', async () => {
  const { session, files } = makeStudioFixture();
  files.set('/shared/app/src/page.tsx', 'export const nested = "v1";\n');
  const nextNested = 'export const nested = "v2";\n';
  const created = await runStudioTool(session, 'page_proposal_create', {
    title: 'Edit the nested page',
    appDir: '/shared/app',
    targetPath: '/shared/app/src/page.tsx',
    content: nextNested,
  });
  // The staging tree mirrors appDir: the edit sits under src/, beside the untouched root page.tsx
  assert.equal(created.stagedPath, `${created.stagingDir}/src/page.tsx`);
  assert.equal(files.get(created.stagedPath), nextNested);
  assert.match(files.get(`${created.stagingDir}/page.tsx`), /"v1"/);

  await runStudioTool(session, 'page_proposal_decide', { proposalId: created.proposalId, decision: 'accept' });
  assert.equal(files.get('/shared/app/src/page.tsx'), nextNested);
  assert.match(files.get('/shared/app/page.tsx'), /"v1"/);
});

test('MCP stdio server lists and dispatches studio tools over JSON-RPC', async () => {
  const { session } = makeStudioFixture();
  const pages = {
    async list() { return [{ slug: 'desktop', id: 'pg_1' }]; },
    async open() { return { session }; },
  };
  const listed = await handleStdioMcpMessage(pages, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = listed.result.tools.map(t => t.name);
  assert.ok(names.includes('page_proposal_create'));
  assert.ok(names.includes('page_vfs_read'));
  assert.ok(names.includes('page_presence_announce'));

  const res = await handleStdioMcpMessage(pages, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'page_vfs_read', arguments: { page: 'desktop', path: '/shared/app/tendril.json' } },
  });
  assert.equal(res.result.isError, undefined);
  const parsed = JSON.parse(res.result.content[0].text);
  assert.equal(parsed.page, 'desktop');
  assert.match(parsed.text, /"entry":"page\.tsx"/);
});

test('studioTools reads, lists, and writes against a real chronolog/vfs reducer', async () => {
  const { createLog, createLogIdentity, LogApplicationSession, LogService } = await import('@chronolog/peer-session');
  const { MemoryBytesStore, seedStandardModules } = await import('@chronolog/peer-session/kernel');

  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const creator = createLogIdentity({ accountId: 'studio-real-vfs' });
  const genesis = await createLog(host, {
    creator,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs'], order: 'arrival' }],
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
