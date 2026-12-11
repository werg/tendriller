import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isStudioTool, runStudioTool, studioTools } from '../lib/studio-tools.mjs';
import { handleStdioMcpMessage } from '../lib/mcp-stdio.mjs';

function makeStudioFixture() {
  const files = new Map([
    ['/shared/app/index.html', '<!doctype html><html><body><div id="app"></div><script type="module" src="./page.mjs"></script></body></html>'],
    ['/shared/app/page.tsx', 'const title: string = "v1";\ndocument.getElementById("app").textContent = title;\n'],
    ['/shared/app/tendril.json', '{"entry":"page.tsx","html":"index.html"}'],
  ]);
  const dirs = new Set(['/', '/shared', '/shared/app']);
  const signals = [];
  const proposals = {};
  let appRevision = 1;

  const listDir = dir => {
    const prefix = dir === '/' ? '/' : `${dir}/`;
    const seen = new Map();
    for (const d of dirs) {
      if (!d.startsWith(prefix) || d === dir) continue;
      const name = d.slice(prefix.length).split('/')[0];
      if (name && !seen.has(name)) seen.set(name, { name, type: 'dir' });
    }
    for (const [p, text] of files) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      if (!rest.includes('/')) {
        seen.set(rest, { name: rest, type: 'file', size: Buffer.byteLength(text) });
      } else {
        const sub = rest.split('/')[0];
        if (!seen.has(sub)) seen.set(sub, { name: sub, type: 'dir' });
      }
    }
    return { entries: [...seen.values()] };
  };

  const session = {
    identity: { publicKey: 'ab'.repeat(32) },
    signals: {
      async send(topic, payload, opts) {
        signals.push({ topic, payload, opts });
      },
    },
    async query(topic, req) {
      if (topic === 'vfs') {
        const q = req?.query;
        const p = req?.arguments?.path;
        if (q === 'stat') {
          if (files.has(p)) return { path: p, type: 'file', size: Buffer.byteLength(files.get(p)) };
          if (dirs.has(p)) return { path: p, type: 'dir' };
          return null;
        }
        if (q === 'readFile') {
          return files.has(p) ? { path: p, text: files.get(p) } : null;
        }
        if (q === 'ls' || q === 'readdir') {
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

  return { session, files, signals, proposals, getRev: () => appRevision };
}

test('studioTools exports and validates VFS, presence, and proposal tools', async () => {
  assert.equal(studioTools.length, 7);
  for (const name of [
    'page_vfs_read', 'page_vfs_tree', 'page_vfs_write',
    'page_presence_announce', 'page_proposal_create', 'page_proposal_list', 'page_proposal_decide',
  ]) {
    assert.ok(isStudioTool(name), `expected ${name} to be registered`);
  }

  const { session, files, signals } = makeStudioFixture();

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

  // Presence broadcasts over session.signals with zero log writes
  const pres = await runStudioTool(session, 'page_presence_announce', {
    phase: 'editing', label: 'Claude Code', summary: 'Updating widget', targetPath: '/shared/app/page.tsx',
  });
  assert.equal(pres.sent, true);
  assert.equal(pres.durable, false);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].topic, 'os-presence');
  assert.equal(signals[0].payload.format, 'os.presence/v1');
  assert.equal(signals[0].payload.kind, 'agent');
  assert.equal(signals[0].payload.label, 'Claude Code');
});

test('page_proposal_create stages files, emits diff & presence, and page_proposal_decide promotes to live', async () => {
  const { session, files, signals, proposals, getRev } = makeStudioFixture();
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
  assert.ok(signals.some(s => s.payload.phase === 'editing'));
  assert.ok(signals.some(s => s.payload.phase === 'compiling'));
  assert.ok(signals.some(s => s.payload.phase === 'ready'));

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
