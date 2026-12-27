import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { rmSync } from 'node:fs';
import {
  editVfsFile,
  execOsSandbox,
  extractCodeSymbols,
  forkAndTestSandbox,
  notebookSandboxOp,
  desktopDrawExcalidraw,
  pageFsOp,
  runSandboxPageBuild,
  runSourceCheck,
  searchSandboxCode,
} from '../../contract/sandbox-tools.ts';
import type { SandboxSession } from '../../contract/sandbox-tools-types.mjs';
import { readLocalFeedback, stashLocalFeedback } from '../../tools/cli/lib/feedback.ts';
import { ownedTempDir } from './helpers/temp-dir.ts';
import { fake } from './helpers/fake.ts';
import { encodeGitTree, gitObjectSha, SOURCE_TREE_FORMAT } from '../../contract/source.ts';
import { dispatchSandboxMcpTool } from '../../contract/sandbox-mcp.ts';

/** A deliberately partial fake: only what the tool under test calls. */
const partialSession = (value: object): SandboxSession => value as SandboxSession;

/** An accepted write's outcomes: the run, its first update, answers with its result. */
const answered = (updates: unknown[], result: object) =>
  updates.map((_update, i) => ({ outcome: 'accepted', ...(i === 0 ? { result: { result } } : {}) }));

interface MockFile {
  text: string;
  version: number;
}
interface MockProc {
  pid: string;
  status: string;
  waitReason: string;
  step: number;
  incarnation: number;
  checkpointRoot: string;
  ownerKey: string;
  lastInput: string;
  stdout: string;
}
interface MockUpdate {
  topic: string;
  command: string;
  input: { command?: string | { cmd?: string }; arguments?: Record<string, unknown> };
}
interface MockQuery {
  query?: string;
  arguments?: Record<string, unknown>;
}

function makeMockSession() {
  const files = new Map<string, MockFile>([
    ['/work/app.js', { text: 'export function add(a, b) {\n  return a + b\n}\nconst answer = add(40, 2)\n', version: 1 }],
  ]);
  const procs: Record<string, MockProc> = {
    'nb-w1-1': {
      pid: 'nb-w1-1',
      status: 'waiting',
      waitReason: 'stdin',
      step: 2,
      incarnation: 1,
      checkpointRoot: 'cas:sha256-' + 'a'.repeat(64),
      ownerKey: 'peer-a',
      lastInput: 'op-1',
      stdout: '\x1echronolog-kernel/1 ' + JSON.stringify({ type: 'ready', implementation: 'python', python: '3.13' }) + '\n',
    },
  };
  const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
  const makeTarget = (map: Map<string, MockFile>, isBranch = false) => ({
    genesis: { settings: {} },
    authority: { latest: () => ({ registers: { bindings: new Map([['os/dev', {}]]) } }) },
    async readView() { return { topics: ['os/dev', 'vfs', 'procs'], query: async () => null, release() {} }; },
    async query(topic: string, q?: MockQuery): Promise<unknown> {
      if (topic === 'os/dev' && q?.query === 'describe') return { format: 'chronolog-tool/v1', topic: 'os/dev' };
      if (topic === 'os/dev' && q?.query === 'result') return { result: { exitCode: 0, stdout: 'ran-ok\n', stderr: '' } };
      if (topic === 'procs' && q?.query === 'get') return procs[String(q.arguments?.pid)] ?? null;
      if (topic === 'procs' && q?.query === 'tree') return { procs };
      if (topic === 'vfs' && q) {
        if (q.query === 'stat') {
          const p = String(q.arguments?.path);
          if (map.has(p)) {
            const f = map.get(p)!;
            return { kind: 'file', size: Buffer.byteLength(f.text), version: f.version, contentHash: `${f.version}:${f.text.length}` };
          }
          if (p === '/' || [...map.keys()].some(k => k.startsWith(p + '/'))) return { kind: 'dir' };
          return null;
        }
        if (q.query === 'readRange') {
          const f = map.get(String(q.arguments?.path));
          return f ? { base64: b64(f.text) } : null;
        }
        if (q.query === 'readdir') {
          const argPath = String(q.arguments?.path);
          const dir = argPath === '/' ? '' : argPath;
          const seen = new Map<string, { name: string; path: string; kind: string }>();
          for (const k of map.keys()) {
            if (!k.startsWith(dir + '/')) continue;
            const [seg, ...below] = k.slice(dir.length + 1).split('/');
            if (seg) seen.set(seg, { name: seg, path: dir + '/' + seg, kind: below.length ? 'dir' : 'file' });
          }
          return { entries: [...seen.keys()].sort().map(name => seen.get(name)!) };
        }
      }
      return null;
    },
    async simulate({ updates }: { updates: MockUpdate[] }) {
      const cmdObj = updates[0]?.input?.command;
      const cmd = typeof cmdObj === 'object' && cmdObj !== null ? (cmdObj.cmd ?? '') : '';
      if (cmd.startsWith('echo readonly')) {
        return { outcomes: answered(updates, { exitCode: 0, stdout: 'readonly\n', stderr: '' }), states: { 'os/dev': {} } };
      }
      if (cmd.startsWith('rg ')) {
        return { outcomes: answered(updates, { exitCode: 0, stdout: '/mnt/work/app.js:1:export function add(a, b) {\n', stderr: '' }), states: { 'os/dev': {} } };
      }
      return { outcomes: answered(updates, { exitCode: 0, stdout: 'wrote\n', stderr: '' }), states: { 'os/dev': { driveOutput: { commands: [{}] } } } };
    },
    async submit({ updates }: { updates: MockUpdate[] }) {
      // What changes nothing, the log answers without writing it
      const ran = updates[0]?.input?.command;
      if (!isBranch && typeof ran === 'object' && ran.cmd?.startsWith('echo readonly')) {
        return { stored: false, outcomes: answered(updates, { exitCode: 0, stdout: 'readonly\n', stderr: '' }) };
      }
      for (const u of updates) {
        if (u.topic === 'vfs' && u.command === 'writeFile') {
          const { path, base64, expectedVersion } = u.input.arguments as { path: string; base64: string; expectedVersion?: number };
          const cur = map.get(path);
          if (expectedVersion !== undefined && cur && cur.version !== expectedVersion) {
            return isBranch
              ? { accepted: false, outcomes: [{ outcome: 'rejected', reason: 'vfs:version_conflict' }] }
              : { materialized: async () => ({ outcome: 'rejected', rejectionCode: 'vfs:version_conflict' }) };
          }
          map.set(path, { text: Buffer.from(base64, 'base64').toString('utf8'), version: (cur?.version ?? 0) + 1 });
        } else if (u.topic === 'procs' && u.command === 'deliver') {
          const { pid, data } = u.input.arguments as { pid: string; data: string };
          const req = JSON.parse(data) as { id: string; cell: string };
          const p = procs[pid];
          p.step += 1;
          p.stdout += '\x1echronolog-kernel/1 ' + JSON.stringify({
            type: 'execute_reply',
            id: req.id,
            cell: req.cell,
            status: 'ok',
            execution_count: 1,
            outputs: [{ output_type: 'stream', name: 'stdout', text: '42\n' }],
          }) + '\n';
        } else if (u.topic === 'procs' && u.command === 'step') {
          const p = procs[String(u.input.arguments?.pid)];
          p.step += 1;
          p.status = 'waiting';
          p.waitReason = 'stdin';
        } else if (u.topic === 'procs' && u.command === 'fork') {
          const p = procs[String(u.input.arguments?.pid)];
          const childPid = String(u.input.arguments?.childPid);
          procs[childPid] = { ...p, pid: childPid };
        }
      }
      const cmdObj = updates[0]?.input?.command;
      const cmd = typeof cmdObj === 'object' && cmdObj !== null ? (cmdObj.cmd ?? '') : '';
      const stdout = cmd.includes('rg ') ? '/mnt/work/app.js:1:export function add(a, b) {\n' : 'branch-ok\n';
      if (isBranch) {
        return { accepted: true, outcomes: answered(updates, { exitCode: 0, stdout, stderr: '' }), states: { 'os/dev': {} } };
      }
      return { materialized: async () => ({ outcome: 'accepted' }) };
    },
    async sync() {},
    async branch(_options?: unknown) {
      const clone = new Map([...map].map(([k, v]) => [k, { ...v }]));
      return { ...makeTarget(clone, true), async close() {} };
    },
  });
  return { session: partialSession(makeTarget(files, false)), files, procs };
}

test('execOsSandbox, editVfsFile, searchSandboxCode, forkAndTestSandbox, and notebookSandboxOp work cleanly', async () => {
  const { session, files, procs } = makeMockSession();

  // 1. CLI-like OS execution: what only reads is not stored
  const ro = await execOsSandbox(session, { cmd: 'echo readonly' });
  assert.equal(ro.ok, true);
  assert.equal(ro.stored, false);
  assert.equal(ro.stdout, 'readonly\n');

  // 2. Optimistic VFS edit succeeds on unique match and rejects ambiguous/missing
  const edited = await editVfsFile(session, { path: '/mnt/work/app.js', oldText: 'add(40, 2)', newText: 'add(41, 1)' });
  assert.equal(edited.ok, true);
  assert.equal(edited.replacements, 1);
  assert.match(files.get('/work/app.js')!.text, /add\(41, 1\)/);
  await assert.rejects(
    editVfsFile(session, { path: '/mnt/work/app.js', oldText: 'add', newText: 'sum' }),
    (err: Error & { code?: string }) => err.code === 'edit_ambiguous',
  );

  // 3. Code search (rg) and direct symbol outline
  const syms = await searchSandboxCode(session, { symbolsPath: '/mnt/work/app.js' });
  assert.equal(syms.mode, 'symbols');
  assert.deepEqual(syms.symbols!.map(s => [s.kind, s.name, s.line]), [['function', 'add', 1]]);
  assert.equal(extractCodeSymbols('def foo(x):\n  pass\n', 'x.py')[0].name, 'foo');
  const found = await searchSandboxCode(session, { pattern: 'add' });
  assert.equal(found.mode, 'search');
  assert.equal(found.matches![0].line, 1);
  await assert.rejects(
    searchSandboxCode(session, { pattern: 'add', path: '/mnt/../etc' }),
    (err: Error & { code?: string }) => err.code === 'invalid_path',
  );
  assert.equal((await searchSandboxCode(session, { pattern: 'add', path: '/mnt/work' })).path, '/mnt/work');

  // 4. O(1) fork_and_test with proposal save (does not mutate live file)
  const proposed = await forkAndTestSandbox(session, {
    edits: [{ path: '/work/app.js', oldText: 'add(41, 1)', newText: 'add(99, 1)' }],
    cmd: 'echo test-pass',
    proposeTitle: 'Try 100',
  });
  assert.equal(proposed.ok, true);
  assert.equal(proposed.published, false);
  assert.ok(proposed.proposalPath?.startsWith('/shared/proposals/proposal-'));
  assert.match(files.get('/work/app.js')!.text, /add\(41, 1\)/, 'live file untouched when proposing');

  // 5. Collaborative notebook ops: status, run, continue yielded, fork, outputs
  const listed = await notebookSandboxOp(session, { op: 'status' });
  assert.ok('kernels' in listed && listed.kernels);
  assert.equal(listed.kernels.length, 1);
  const ran = await notebookSandboxOp(session, { op: 'run', pid: 'nb-w1-1', cell: 'c1', source: 'print(42)' });
  assert.ok('reply' in ran && ran.reply);
  assert.equal((ran.reply.outputs as { text?: string }[])[0].text, '42\n');
  procs['nb-w1-1'].status = 'yielded';
  const yStatus = await notebookSandboxOp(session, { op: 'status', pid: 'nb-w1-1' });
  assert.ok('canContinue' in yStatus);
  assert.equal(yStatus.canContinue, true);
  const cont = await notebookSandboxOp(session, { op: 'continue', pid: 'nb-w1-1' });
  assert.ok('steps' in cont);
  assert.equal(cont.steps, 1);
  assert.equal(procs['nb-w1-1'].status, 'waiting');
  const forked = await notebookSandboxOp(session, { op: 'fork', pid: 'nb-w1-1', childPid: 'nb-w1-fork' });
  assert.ok('kernel' in forked && forked.kernel);
  assert.equal(forked.kernel.pid, 'nb-w1-fork');
  const outs = await notebookSandboxOp(session, { op: 'outputs', pid: 'nb-w1-1' });
  assert.ok('runs' in outs && outs.runs);
  assert.equal(outs.runs.length, 1);

  // 6. Unified page_fs covers read/write/edit/list/symbols/search/rm
  await pageFsOp(session, { op: 'write', path: '/work/new.js', content: 'export const v = 1\n' });
  assert.equal((await pageFsOp(session, { op: 'read', path: '/work/new.js' })).content, 'export const v = 1\n');
  await pageFsOp(session, { op: 'edit', path: '/work/new.js', oldText: '= 1', newText: '= 2' });
  assert.equal((await pageFsOp(session, { op: 'read', path: '/work/new.js' })).content, 'export const v = 2\n');
  assert.ok((await pageFsOp(session, { op: 'list', path: '/work' })).entries!.some(entry => entry.path === '/work/new.js'));
  assert.equal((await pageFsOp(session, { op: 'symbols', path: '/work/app.js' })).symbols![0].name, 'add');
  assert.equal((await pageFsOp(session, { op: 'search', pattern: 'add' })).matches![0].line, 1);
});

test('agent and CLI feedback stashes locally as NDJSON and supports optional remote forwarding', async () => {
  const dir = ownedTempDir('tendril-fb-');
  try {
    const forwardedBodies: { url: string | URL | Request; auth: string; body: unknown }[] = [];
    const saved = await stashLocalFeedback({
      kind: 'dx',
      severity: 'high',
      title: 'MCP page_os_exec timeout on cold start',
      description: 'First call timed out before image finished warming.',
      tool: 'page_os_exec',
      errorCode: 'timeout',
      repro: 'Run page_os_exec on fresh page',
      tags: ['mcp', 'cold-start'],
    }, {
      surface: 'stdio-mcp',
      dir,
      remoteUrl: 'https://example.tendriller.dev',
      bearerToken: 'tok-test',
      fetchFn: async (url, init) => {
        forwardedBodies.push({
          url,
          auth: (init?.headers as Record<string, string>).Authorization,
          body: JSON.parse(String(init?.body)),
        });
        return new Response(JSON.stringify({ ok: true }), { status: 201 });
      },
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.forwarded, true);
    assert.match(saved.report.id, /^fb_[a-f0-9]{20}$/);
    assert.equal(forwardedBodies[0].url, 'https://example.tendriller.dev/api/feedback');
    assert.equal(forwardedBodies[0].auth, 'Bearer tok-test');

    const listed = readLocalFeedback({ dir, kind: 'dx', severity: 'high' });
    assert.equal(listed.reports.length, 1);
    assert.equal(listed.reports[0].id, saved.report.id);
    assert.equal(listed.reports[0].title, 'MCP page_os_exec timeout on cold start');

    await assert.rejects(
      stashLocalFeedback({ title: 'x', description: 'too short' }, { dir }),
      (err: Error & { code?: string }) => err.code === 'invalid_feedback',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a page build stops when its source files are refused on the drive', async () => {
  const ran: string[] = [];
  const branch = {
    async submit({ updates }: { updates: MockUpdate[] }) {
      ran.push(updates[0].command);
      // The staging writes are refused; anything after them would build the drive's old sources
      return updates[0].command === 'mkdir'
        ? { accepted: false, outcomes: [{ outcome: 'rejected', reason: 'WRITE_DENIED' }] }
        : { accepted: true, outcomes: [], states: {} };
    },
    async query() { return null; },
    async readView() { return { topics: ['vfs', 'os/dev', 'source'], query: async () => null, release() {} }; },
    async close() {},
  };
  const session = { genesis: { settings: {} }, async branch() { return branch; } };
  await assert.rejects(
    runSandboxPageBuild(
      partialSession(session),
      { topic: 'os/dev', pageDir: '/mnt/src', sourceFiles: { 'index.html': '<p>new</p>' } },
      { prepareEntries: async () => fake({}) },
    ),
    (err: Error & { code?: string; reason?: string }) => err.code === 'sandbox_stage_refused' && err.reason === 'WRITE_DENIED',
  );
  assert.deepEqual(ran, ['mkdir'], 'nothing ran after the refused staging');
});

test('an agent drawing adds to a gzipped desktop Excalidraw scene instead of replacing it', async () => {
  const { gzipSync } = await import('node:zlib');
  const scene = { type: 'excalidraw', version: 2, elements: [{ id: 'user-box', type: 'rectangle' }], appState: { viewBackgroundColor: '#fff' }, files: [] };
  const stored = new Map<string, Uint8Array>([['prev', new Uint8Array(gzipSync(JSON.stringify(scene)))]]);
  const head = { id: 'p1', content: 'prev', gzip: true };
  let saved: Record<string, unknown> | null = null;
  const session = {
    genesis: { settings: {} },
    async query() { return { list: [{ id: 'w1', kind: 'gui', appName: 'excalidraw', build: 'b', points: [head] }] }; },
    content: {
      async get(ref: string) { return stored.get(ref) ?? null; },
      async put(bytes: Uint8Array) { stored.set('next', bytes); return 'next'; },
    },
    async submit({ updates }: { updates: MockUpdate[] }) {
      saved = updates[0].input.arguments ?? null;
      return { materialized: async () => ({ outcome: 'accepted' }) };
    },
  };
  const out = await desktopDrawExcalidraw(session, { shapes: [{ type: 'ellipse', id: 'agent-oval' }] });
  assert.equal(out.elementCount, 2);
  const next = JSON.parse(new TextDecoder().decode(stored.get('next'))) as { elements: { id: string }[] };
  assert.deepEqual(next.elements.map(e => e.id), ['user-box', 'agent-oval']);
  assert.equal((saved as Record<string, unknown> | null)?.base, 'p1');
  // A scene it cannot read is refused rather than replaced
  stored.set('prev', new Uint8Array([1, 2, 3]));
  saved = null;
  await assert.rejects(
    desktopDrawExcalidraw(session, { shapes: [{ type: 'ellipse' }] }),
    (err: Error & { code?: string }) => err.code === 'excalidraw_scene_unreadable',
  );
  assert.equal(saved, null);
});

test('a source check runs its tests on the checked commit, and refuses a commit it cannot read', async () => {
  const enc = new TextEncoder();
  const script = enc.encode('exit 0\n');
  const list = `cas:sha256-${'1'.repeat(64)}`;
  const entry = { name: 'test.sh', mode: '100644', sha: gitObjectSha('blob', script) };
  const treeSha = gitObjectSha('tree', encodeGitTree([entry]));
  const row = {
    sha: 'b'.repeat(40),
    parents: [],
    treeSha,
    treeRef: list,
    treeHash: '1'.repeat(64),
    files: 1,
    bytes: script.length,
    raw: Buffer.from(`tree ${treeSha}\nauthor A <a@b> 1 +0000\ncommitter A <a@b> 1 +0000\n\ninit\n`).toString('base64'),
  };
  const blobs = new Map<string, Uint8Array>([['blob-test', script]]);
  const directory = enc.encode(JSON.stringify({ format: SOURCE_TREE_FORMAT, entries: [[entry.name, entry.mode, entry.sha, { hash: 'blob-test' }]] }));
  const branchCalls: string[] = [];
  let liveRuns = 0;
  const branch = {
    async submit({ updates }: { updates: MockUpdate[] }) {
      branchCalls.push(updates.map(u => `${u.topic}:${u.command}`).join(','));
      const run = updates[0].command === 'run';
      return { accepted: true, outcomes: run ? answered(updates, { exitCode: 0, stdout: 'ok', stderr: '' }) : [], states: run ? { 'os/dev': {} } : {} };
    },
    async query() { return null; },
    async readView() { return { topics: ['vfs', 'os/dev', 'source'], query: async () => null, release() {} }; },
    async close() {},
  };
  const session = {
    genesis: { settings: {} },
    async query(topic: string, req: { kind?: string }) {
      if (topic !== 'source') return null;
      if (req.kind === 'summary') return { defaultBranch: 'main', head: 'a'.repeat(40) };
      if (req.kind === 'resolve') return { sha: 'b'.repeat(40) };
      if (req.kind === 'commits') return { commits: [row] };
      return null;
    },
    content: { async get(ref: { hash: string }) { return blobs.get(ref.hash) ?? null; } },
    extensions: { async call(name: string) { return name === 'source.tree' ? directory : { bound: true }; } },
    async branch() { return branch; },
    async submit() { liveRuns += 1; return { materialized: async () => ({ outcome: 'accepted' }) }; },
  };
  const checked = await runSourceCheck(partialSession(session), { ref: 'feature', topic: 'os/dev', cmd: 'sh /mnt/src/test.sh', build: false, lint: false });
  assert.equal(checked.ok, true);
  assert.equal(checked.commitSha, 'b'.repeat(40));
  assert.deepEqual(branchCalls, ['vfs:mkdir,vfs:writeFile', 'os/dev:run'], 'the tests ran on the branch that holds the staged commit');
  assert.equal(liveRuns, 0);
  // A file of the commit that cannot be read refuses the check instead of checking the drive
  blobs.delete('blob-test');
  await assert.rejects(
    runSourceCheck(partialSession(session), { ref: 'feature', topic: 'os/dev', cmd: 'true', build: false, lint: false }),
    (err: Error & { code?: string }) => err.code === 'source_ref_unreadable',
  );
});

test('fork-and-test publishes the agent change, merges a concurrent text edit, and refuses an overlapping one', async () => {
  const forkWith = async (liveChange: ((files: Map<string, MockFile>) => void) | null, newText: string) => {
    const { session, files } = makeMockSession();
    files.set('/work/m.txt', { text: 'line1\nline2\nline3\nline4\nline5\n', version: 1 });
    const branch = session.branch.bind(session);
    let forks = 0;
    // The page changes after the fork's base and working branches are taken
    session.branch = async () => {
      const b = await branch();
      if (++forks === 2 && liveChange) liveChange(files);
      return b;
    };
    const out = await forkAndTestSandbox(session, { edits: [{ path: '/work/m.txt', oldText: 'line1\n', newText }], publishOnPass: true });
    return { out, files };
  };
  // Nothing changed on the page: the agent's version is written, and only the file it changed
  const clean = await forkWith(null, 'LINE1\n');
  assert.equal(clean.out.published, true);
  assert.equal(clean.files.get('/work/m.txt')!.text, 'LINE1\nline2\nline3\nline4\nline5\n');
  assert.equal(clean.files.get('/work/app.js')!.version, 1, 'a file the agent did not change is never written');
  assert.deepEqual(clean.out.diff, [{ path: '/work/m.txt', change: 'modified', size: 30 }]);

  // Someone changed another line meanwhile: a three-way merge keeps both
  const mergedRun = await forkWith(files => { files.set('/work/m.txt', { text: 'line1\nline2\nline3\nline4\nLINE5\n', version: 2 }); }, 'LINE1\n');
  assert.equal(mergedRun.out.published, true);
  assert.deepEqual(mergedRun.out.merged, ['/work/m.txt']);
  assert.equal(mergedRun.files.get('/work/m.txt')!.text, 'LINE1\nline2\nline3\nline4\nLINE5\n');

  // Someone changed the same line: nothing is written and the agent is told which file to rebase
  const conflicted = await forkWith(files => { files.set('/work/m.txt', { text: 'other1\nline2\nline3\nline4\nline5\n', version: 2 }); }, 'LINE1\n');
  assert.equal(conflicted.out.published, false);
  assert.deepEqual(conflicted.out.conflicts!.map(c => c.path), ['/work/m.txt']);
  assert.match(conflicted.out.conflictMessage ?? '', /\/work\/m\.txt/);
  assert.equal(conflicted.files.get('/work/m.txt')!.text, 'other1\nline2\nline3\nline4\nline5\n');
});

test('page_fs writes to /src compare and swap on the hash the read returned', async () => {
  const hex = (text: string) => createHash('sha256').update(text).digest('hex');
  const fsFiles = new Map<string, string>([['/src/app.js', 'let a = 1\n']]);
  const results = new Map<string, { exitCode: number; stdout: string; stderr: string }>();
  // A tiny guest: `sha256sum p; cat p` reads, `[guard] cat > p` writes from stdin
  const runGuest = ({ cmd, stdin }: { cmd: string; stdin: string }) => {
    const path = (/cat '([^']+)'$/u.exec(cmd)?.[1] ?? /cat > '([^']+)'$/u.exec(cmd)?.[1])!;
    if (cmd.startsWith('sha256sum')) {
      const text = fsFiles.get(path);
      return text === undefined
        ? { exitCode: 1, stdout: '', stderr: 'no such file' }
        : { exitCode: 0, stdout: `${hex(text)}  ${path}\n${text}`, stderr: '' };
    }
    const guard = /^if \[ "\$\(sha256sum '[^']+' 2>\/dev\/null\)" != '([0-9a-f]{64})  [^']+' \]/u.exec(cmd);
    if (/^if \[ -e /u.test(cmd) && fsFiles.has(path)) return { exitCode: 75, stdout: '', stderr: 'exists already' };
    if (guard && guard[1] !== hex(fsFiles.get(path) ?? '')) return { exitCode: 75, stdout: '', stderr: 'changed' };
    fsFiles.set(path, stdin);
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const session = {
    genesis: { settings: {} },
    authority: { latest: () => ({ registers: { bindings: new Map([['os/dev', {}]]) } }) },
    async readView() { return { topics: ['os/dev'], query: async () => null, release() {} }; },
    async query(topic: string, q?: { query?: string; operationId?: string }) {
      if (topic === 'os/dev' && q?.query === 'describe') return { format: 'chronolog-tool/v1', topic: 'os/dev' };
      if (topic === 'os/dev' && q?.query === 'result') return { result: results.get(q.operationId!) };
      return null;
    },
    async simulate({ updates }: { updates: MockUpdate[] }) {
      return { outcomes: answered(updates, runGuest(updates[0].input.command as { cmd: string; stdin: string })), states: { 'os/dev': {} } };
    },
    async submit({ operationId, updates }: { operationId: string; updates: MockUpdate[] }) {
      results.set(operationId, runGuest(updates[0].input.command as { cmd: string; stdin: string }));
      return { materialized: async () => ({ outcome: 'accepted' }) };
    },
  };
  const read = await pageFsOp(partialSession(session), { op: 'read', path: '/src/app.js' });
  assert.equal(read.content, 'let a = 1\n');
  assert.equal(read.version, hex('let a = 1\n'));
  // Someone else writes the file between this read and the write: the write is refused
  fsFiles.set('/src/app.js', 'let a = 2\n');
  await assert.rejects(
    pageFsOp(partialSession(session), { op: 'write', path: '/src/app.js', content: 'let a = 3\n', expectedVersion: read.version }),
    (err: Error & { code?: string }) => err.code === 'write_conflict',
  );
  assert.equal(fsFiles.get('/src/app.js'), 'let a = 2\n');
  // null: only where there is no file yet
  await assert.rejects(
    pageFsOp(partialSession(session), { op: 'write', path: '/src/app.js', content: 'mine\n', expectedVersion: null }),
    (err: Error & { code?: string }) => err.code === 'write_conflict',
  );
  assert.equal(fsFiles.get('/src/app.js'), 'let a = 2\n');
  await pageFsOp(partialSession(session), { op: 'write', path: '/src/new.js', content: 'mine\n', expectedVersion: null });
  assert.equal(fsFiles.get('/src/new.js'), 'mine\n');
  // edit reads and passes the version itself
  const edited = await pageFsOp(partialSession(session), { op: 'edit', path: '/src/app.js', oldText: '2', newText: '4' });
  assert.equal(edited.op, 'edit');
  assert.equal(fsFiles.get('/src/app.js'), 'let a = 4\n');
});

test('page_fs_write writes a file with expectedVersion null only where there is none', async () => {
  const { session, files } = makeMockSession();
  const write = (content: string) => dispatchSandboxMcpTool(session, 'page_fs_write', { op: 'write', path: '/shared/once.txt', content, expectedVersion: null });
  await write('first\n');
  await assert.rejects(write('second\n'), (err: Error & { code?: string }) => err.code === 'vfs:version_conflict');
  assert.equal(files.get('/shared/once.txt')?.text, 'first\n');
});
