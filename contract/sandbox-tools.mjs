/**
 * Portable `chronolog-tool/v1` discovery, invocation, and on-sandbox page build helpers shared
 * across hosted Cloud MCP (`server/src/mcp-participant.ts`), local stdio MCP, CLI, and browsers.
 *
 * Zero `@chronolog/*` or `node:*` imports — operates purely against the session contract.
 */

export const CHRONOLOG_TOOL_FORMAT = 'chronolog-tool/v1';
export const SANDBOX_BUILD_PROTOCOL = 'tendriller-page-build/v3-wasm';
export const DEFAULT_SDK_IMPORTMAP_PATH = '/pkg/tendriller-sdk/lib/importmap.json';

const PUBLICATION_TYPES = Object.freeze({
  html: 'text/html; charset=utf-8',
  mjs: 'text/javascript',
  js: 'text/javascript',
  json: 'application/json',
  wasm: 'application/wasm',
  css: 'text/css',
  png: 'image/png',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  txt: 'text/plain; charset=utf-8',
});

export const publicationMediaType = path => PUBLICATION_TYPES[String(path).split('.').at(-1)] ?? 'application/octet-stream';

export function decodeBase64Bytes(b64) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(b64);
  if (typeof Buffer === 'function') return new Uint8Array(Buffer.from(b64, 'base64'));
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function encodeBase64Bytes(bytes) {
  if (typeof Buffer === 'function') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function toVfsPath(osPath) {
  const norm = String(osPath).replace(/\/+/gu, '/').replace(/\/$/u, '') || '/';
  if (norm === '/mnt') return '/';
  if (norm.startsWith('/mnt/')) return norm.slice(4);
  return norm.startsWith('/') ? norm : `/${norm}`;
}

export function shellQuote(arg) {
  return `'${String(arg).replace(/'/gu, `'\\''`)}'`;
}

/** Discover every bound topic on `session` that exposes `chronolog-tool/v1`. */
export async function discoverLogTools(session) {
  const bindings = session.session?.authority?.latest()?.registers?.bindings
    ?? session.authority?.latest()?.registers?.bindings
    ?? null;
  const topics = [];
  if (bindings && typeof bindings.entries === 'function') {
    for (const [topic, binding] of bindings.entries()) {
      topics.push({ topic, domain: binding?.domain ?? null });
    }
  } else if (Array.isArray(session.genesis?.domains)) {
    for (const d of session.genesis.domains) {
      for (const t of d.topics ?? []) topics.push({ topic: t, domain: d.domain });
    }
  }

  const candidateTopics = topics.filter(({ topic }) => !topic.startsWith('$'));
  const described = await Promise.all(candidateTopics.map(async ({ topic, domain }) => {
    let desc = null;
    try {
      const a = await session.query(topic, { query: 'describe' });
      if (a && typeof a === 'object' && a.format === CHRONOLOG_TOOL_FORMAT) desc = a;
    } catch {}
    if (desc === null) {
      try {
        const b = await session.query(topic, { query: 'describe', arguments: {} });
        if (b && typeof b === 'object' && b.format === CHRONOLOG_TOOL_FORMAT) desc = b;
      } catch {}
    }
    if (desc === null) return null;
    return {
      topic,
      domain: domain ?? (topic.startsWith('os/') || topic.startsWith('vm/') || topic.startsWith('proc') ? 'os' : null),
      ...desc,
    };
  }));
  return described.filter(Boolean);
}

/**
 * Invoke any `chronolog-tool/v1` topic (`os/<name>`, `procs`, `proc/<id>`, `vm/<name>`).
 * Defaults to `preview: true` on an isolated ephemeral `session.branch({ domain })`.
 */
export async function invokeLogTool(session, {
  topic,
  domain = 'os',
  command = 'run',
  cmd = undefined,
  argv = undefined,
  cwd = undefined,
  stdin = undefined,
  input = undefined,
  writes = [],
  drive = 'vfs',
  preview = true,
  ephemeral = 'auto',
  attest = undefined,
} = {}) {
  const isOs = topic.startsWith('os/');
  const isVm = topic.startsWith('vm/');
  const isOsOrVm = isOs || isVm;
  const isProcTree = !isOsOrVm && (command === 'spawn' || command === 'step' || command === 'deliver' || command === 'signal' || command === 'fork');
  const opId = `tool.${globalThis.crypto.randomUUID()}`;

  let payload;
  if (isOsOrVm && command === 'run' && input === undefined) {
    payload = {
      command: {
        ...(Array.isArray(argv) ? { argv: argv.map(String) } : { cmd: String(cmd ?? '') }),
        ...(typeof cwd === 'string' ? { cwd } : {}),
        ...(typeof stdin === 'string' ? { stdin } : {}),
      },
      ...(writes.length > 0 ? { writes } : {}),
    };
  } else if (isProcTree && input !== undefined && input.command === undefined) {
    payload = { command, arguments: input };
  } else {
    payload = input ?? {};
  }

  const updates = [
    { topic, command, input: payload },
    ...(isOsOrVm && command === 'run'
      ? [drive, ...writes].filter(Boolean).map(t => ({
          topic: t,
          command: 'applyFrom',
          input: { command: 'applyFrom', arguments: { topic } },
        }))
      : []),
  ];

  if (preview) {
    const branch = await session.branch({ domain });
    try {
      const res = await branch.submit({ operationId: opId, updates });
      const topicState = res.states?.[topic] ?? await branch.query(topic, null).catch(() => null);
      const latestResult = Array.isArray(topicState?.results)
        ? topicState.results[topicState.results.length - 1]?.result ?? null
        : null;
      return {
        preview: true,
        ephemeral: true,
        accepted: res.accepted,
        topic,
        operationId: opId,
        result: latestResult,
        state: isOsOrVm ? undefined : topicState,
        outcomes: res.outcomes,
      };
    } finally {
      await branch.close();
    }
  }

  if (isOs && command === 'run' && (ephemeral === 'auto' || ephemeral === 'always') && typeof session.simulate === 'function') {
    const sim = await session.simulate({ updates });
    const topicState = sim.states?.[topic];
    const allAccepted = Array.isArray(sim.outcomes) && sim.outcomes.length > 0 && sim.outcomes.every(o => o.outcome === 'accepted');
    const modified = allAccepted && (
      (Array.isArray(topicState?.driveOutput?.commands) && topicState.driveOutput.commands.length > 0) ||
      (topicState?.staged?.topics && Object.keys(topicState.staged.topics).length > 0)
    );
    if (ephemeral === 'always' || !modified) {
      const latestResult = Array.isArray(topicState?.results)
        ? topicState.results[topicState.results.length - 1]?.result ?? null
        : null;
      return {
        preview: false,
        ephemeral: true,
        modified: false,
        accepted: allAccepted,
        rejectionCode: allAccepted ? null : (
          sim.outcomes?.find(o => o.outcome !== 'accepted' && o.reason !== 'ATOMIC_FACT_ROLLED_BACK' && o.reason !== 'ATOMIC_FACT_SKIPPED_AFTER_FAILURE')?.reason
          ?? sim.outcomes?.find(o => o.outcome !== 'accepted')?.reason
          ?? 'refused'
        ),
        topic,
        operationId: opId,
        result: allAccepted ? latestResult : null,
      };
    }
  }

  const effectiveAttest = attest ?? (isVm ? 'deferred' : true);
  const op = await session.submit({ domain, operationId: opId, attest: effectiveAttest, updates });
  let done;
  if (effectiveAttest === 'deferred') {
    // A deferred intent folds here once the service has it back: that fold answers, not finality
    // (chronolog-os machines.mjs does the same)
    if (typeof session.sync === 'function') await session.sync();
    done = await op.materialized();
  } else {
    done = await op.materialized();
    if (typeof session.sync === 'function') await session.sync();
  }
  let result = null;
  if (isOsOrVm && command === 'run') {
    const found = await session.query(topic, { query: 'result', operationId: opId }).catch(() => null);
    result = found?.result ?? null;
  }
  return {
    preview: false,
    ephemeral: false,
    modified: true,
    accepted: done.outcome === 'accepted',
    rejectionCode: done.rejectionCode ?? null,
    topic,
    operationId: opId,
    result,
  };
}

async function resolveOsTopic(session, topic) {
  if (typeof topic === 'string' && topic.trim()) return topic.trim();
  const tools = await discoverLogTools(session);
  const osTool = tools.find(t => typeof t.topic === 'string' && t.topic.startsWith('os/'));
  if (!osTool) {
    throw Object.assign(new Error('No os/<name> Wasm OS topic is bound on this page.'), { code: 'os_topic_missing' });
  }
  return osTool.topic;
}

async function execOsCmd(target, { topic, domain, drive, cmd, isBranch }) {
  const opId = `build.${globalThis.crypto.randomUUID()}`;
  const updates = [
    { topic, command: 'run', input: { command: { cmd } } },
    ...(drive ? [{ topic: drive, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } }] : []),
  ];
  if (isBranch) {
    const res = await target.submit({ operationId: opId, updates });
    const topicState = res.states?.[topic] ?? await target.query(topic, null).catch(() => null);
    const result = Array.isArray(topicState?.results) ? topicState.results[topicState.results.length - 1]?.result ?? null : null;
    return { accepted: res.accepted, result };
  }
  const op = await target.submit({ domain, operationId: opId, attest: true, updates });
  const done = await op.materialized();
  if (typeof target.sync === 'function') await target.sync();
  const found = await target.query(topic, { query: 'result', operationId: opId }).catch(() => null);
  return { accepted: done.outcome === 'accepted', result: found?.result ?? null };
}

async function stageSourceFiles(target, { domain, drive, pageDir, sourceFiles, isBranch }) {
  const baseVfs = toVfsPath(pageDir);
  const dirs = new Set();
  const updates = [];
  const addParents = vfsPath => {
    const parts = vfsPath.split('/').filter(Boolean);
    for (let i = 1; i < parts.length; i++) {
      const dir = '/' + parts.slice(0, i).join('/');
      if (!dirs.has(dir)) {
        dirs.add(dir);
        updates.push({ topic: drive, command: 'mkdir', input: { command: 'mkdir', arguments: { path: dir, parents: true } } });
      }
    }
  };
  if (baseVfs !== '/') {
    dirs.add(baseVfs);
    updates.push({ topic: drive, command: 'mkdir', input: { command: 'mkdir', arguments: { path: baseVfs, parents: true } } });
  }
  for (const [rel, content] of Object.entries(sourceFiles)) {
    const cleanRel = String(rel).replace(/^\/+/u, '');
    const fullVfs = baseVfs === '/' ? `/${cleanRel}` : `${baseVfs}/${cleanRel}`;
    addParents(fullVfs);
    const args = content instanceof Uint8Array
      ? { path: fullVfs, base64: encodeBase64Bytes(content), parents: true }
      : { path: fullVfs, text: String(content), parents: true };
    updates.push({ topic: drive, command: 'writeFile', input: { command: 'writeFile', arguments: args } });
  }
  if (updates.length === 0) return;
  const opId = `stage.${globalThis.crypto.randomUUID()}`;
  if (isBranch) {
    await target.submit({ operationId: opId, updates });
  } else {
    const op = await target.submit({ domain, operationId: opId, attest: true, updates });
    await op.materialized();
    if (typeof target.sync === 'function') await target.sync();
  }
}

export async function inspectPageAstOnSandbox(session, { topic = undefined, domain = 'os', path }) {
  if (typeof path !== 'string' || !path.trim()) {
    throw Object.assign(new Error('inspectPageAst requires a VFS path (e.g. /mnt/page.tsx).'), { code: 'invalid_arguments' });
  }
  const osTopic = await resolveOsTopic(session, topic);
  const run = await invokeLogTool(session, {
    topic: osTopic,
    domain,
    cmd: `tendril-build ast ${shellQuote(path)}`,
    preview: true,
  });
  if (!run.accepted || run.result?.exitCode !== 0) {
    return { ok: false, topic: osTopic, path, exitCode: run.result?.exitCode ?? 1, stderr: run.result?.stderr ?? '' };
  }
  return { ok: true, topic: osTopic, path, ast: JSON.parse(run.result.stdout) };
}

/**
 * Core portable on-sandbox Tendriller page build runner (`tendriller-page-build/v3-wasm`).
 * `prepareEntries(entries)` builds `{ files, assets, treeRoot, tree, blobs }`.
 */
export async function runSandboxPageBuild(session, {
  topic = undefined,
  domain = 'os',
  drive = 'vfs',
  pageDir = '/mnt',
  outDir = '/mnt/dist',
  importmapPath = DEFAULT_SDK_IMPORTMAP_PATH,
  minify = true,
  lint = true,
  lintOnly = false,
  preview = true,
  sourceFiles = null,
} = {}, { prepareEntries, persistCas = null } = {}) {
  const started = Date.now();
  const osTopic = await resolveOsTopic(session, topic);
  const target = preview ? await session.branch({ domain }) : session;
  try {
    if (sourceFiles && typeof sourceFiles === 'object' && Object.keys(sourceFiles).length > 0) {
      await stageSourceFiles(target, { domain, drive, pageDir, sourceFiles, isBranch: preview });
    }

    let lintResult = null;
    if (lint !== false) {
      const domainVfs = toVfsPath(`${pageDir.replace(/\/+$/u, '')}/domain.mjs`);
      const domainStat = await target.query(drive, { query: 'stat', arguments: { path: domainVfs } }).catch(() => null);
      if (domainStat) {
        const domainOsPath = `${pageDir.replace(/\/+$/u, '')}/domain.mjs`;
        const lintRun = await execOsCmd(target, {
          topic: osTopic,
          domain,
          drive,
          cmd: `tendril-build lint ${shellQuote(domainOsPath)}`,
          isBranch: preview,
        });
        try {
          const rawLint = JSON.parse(lintRun.result?.stdout ?? 'null');
          if (rawLint && typeof rawLint === 'object') {
            const files = Array.isArray(rawLint.files) ? rawLint.files : [];
            const builtins = [...new Set(files.flatMap(f => Array.isArray(f.builtins) ? f.builtins : []))].sort();
            const diagnostics = files.flatMap(f => Array.isArray(f.violations) ? f.violations.map(v => ({ path: f.path, ...v })) : []);
            lintResult = { ...rawLint, builtins, diagnostics };
          }
        } catch {}
        if (!lintRun.accepted || lintRun.result?.exitCode !== 0 || lintResult?.ok === false) {
          return {
            ok: false,
            protocol: SANDBOX_BUILD_PROTOCOL,
            stage: 'lint',
            topic: osTopic,
            pageDir,
            preview,
            buildMs: Date.now() - started,
            lint: lintResult ?? { ok: false, stderr: lintRun.result?.stderr ?? '' },
          };
        }
      }
    }

    if (lintOnly) {
      return {
        ok: true,
        protocol: SANDBOX_BUILD_PROTOCOL,
        stage: 'lint',
        topic: osTopic,
        pageDir,
        preview,
        buildMs: Date.now() - started,
        lint: lintResult ?? { ok: true, diagnostics: [], skipped: 'no domain.mjs' },
      };
    }

    const cmdParts = ['tendril-build', 'page', shellQuote(pageDir), '--out', shellQuote(outDir)];
    if (minify !== false) cmdParts.push('--minify');
    const buildCmd = importmapPath
      ? `if test -f ${shellQuote(importmapPath)}; then ${cmdParts.join(' ')} --importmap ${shellQuote(importmapPath)}; else ${cmdParts.join(' ')}; fi`
      : cmdParts.join(' ');

    const buildRun = await execOsCmd(target, { topic: osTopic, domain, drive, cmd: buildCmd, isBranch: preview });
    if (!buildRun.accepted || buildRun.result?.exitCode !== 0) {
      return {
        ok: false,
        protocol: SANDBOX_BUILD_PROTOCOL,
        stage: 'build',
        topic: osTopic,
        pageDir,
        outDir,
        preview,
        buildMs: Date.now() - started,
        exitCode: buildRun.result?.exitCode ?? 1,
        stderr: buildRun.result?.stderr ?? '',
        stdout: buildRun.result?.stdout ?? '',
        lint: lintResult,
      };
    }

    const report = JSON.parse(buildRun.result.stdout);
    const vfsOutBase = toVfsPath(outDir);
    const relPaths = Object.keys(report.files ?? {}).sort();
    const entries = await Promise.all(relPaths.map(async relPath => {
      const vfsPath = vfsOutBase === '/' ? `/${relPath}` : `${vfsOutBase}/${relPath}`;
      const chunk = await target.query(drive, { query: 'readRange', arguments: { path: vfsPath } });
      if (!chunk || typeof chunk.base64 !== 'string') {
        throw Object.assign(new Error(`Missing built output file in VFS: ${vfsPath}`), { code: 'sandbox_build_output_missing' });
      }
      return { path: relPath, bytes: decodeBase64Bytes(chunk.base64), type: publicationMediaType(relPath) };
    }));

    const pub = await prepareEntries(entries);
    if (typeof persistCas === 'function') await persistCas(pub);

    return {
      ok: true,
      protocol: SANDBOX_BUILD_PROTOCOL,
      topic: osTopic,
      pageDir,
      outDir,
      preview,
      buildMs: Date.now() - started,
      totalBytes: report.totalBytes,
      entry: report.entry ?? 'index.html',
      html: report.html ?? 'index.html',
      treeRoot: pub.treeRoot,
      files: pub.files,
      assets: pub.assets,
      entries,
      report,
      lint: lintResult,
    };
  } finally {
    if (preview && typeof target.close === 'function') await target.close();
  }
}

const UTF8_DECODER = new TextDecoder();
const UTF8_ENCODER = new TextEncoder();
const KERNEL_MARK = '\x1echronolog-kernel/1 ';
const SAFE_PID = /^[A-Za-z0-9._-]{1,64}$/u;

function normalizeSafeVfsPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0') || rawPath.includes('\\')) {
    throw Object.assign(new Error(`Invalid VFS path: ${String(rawPath)}`), { code: 'invalid_path' });
  }
  const vfs = toVfsPath(rawPath.trim());
  const parts = vfs.split('/').filter(Boolean);
  if (parts.some(seg => seg === '..')) {
    throw Object.assign(new Error(`Path traversal not allowed: ${rawPath}`), { code: 'invalid_path' });
  }
  return parts.length ? '/' + parts.join('/') : '/';
}

async function readVfsTextAndStat(target, drive, vfsPath) {
  const st = await target.query(drive, { query: 'stat', arguments: { path: vfsPath } }).catch(() => null);
  if (!st || st.kind !== 'file') return { stat: st, text: null };
  const chunk = await target.query(drive, { query: 'readRange', arguments: { path: vfsPath } }).catch(() => null);
  if (!chunk || typeof chunk.base64 !== 'string') return { stat: st, text: null };
  return { stat: st, text: UTF8_DECODER.decode(decodeBase64Bytes(chunk.base64)) };
}

/**
 * CLI-equivalent shell execution on a page's `os/<name>` Wasm OS topic.
 * Auto-discovers the bound `os/*` topic when `topic` is omitted; non-modifying commands run
 * ephemerally by default (`ephemeral: 'auto'`), while writes commit atomically to the shared drive.
 */
export async function execOsSandbox(session, {
  topic,
  domain = 'os',
  cmd,
  argv,
  cwd,
  stdin,
  preview = false,
  ephemeral = 'auto',
  attest,
  operationId,
} = {}) {
  const osTopic = await resolveOsTopic(session, topic);
  const out = await invokeLogTool(session, {
    topic: osTopic,
    domain,
    command: 'run',
    ...(typeof cmd === 'string' ? { cmd } : {}),
    ...(Array.isArray(argv) ? { argv } : {}),
    ...(typeof cwd === 'string' ? { cwd } : {}),
    ...(typeof stdin === 'string' ? { stdin } : {}),
    preview,
    ephemeral,
    ...(attest !== undefined ? { attest } : {}),
    ...(typeof operationId === 'string' ? { operationId } : {}),
  });
  const res = out.result ?? {};
  const exitCode = Number.isInteger(res.exitCode) ? res.exitCode : (out.accepted ? 0 : 1);
  return {
    ok: Boolean(out.accepted) && exitCode === 0,
    exitCode,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
    stderr: typeof res.stderr === 'string' ? res.stderr : '',
    topic: osTopic,
    preview: out.preview,
    ephemeral: out.ephemeral,
    modified: out.modified ?? false,
    accepted: out.accepted,
    rejectionCode: out.rejectionCode ?? null,
    operationId: out.operationId,
  };
}

/**
 * Exact search-and-replace edit on a shared VFS file with optimistic concurrency (`expectedVersion`).
 * Refuses missing files, unmatched text, ambiguous matches (unless `replaceAll: true`), and stale versions.
 */
export async function editVfsFile(session, {
  path,
  oldText,
  newText,
  replaceAll = false,
  drive = 'vfs',
  domain = 'os',
  operationId,
} = {}) {
  if (typeof oldText !== 'string' || !oldText.length || typeof newText !== 'string') {
    throw Object.assign(new Error('oldText must be a non-empty string and newText a string.'), { code: 'invalid_edit' });
  }
  const vfsPath = normalizeSafeVfsPath(path);
  if (vfsPath === '/') throw Object.assign(new Error('Cannot edit drive root /.'), { code: 'invalid_path' });
  const { stat, text: before } = await readVfsTextAndStat(session, drive, vfsPath);
  if (!stat || stat.kind !== 'file' || before === null) {
    throw Object.assign(new Error(`File not found: ${vfsPath}`), { code: 'file_not_found' });
  }
  const first = before.indexOf(oldText);
  if (first < 0) {
    throw Object.assign(new Error(`Target text not found in ${vfsPath}`), { code: 'edit_not_found' });
  }
  let count = 0;
  let after;
  if (replaceAll) {
    const parts = before.split(oldText);
    count = parts.length - 1;
    after = parts.join(newText);
  } else {
    if (before.indexOf(oldText, first + oldText.length) >= 0) {
      throw Object.assign(new Error(`Target text appears multiple times in ${vfsPath}; include more context or set replaceAll: true`), { code: 'edit_ambiguous' });
    }
    count = 1;
    after = before.slice(0, first) + newText + before.slice(first + oldText.length);
  }
  const bytes = UTF8_ENCODER.encode(after);
  const opId = typeof operationId === 'string' && operationId ? operationId : `vfs-edit.${globalThis.crypto.randomUUID()}`;
  const op = await session.submit({
    domain,
    operationId: opId,
    attest: true,
    updates: [{
      topic: drive,
      command: 'writeFile',
      input: {
        command: 'writeFile',
        arguments: {
          path: vfsPath,
          base64: encodeBase64Bytes(bytes),
          ...(stat.version !== undefined ? { expectedVersion: stat.version, onConflict: 'reject' } : {}),
        },
      },
    }],
  });
  const done = await op.materialized();
  if (typeof session.sync === 'function') await session.sync();
  if (done.outcome !== 'accepted') {
    throw Object.assign(new Error(`VFS edit refused: ${done.rejectionCode ?? 'conflict'}`), { code: done.rejectionCode ?? 'edit_conflict' });
  }
  return { ok: true, path: vfsPath, replacements: count, bytes: bytes.byteLength, operationId: opId };
}

/**
 * Unified shared-drive filesystem & code-intelligence helper (`page_fs` MCP tool):
 *   - `read`: read UTF-8 text from VFS
 *   - `write`: write UTF-8 text to VFS (creates parent dirs automatically)
 *   - `edit`: optimistic search-and-replace with `expectedVersion`
 *   - `list`: list directory entries (`readdir`)
 *   - `rm`: delete a file or directory
 *   - `symbols`: zero-commit AST/declaration symbol outline with 1-based line numbers
 *   - `search`: zero-commit ripgrep search across `/mnt`
 */
export async function pageFsOp(session, {
  op = 'read',
  path = '/',
  content,
  oldText,
  newText,
  replaceAll = false,
  recursive = false,
  pattern,
  glob,
  ignoreCase = false,
  drive = 'vfs',
  topic,
  domain = 'os',
  operationId,
} = {}) {
  if (op === 'read') {
    const vfsPath = normalizeSafeVfsPath(path);
    const { stat, text } = await readVfsTextAndStat(session, drive, vfsPath);
    if (!stat || text === null) throw Object.assign(new Error(`File not found: ${vfsPath}`), { code: 'file_not_found' });
    return { op: 'read', path: vfsPath, version: stat.version ?? null, bytes: stat.size ?? UTF8_ENCODER.encode(text).byteLength, content: text };
  }
  if (op === 'list') {
    const vfsPath = normalizeSafeVfsPath(path);
    const res = await session.query(drive, { query: 'readdir', arguments: { path: vfsPath } }).catch(() => null);
    const entries = Array.isArray(res?.entries) ? res.entries : Array.isArray(res) ? res : [];
    return { op: 'list', path: vfsPath, entries };
  }
  if (op === 'symbols') {
    return searchSandboxCode(session, { symbolsPath: path, drive, topic, domain });
  }
  if (op === 'search') {
    return searchSandboxCode(session, { pattern, path, glob, ignoreCase, drive, topic, domain });
  }
  if (op === 'edit') {
    return editVfsFile(session, { path, oldText, newText, replaceAll, drive, domain, operationId });
  }
  if (op === 'write') {
    if (typeof content !== 'string') throw Object.assign(new Error('content must be a string.'), { code: 'invalid_write' });
    const vfsPath = normalizeSafeVfsPath(path);
    if (vfsPath === '/') throw Object.assign(new Error('Cannot write to drive root /.'), { code: 'invalid_path' });
    const bytes = UTF8_ENCODER.encode(content);
    const parent = vfsPath.slice(0, vfsPath.lastIndexOf('/')) || '/';
    const updates = [];
    if (parent !== '/') {
      const st = await session.query(drive, { query: 'stat', arguments: { path: parent } }).catch(() => null);
      if (!st) updates.push({ topic: drive, command: 'mkdir', input: { command: 'mkdir', arguments: { path: parent, parents: true } } });
    }
    updates.push({ topic: drive, command: 'writeFile', input: { command: 'writeFile', arguments: { path: vfsPath, base64: encodeBase64Bytes(bytes) } } });
    const opId = typeof operationId === 'string' && operationId ? operationId : `vfs-write.${globalThis.crypto.randomUUID()}`;
    const sub = await session.submit({ domain, operationId: opId, attest: true, updates });
    const done = await sub.materialized();
    if (typeof session.sync === 'function') await session.sync();
    if (done.outcome !== 'accepted') throw Object.assign(new Error(`VFS write refused: ${done.rejectionCode ?? 'refused'}`), { code: done.rejectionCode ?? 'write_refused' });
    return { ok: true, op: 'write', path: vfsPath, bytes: bytes.byteLength, operationId: opId };
  }
  if (op === 'rm') {
    const vfsPath = normalizeSafeVfsPath(path);
    if (vfsPath === '/') throw Object.assign(new Error('Cannot delete drive root /.'), { code: 'invalid_path' });
    const opId = typeof operationId === 'string' && operationId ? operationId : `vfs-rm.${globalThis.crypto.randomUUID()}`;
    const sub = await session.submit({
      domain, operationId: opId, attest: true,
      updates: [{ topic: drive, command: 'delete', input: { command: 'delete', arguments: { path: vfsPath, recursive: recursive === true } } }],
    });
    const done = await sub.materialized();
    if (typeof session.sync === 'function') await session.sync();
    if (done.outcome !== 'accepted') throw Object.assign(new Error(`VFS delete refused: ${done.rejectionCode ?? 'refused'}`), { code: done.rejectionCode ?? 'delete_refused' });
    return { ok: true, op: 'rm', path: vfsPath, operationId: opId };
  }
  throw Object.assign(new Error(`Unknown page_fs op: ${String(op)}`), { code: 'invalid_request' });
}

/** Extract top-level symbol declarations with 1-based line numbers (zero execution). */
export function extractCodeSymbols(source, path = '') {
  const ext = String(path).split('.').pop()?.toLowerCase() ?? '';
  const lines = String(source ?? '').split('\n');
  const symbols = [];
  const push = (kind, name, line, sig) => symbols.push({ name, kind, line, signature: sig.trim().slice(0, 140) });
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const n = i + 1;
    if (ext === 'py') {
      const cls = /^(\s*)class\s+([A-Za-z_][A-Za-z0-9_]*)\b/u.exec(line);
      if (cls) { push('class', cls[2], n, line); continue; }
      const fn = /^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(line);
      if (fn) { push(fn[1].length > 0 ? 'method' : 'function', fn[2], n, line); continue; }
    } else if (ext === 'rs') {
      const m = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(fn|struct|enum|trait|mod|type)\s+([A-Za-z_][A-Za-z0-9_]*)\b/u.exec(line);
      if (m) { push(m[1] === 'fn' ? 'function' : m[1], m[2], n, line); continue; }
    } else if (ext === 'go') {
      const fn = /^func\s+(?:\([^)]+\)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(line);
      if (fn) { push('function', fn[1], n, line); continue; }
      const ty = /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface)\b/u.exec(line);
      if (ty) { push(ty[2], ty[1], n, line); continue; }
    } else {
      const cls = /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/u.exec(line);
      if (cls) { push('class', cls[1], n, line); continue; }
      const fn = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/u.exec(line);
      if (fn) { push('function', fn[1], n, line); continue; }
      const arrow = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/u.exec(line);
      if (arrow) { push('function', arrow[1], n, line); continue; }
      const iface = /^\s*(?:export\s+)?(interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/u.exec(line);
      if (iface) { push(iface[1], iface[2], n, line); continue; }
    }
  }
  return symbols;
}

/**
 * Zero-commit code search (using `rg` inside an ephemeral preview) or symbol outline (direct VFS read).
 */
export async function searchSandboxCode(session, {
  pattern,
  path = '/mnt',
  glob,
  ignoreCase = false,
  symbolsPath,
  topic,
  domain = 'os',
  drive = 'vfs',
} = {}) {
  if (typeof symbolsPath === 'string' && symbolsPath.trim()) {
    const vfsPath = normalizeSafeVfsPath(symbolsPath);
    const { text } = await readVfsTextAndStat(session, drive, vfsPath);
    if (text === null) throw Object.assign(new Error(`File not found: ${vfsPath}`), { code: 'file_not_found' });
    return { mode: 'symbols', path: vfsPath, symbols: extractCodeSymbols(text, vfsPath) };
  }
  if (typeof pattern !== 'string' || !pattern.length) {
    throw Object.assign(new Error('Provide either pattern (for code search) or symbolsPath (for symbol outline).'), { code: 'invalid_search' });
  }
  const guestPath = path.startsWith('/mnt') ? path : `/mnt${normalizeSafeVfsPath(path)}`;
  const flags = ['--line-number', '--no-heading', '--color', 'never', '--max-count', '50'];
  if (ignoreCase) flags.push('-i');
  if (typeof glob === 'string' && glob.trim()) flags.push('-g', shellQuote(glob.trim()));
  const cmd = `rg ${flags.join(' ')} ${shellQuote(pattern)} ${shellQuote(guestPath)}`;
  const out = await execOsSandbox(session, { topic, domain, cmd, preview: true, ephemeral: 'always' });
  const matches = [];
  for (const line of out.stdout.split('\n')) {
    if (!line) continue;
    const m = /^([^:]+):(\d+):(.*)$/u.exec(line);
    if (m) matches.push({ path: m[1], line: Number(m[2]), text: m[3] });
    else {
      const single = /^(\d+):(.*)$/u.exec(line);
      if (single) matches.push({ path: guestPath, line: Number(single[1]), text: single[2] });
    }
  }
  return { mode: 'search', pattern, path: guestPath, matches, count: matches.length, stderr: out.stderr };
}

async function listVfsSnapshot(target, drive, dir = '/', out = new Map()) {
  const res = await target.query(drive, { query: 'readdir', arguments: { path: dir } }).catch(() => null);
  const entries = Array.isArray(res?.entries) ? res.entries : Array.isArray(res) ? res : [];
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : entry.name;
    if (!name || name === '.' || name === '..') continue;
    const full = dir === '/' ? `/${name}` : `${dir}/${name}`;
    const st = await target.query(drive, { query: 'stat', arguments: { path: full } }).catch(() => null);
    if (!st) continue;
    if (st.kind === 'dir') {
      await listVfsSnapshot(target, drive, full, out);
    } else if (st.kind === 'file') {
      out.set(full, { size: st.size ?? 0, version: st.version ?? null, contentHash: st.contentHash ?? st.sha256 ?? null });
    }
  }
  return out;
}

/**
 * Run optional edits and a shell command speculatively inside an O(1) branch, compute the exact
 * VFS file diff, and optionally publish on pass or save a reviewable proposal under `/shared/proposals/`.
 */
export async function forkAndTestSandbox(session, {
  cmd = '',
  edits = [],
  topic,
  domain = 'os',
  drive = 'vfs',
  publishOnPass = false,
  proposeTitle = null,
  proposalPath = null,
} = {}) {
  const osTopic = await resolveOsTopic(session, topic);
  const beforeMap = await listVfsSnapshot(session, drive);
  const branch = await session.branch({ domain });
  try {
    const branchUpdates = [];
    for (const edit of Array.isArray(edits) ? edits : []) {
      const vfsPath = normalizeSafeVfsPath(edit.path);
      let afterText;
      if (typeof edit.content === 'string') {
        afterText = edit.content;
      } else {
        const { text: before } = await readVfsTextAndStat(branch, drive, vfsPath);
        if (before === null) throw Object.assign(new Error(`File not found: ${vfsPath}`), { code: 'file_not_found' });
        const idx = before.indexOf(edit.oldText ?? '');
        if (!edit.oldText || idx < 0) throw Object.assign(new Error(`Target text not found in ${vfsPath}`), { code: 'edit_not_found' });
        if (!edit.replaceAll && before.indexOf(edit.oldText, idx + edit.oldText.length) >= 0) {
          throw Object.assign(new Error(`Target text ambiguous in ${vfsPath}`), { code: 'edit_ambiguous' });
        }
        afterText = edit.replaceAll ? before.split(edit.oldText).join(edit.newText ?? '') : before.slice(0, idx) + (edit.newText ?? '') + before.slice(idx + edit.oldText.length);
      }
      const parent = vfsPath.slice(0, vfsPath.lastIndexOf('/')) || '/';
      if (parent !== '/') branchUpdates.push({ topic: drive, command: 'mkdir', input: { command: 'mkdir', arguments: { path: parent, parents: true } } });
      branchUpdates.push({
        topic: drive,
        command: 'writeFile',
        input: { command: 'writeFile', arguments: { path: vfsPath, base64: encodeBase64Bytes(UTF8_ENCODER.encode(afterText)) } },
      });
    }
    if (branchUpdates.length) {
      const staged = await branch.submit({ operationId: `fork-edit.${globalThis.crypto.randomUUID()}`, updates: branchUpdates });
      if (!staged.accepted) throw Object.assign(new Error('Speculative branch edit was refused.'), { code: 'fork_edit_refused' });
    }
    let execResult = { ok: true, exitCode: 0, stdout: '', stderr: '' };
    if (typeof cmd === 'string' && cmd.trim()) {
      const ran = await execOsCmd(branch, { topic: osTopic, domain, drive, cmd, isBranch: true });
      const res = ran.result ?? {};
      const exitCode = Number.isInteger(res.exitCode) ? res.exitCode : (ran.accepted ? 0 : 1);
      execResult = { ok: Boolean(ran.accepted) && exitCode === 0, exitCode, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
    }
    const afterMap = await listVfsSnapshot(branch, drive);
    const diff = [];
    const publishUpdates = [];
    for (const [p, afterMeta] of afterMap) {
      const prev = beforeMap.get(p);
      const changed = !prev || prev.size !== afterMeta.size || prev.version !== afterMeta.version || prev.contentHash !== afterMeta.contentHash;
      if (changed) {
        diff.push({ path: p, change: prev ? 'modified' : 'added', size: afterMeta.size });
        const chunk = await branch.query(drive, { query: 'readRange', arguments: { path: p } }).catch(() => null);
        if (chunk?.base64) {
          const parent = p.slice(0, p.lastIndexOf('/')) || '/';
          if (parent !== '/') publishUpdates.push({ topic: drive, command: 'mkdir', input: { command: 'mkdir', arguments: { path: parent, parents: true } } });
          publishUpdates.push({ topic: drive, command: 'writeFile', input: { command: 'writeFile', arguments: { path: p, base64: chunk.base64 } } });
        }
      }
    }
    for (const p of beforeMap.keys()) {
      if (!afterMap.has(p)) {
        diff.push({ path: p, change: 'deleted' });
        publishUpdates.push({ topic: drive, command: 'delete', input: { command: 'delete', arguments: { path: p, recursive: false } } });
      }
    }

    let published = false;
    let savedProposalPath = null;
    if (publishOnPass && execResult.ok && publishUpdates.length > 0) {
      const op = await session.submit({ domain, operationId: `fork-publish.${globalThis.crypto.randomUUID()}`, attest: true, updates: publishUpdates });
      const done = await op.materialized();
      if (typeof session.sync === 'function') await session.sync();
      published = done.outcome === 'accepted';
    } else if (typeof proposeTitle === 'string' && proposeTitle.trim()) {
      const id = globalThis.crypto.randomUUID().slice(0, 12);
      const targetPath = typeof proposalPath === 'string' && proposalPath.trim()
        ? normalizeSafeVfsPath(proposalPath)
        : `/shared/proposals/proposal-${id}.json`;
      const record = {
        format: 'chronolog-proposal/v1',
        id,
        title: proposeTitle.trim(),
        createdAt: Date.now(),
        result: execResult,
        diff,
      };
      const parent = targetPath.slice(0, targetPath.lastIndexOf('/')) || '/';
      const propUpdates = [
        ...(parent !== '/' ? [{ topic: drive, command: 'mkdir', input: { command: 'mkdir', arguments: { path: parent, parents: true } } }] : []),
        { topic: drive, command: 'writeFile', input: { command: 'writeFile', arguments: { path: targetPath, base64: encodeBase64Bytes(UTF8_ENCODER.encode(JSON.stringify(record, null, 2) + '\n')) } } },
      ];
      const op = await session.submit({ domain, operationId: `fork-propose.${globalThis.crypto.randomUUID()}`, attest: true, updates: propUpdates });
      const done = await op.materialized();
      if (typeof session.sync === 'function') await session.sync();
      if (done.outcome === 'accepted') savedProposalPath = targetPath;
    }

    return {
      ok: execResult.ok,
      result: execResult,
      diff,
      published,
      ...(savedProposalPath ? { proposalPath: savedProposalPath } : {}),
    };
  } finally {
    await branch.close();
  }
}

function parseKernelFramesLocal(stdout) {
  const frames = [];
  for (const line of String(stdout ?? '').split('\n')) {
    if (!line.startsWith(KERNEL_MARK)) continue;
    try {
      const parsed = JSON.parse(line.slice(KERNEL_MARK.length));
      if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') frames.push(parsed);
    } catch {}
  }
  return frames;
}

function summarizeKernelProc(proc, pid, deviceKey = null) {
  if (!proc || typeof proc !== 'object') {
    return { state: 'missing', pid: pid ?? null, step: null, checkpointRoot: null, ownerKey: null, canContinue: false, waitingForOtherOwner: false, waiting: null };
  }
  const ownerKey = typeof proc.ownerKey === 'string' && proc.ownerKey ? proc.ownerKey : null;
  const isEnded = proc.status === 'exited' || proc.status === 'killed';
  const isHttp = proc.status === 'waiting' && String(proc.waitReason ?? '').startsWith('http:');
  const isPipe = proc.status === 'waiting' && proc.waitReason === 'pipe';
  const isYielded = proc.status === 'yielded';
  const state = isEnded ? 'ended' : isHttp ? 'waiting_http' : isPipe ? 'waiting_pipe' : isYielded ? 'yielded' : 'idle';
  const waitingForOtherOwner = Boolean(isHttp && typeof deviceKey === 'string' && deviceKey && ownerKey && ownerKey !== deviceKey);
  let waiting = null;
  if (isHttp) {
    const lastFetch = parseKernelFramesLocal(proc.stdout ?? proc.stdoutDelta)
      .findLast(f => f.type === 'progress' && f.event === 'fetch' && typeof f.url === 'string');
    if (lastFetch) waiting = decodeURIComponent(String(lastFetch.url).split(/[?#]/u)[0].split('/').filter(Boolean).at(-1) ?? lastFetch.url);
  }
  return {
    state,
    pid: proc.pid ?? pid ?? null,
    step: Number.isSafeInteger(proc.step) ? proc.step : null,
    checkpointRoot: typeof proc.checkpointRoot === 'string' ? proc.checkpointRoot : null,
    incarnation: proc.incarnation ?? null,
    ownerKey,
    canContinue: isYielded,
    waitingForOtherOwner,
    waiting,
  };
}

/**
 * Collaborative Python notebook kernel interaction on the shared `procs` topic:
 *   - `status`: inspect a kernel (or list live notebook kernels when `pid` is omitted) without execution
 *   - `outputs`: lazily fold recorded cell replies from `proc.stdout` without fetching checkpoints
 *   - `continue`: cooperatively step a yielded shared kernel up to `maxQuanta` steps
 *   - `run`: deliver a cell to an existing shared kernel `pid` (fenced by `inputAfter`) and return its reply
 *   - `fork`: O(1) fork a shared kernel into a child PID for safe experimentation
 */
export async function notebookSandboxOp(session, {
  op = 'status',
  pid = null,
  cell = 'c1',
  source = '',
  childPid = null,
  maxQuanta = 8,
  topic = 'procs',
  domain = 'os',
  deviceKey = null,
} = {}) {
  const getProc = id => session.query(topic, { query: 'get', arguments: { pid: id } });
  if (op === 'status') {
    if (typeof pid === 'string' && pid.trim()) {
      if (!SAFE_PID.test(pid)) throw Object.assign(new Error('Invalid kernel pid.'), { code: 'invalid_pid' });
      return summarizeKernelProc(await getProc(pid), pid, deviceKey);
    }
    const tree = await session.query(topic, { query: 'tree', arguments: {} }).catch(() => null);
    const procs = tree?.procs && typeof tree.procs === 'object' ? tree.procs : {};
    const kernels = Object.entries(procs)
      .filter(([id, p]) => id.startsWith('nb-') || parseKernelFramesLocal(p?.stdout).some(f => f.type === 'ready'))
      .map(([id, p]) => summarizeKernelProc(p, id, deviceKey));
    return { kernels };
  }
  if (!SAFE_PID.test(pid ?? '')) throw Object.assign(new Error('A valid kernel pid is required.'), { code: 'invalid_pid' });
  if (op === 'outputs') {
    const proc = await getProc(pid);
    const frames = parseKernelFramesLocal(proc?.stdout);
    const runs = frames.filter(f => f.type === 'execute_reply').map(f => ({
      cell: f.cell, requestId: f.id, executionCount: f.execution_count, status: f.status, outputs: f.outputs,
    }));
    const cells = Object.fromEntries(runs.map(r => [r.cell, r]));
    return { pid, cells, runs };
  }
  if (op === 'fork') {
    const proc = await getProc(pid);
    if (!proc) throw Object.assign(new Error(`Kernel process not found: ${pid}`), { code: 'kernel_missing' });
    const nextPid = typeof childPid === 'string' && SAFE_PID.test(childPid)
      ? childPid : `${pid.slice(0, 48)}-f${globalThis.crypto.randomUUID().slice(0, 6)}`;
    const args = { pid, childPid: nextPid };
    if (Number.isSafeInteger(proc.step)) args.fromStep = proc.step;
    if (typeof proc.checkpointRoot === 'string') args.fromCheckpointRoot = proc.checkpointRoot;
    const submission = await session.submit({
      domain, operationId: `nb-fork.${globalThis.crypto.randomUUID()}`, attest: true,
      updates: [{ topic, command: 'fork', input: { command: 'fork', arguments: args } }],
    });
    const done = await submission.materialized();
    if (typeof session.sync === 'function') await session.sync();
    if (done.outcome !== 'accepted') throw Object.assign(new Error(`Kernel fork refused: ${done.rejectionCode ?? 'refused'}`), { code: done.rejectionCode ?? 'fork_refused' });
    return { forkedFrom: pid, kernel: summarizeKernelProc(await getProc(nextPid), nextPid, deviceKey) };
  }
  const quanta = Math.max(1, Math.min(16, Number.isSafeInteger(maxQuanta) ? maxQuanta : 8));
  if (op === 'continue') {
    let proc = await getProc(pid);
    if (!proc) throw Object.assign(new Error(`Kernel process not found: ${pid}`), { code: 'kernel_missing' });
    let steps = 0;
    while (proc?.status === 'yielded' && steps < quanta) {
      const sub = await session.submit({
        domain, operationId: `nb-step.${globalThis.crypto.randomUUID()}`, attest: true,
        updates: [{ topic, command: 'step', input: { command: 'step', arguments: { pid } } }],
      });
      const done = await sub.materialized();
      if (typeof session.sync === 'function') await session.sync();
      if (done.outcome !== 'accepted') break;
      steps += 1;
      proc = await getProc(pid);
    }
    const lastReply = parseKernelFramesLocal(proc?.stdout).findLast(f => f.type === 'execute_reply') ?? null;
    return { kernel: summarizeKernelProc(proc, pid, deviceKey), steps, reply: lastReply };
  }
  if (op === 'run') {
    if (typeof source !== 'string') throw Object.assign(new Error('source must be a string.'), { code: 'invalid_request' });
    const proc = await getProc(pid);
    if (!proc) throw Object.assign(new Error(`Kernel process not found: ${pid}`), { code: 'kernel_missing' });
    const requestId = `mcp-${globalThis.crypto.randomUUID().slice(0, 12)}`;
    const line = JSON.stringify({ id: requestId, op: 'execute', cell, source }) + '\n';
    const deliverArgs = { pid, kind: 'stdin', data: line, step: true, ...(proc.lastInput !== undefined ? { inputAfter: proc.lastInput } : {}) };
    const sub = await session.submit({
      domain, operationId: `nb-run.${globalThis.crypto.randomUUID()}`, attest: true,
      updates: [{ topic, command: 'deliver', input: { command: 'deliver', arguments: deliverArgs } }],
    });
    const done = await sub.materialized();
    if (typeof session.sync === 'function') await session.sync();
    if (done.outcome !== 'accepted') throw Object.assign(new Error(`Kernel run refused: ${done.rejectionCode ?? 'refused'}`), { code: done.rejectionCode ?? 'run_refused' });
    let after = await getProc(pid);
    let steps = 1;
    while (after?.status === 'yielded' && steps < quanta) {
      const stepSub = await session.submit({
        domain, operationId: `nb-step.${globalThis.crypto.randomUUID()}`, attest: true,
        updates: [{ topic, command: 'step', input: { command: 'step', arguments: { pid } } }],
      });
      const stepDone = await stepSub.materialized();
      if (typeof session.sync === 'function') await session.sync();
      if (stepDone.outcome !== 'accepted') break;
      steps += 1;
      after = await getProc(pid);
    }
    const reply = parseKernelFramesLocal(after?.stdout).findLast(f => f.type === 'execute_reply' && f.id === requestId) ?? null;
    return { requestId, steps, kernel: summarizeKernelProc(after, pid, deviceKey), reply };
  }
  throw Object.assign(new Error(`Unknown notebook op: ${String(op)}`), { code: 'invalid_request' });
}

async function sha256Hex(bytes) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Single-call desktop VM snapshot: open windows, desktopMeta, Live Preview build/console errors,
 * installed packages, /shared VFS listing, and recent terminal journal outputs.
 */
export async function desktopSnapshot(session, {
  vfsPath = '/shared',
  journalLimit = 10,
  wmTopic = 'wm',
  vfsTopic = 'vfs',
  journalTopic = 'os/journals',
} = {}) {
  const [snapRaw, vfsEntries, journalsRaw] = await Promise.all([
    session.query(wmTopic, { query: 'desktopSnapshot', arguments: {} })
      .catch(() => session.query(wmTopic, { query: 'wm', arguments: {} }).catch(() => null)),
    session.query(vfsTopic, { query: 'readdir', arguments: { path: vfsPath } }).catch(() => []),
    session.query(journalTopic, { query: 'list', arguments: {} }).catch(() => null),
  ]);
  const openWindows = Array.isArray(snapRaw?.openWindows)
    ? snapRaw.openWindows
    : (Array.isArray(snapRaw?.list) ? snapRaw.list.map(w => ({
        id: w.id,
        kind: w.kind,
        title: w.title ?? w.appName ?? w.kind,
        ...(w.appName ? { appName: w.appName } : {}),
        ...(w.pid ? { pid: w.pid } : {}),
        ...(w.procTopic ? { procTopic: w.procTopic } : {}),
        ...(Array.isArray(w.points) ? { pointCount: w.points.length, latestPointId: w.points.at(-1)?.id ?? null } : {}),
      })) : []);
  const installedPackages = Array.isArray(snapRaw?.installedPackages)
    ? snapRaw.installedPackages
    : Object.values(snapRaw?.packages ?? {}).map(p => ({ name: p.name, title: p.title, build: p.build, bytes: p.bytes }));
  const registeredApps = Array.isArray(snapRaw?.registeredApps)
    ? snapRaw.registeredApps
    : Object.keys(snapRaw?.apps ?? {});
  const recentTerminal = [];
  if (Array.isArray(journalsRaw)) {
    for (const stream of journalsRaw) {
      for (const row of stream?.rows ?? []) {
        recentTerminal.push({
          stream: stream.id,
          cmd: row.command?.cmd ?? '',
          cwd: row.command?.cwd ?? '/',
          exitCode: row.result?.exitCode ?? null,
          stdout: String(row.result?.stdout ?? '').slice(0, 600),
          stderr: String(row.result?.stderr ?? '').slice(0, 400),
          at: row.at ?? null,
        });
      }
    }
    recentTerminal.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  }
  const files = Array.isArray(vfsEntries)
    ? vfsEntries.map(e => ({ path: e.path, kind: e.kind, size: e.size ?? 0 }))
    : [];
  return {
    desktopMeta: snapRaw?.desktopMeta ?? null,
    previewStatus: snapRaw?.previewStatus ?? null,
    openWindows,
    installedPackages,
    registeredApps,
    forkCount: Number.isFinite(snapRaw?.forkCount) ? snapRaw.forkCount : Object.keys(snapRaw?.forks ?? {}).length,
    vfsPath,
    files,
    recentTerminal: recentTerminal.slice(-Math.max(1, Math.min(32, Number(journalLimit) || 10))),
  };
}

/**
 * Ergonomic Desktop app launcher (`openWindow` on `wm`).
 */
export async function desktopOpenApp(session, {
  app = 'terminal',
  id = null,
  title = null,
  seed = null,
  build = null,
  guests = null,
  pinned = false,
  wmTopic = 'wm',
  domain = 'os',
  operationId = null,
} = {}) {
  const cleanApp = String(app || 'terminal').trim().toLowerCase();
  const isTerminal = cleanApp === 'terminal' || cleanApp === 'shell';
  const kind = isTerminal ? 'terminal' : 'gui';
  const winId = typeof id === 'string' && /^[A-Za-z0-9._-]{1,64}$/u.test(id)
    ? id
    : `win-${cleanApp.replace(/[^a-z0-9-]/gu, '') || 'app'}-${globalThis.crypto.randomUUID().slice(0, 8)}`;
  const niceTitle = typeof title === 'string' && title.trim()
    ? title.trim().slice(0, 80)
    : isTerminal ? 'Terminal' : cleanApp.charAt(0).toUpperCase() + cleanApp.slice(1);
  const args = {
    id: winId,
    kind,
    title: niceTitle,
    ...(!isTerminal ? { appName: cleanApp } : {}),
    ...(typeof build === 'string' && build ? { build } : {}),
    ...(typeof seed === 'string' && seed ? { seed } : {}),
    ...(guests === 'read' || guests === 'write' ? { guests } : {}),
    ...(pinned === true ? { pinned: true } : {}),
  };
  const opId = typeof operationId === 'string' && operationId ? operationId : `desktop-open.${globalThis.crypto.randomUUID()}`;
  const sub = await session.submit({
    domain,
    operationId: opId,
    attest: true,
    updates: [{ topic: wmTopic, command: 'openWindow', input: { command: 'openWindow', arguments: args } }],
  });
  const done = await sub.materialized();
  if (typeof session.sync === 'function') await session.sync();
  if (done.outcome !== 'accepted') {
    throw Object.assign(new Error(`openWindow refused: ${done.rejectionCode ?? 'refused'}`), { code: done.rejectionCode ?? 'open_window_refused' });
  }
  return { ok: true, id: winId, kind, title: niceTitle, ...(!isTerminal ? { appName: cleanApp } : {}), operationId: opId };
}

function makeExcalidrawElements(shapes) {
  const out = [];
  const now = Date.now();
  let seq = 1;
  for (const s of Array.isArray(shapes) ? shapes : []) {
    if (!s || typeof s !== 'object') continue;
    const type = ['rectangle', 'ellipse', 'diamond', 'text', 'arrow', 'line'].includes(s.type) ? s.type : 'rectangle';
    const id = typeof s.id === 'string' && s.id.trim() ? s.id.trim() : `ag-${globalThis.crypto.randomUUID().slice(0, 10)}`;
    const x = Number.isFinite(Number(s.x)) ? Number(s.x) : 80 + (seq - 1) * 180;
    const y = Number.isFinite(Number(s.y)) ? Number(s.y) : 80;
    const width = Number.isFinite(Number(s.width)) ? Number(s.width) : (type === 'text' ? 180 : 150);
    const height = Number.isFinite(Number(s.height)) ? Number(s.height) : (type === 'text' ? 28 : 80);
    const strokeColor = typeof s.strokeColor === 'string' ? s.strokeColor : '#1e1e1e';
    const backgroundColor = typeof s.backgroundColor === 'string' ? s.backgroundColor : (type === 'text' ? 'transparent' : '#a5d8ff');
    const base = {
      id,
      type,
      x,
      y,
      width,
      height,
      angle: 0,
      strokeColor,
      backgroundColor,
      fillStyle: typeof s.fillStyle === 'string' ? s.fillStyle : 'solid',
      strokeWidth: Number.isFinite(Number(s.strokeWidth)) ? Number(s.strokeWidth) : 2,
      strokeStyle: 'solid',
      roughness: 1,
      opacity: 100,
      groupIds: [],
      frameId: null,
      index: `a${seq++}`,
      roundness: type === 'rectangle' || type === 'diamond' ? { type: 3 } : null,
      seed: Math.floor(Math.random() * 1e9),
      version: 1,
      versionNonce: Math.floor(Math.random() * 1e9),
      isDeleted: false,
      boundElements: [],
      updated: now,
      link: null,
      locked: false,
    };
    if (type === 'text') {
      const text = String(s.text ?? 'Label');
      const fontSize = Number.isFinite(Number(s.fontSize)) ? Number(s.fontSize) : 18;
      out.push({
        ...base,
        text,
        originalText: text,
        fontSize,
        fontFamily: 1,
        textAlign: 'left',
        verticalAlign: 'top',
        containerId: null,
        autoResize: true,
        lineHeight: 1.25,
      });
    } else if (type === 'arrow' || type === 'line') {
      const pts = Array.isArray(s.points) && s.points.length >= 2
        ? s.points
        : [[0, 0], [width, height]];
      out.push({
        ...base,
        points: pts,
        lastCommittedPoint: null,
        startBinding: null,
        endBinding: null,
        startArrowhead: null,
        endArrowhead: type === 'arrow' ? 'arrow' : null,
      });
    } else {
      const labelText = typeof s.text === 'string' && s.text.trim() ? s.text.trim() : '';
      if (labelText) {
        const textId = `${id}-txt`;
        base.boundElements = [{ id: textId, type: 'text' }];
        out.push(base);
        const fontSize = Number.isFinite(Number(s.fontSize)) ? Number(s.fontSize) : 16;
        out.push({
          id: textId,
          type: 'text',
          x: x + 10,
          y: y + Math.max(8, Math.floor((height - fontSize * 1.25) / 2)),
          width: Math.max(20, width - 20),
          height: Math.ceil(fontSize * 1.25),
          angle: 0,
          strokeColor,
          backgroundColor: 'transparent',
          fillStyle: 'solid',
          strokeWidth: 2,
          strokeStyle: 'solid',
          roughness: 1,
          opacity: 100,
          groupIds: [],
          frameId: null,
          index: `a${seq++}`,
          roundness: null,
          seed: Math.floor(Math.random() * 1e9),
          version: 1,
          versionNonce: Math.floor(Math.random() * 1e9),
          isDeleted: false,
          boundElements: null,
          updated: now,
          link: null,
          locked: false,
          text: labelText,
          originalText: labelText,
          fontSize,
          fontFamily: 1,
          textAlign: 'center',
          verticalAlign: 'middle',
          containerId: id,
          autoResize: true,
          lineHeight: 1.25,
        });
      } else {
        out.push(base);
      }
    }
  }
  return out;
}

/**
 * Draw or update an Excalidraw scene directly on the shared desktop (`wm.saveGui`), merging with
 * existing elements unless `replace: true`.
 */
export async function desktopDrawExcalidraw(session, {
  windowId = null,
  shapes = [],
  replace = false,
  label = 'Agent drew diagram',
  wmTopic = 'wm',
  domain = 'os',
  operationId = null,
} = {}) {
  const wm = await session.query(wmTopic, { query: 'wm', arguments: {} });
  const list = Array.isArray(wm?.list) ? wm.list : Object.values(wm?.windows ?? {});
  const win = windowId
    ? list.find(w => w.id === windowId)
    : list.find(w => w.kind === 'gui' && w.appName === 'excalidraw');
  if (!win || win.kind !== 'gui' || win.appName !== 'excalidraw') {
    throw Object.assign(
      new Error('No open shared Excalidraw window found. Open Excalidraw on the desktop first (or pass windowId of an open Excalidraw window).'),
      { code: 'excalidraw_window_missing' },
    );
  }
  const head = Array.isArray(win.points) ? (win.points.at(-1) ?? null) : null;
  let existingElements = [];
  let appState = { viewBackgroundColor: '#ffffff' };
  let files = [];
  if (!replace && head?.content && typeof session.content?.get === 'function') {
    try {
      const prevBytes = await session.content.get(head.content, { cache: true });
      if (prevBytes) {
        const parsed = JSON.parse(new TextDecoder().decode(prevBytes));
        if (Array.isArray(parsed?.elements)) existingElements = parsed.elements;
        if (parsed?.appState && typeof parsed.appState === 'object') appState = { ...appState, ...parsed.appState };
        if (Array.isArray(parsed?.files)) files = parsed.files;
      }
    } catch { /* start fresh if prior point was gzipped or unreadable */ }
  }
  const added = makeExcalidrawElements(shapes);
  const byId = new Map(existingElements.map(e => [e.id, e]));
  for (const el of added) byId.set(el.id, el);
  const scene = {
    type: 'excalidraw',
    version: 2,
    elements: [...byId.values()],
    appState,
    files,
  };
  const bytes = new TextEncoder().encode(JSON.stringify(scene));
  const digest = await sha256Hex(bytes);
  if (typeof session.content?.put !== 'function') {
    throw Object.assign(new Error('Session does not support content.put for Excalidraw checkpoints.'), { code: 'content_unsupported' });
  }
  const contentRef = await session.content.put(bytes, {
    domain,
    deduplicate: true,
    mediaType: 'application/octet-stream',
  });
  const pointId = `ag-${globalThis.crypto.randomUUID().slice(0, 12)}`;
  const point = {
    id: pointId,
    file: pointId,
    parent: head?.id ?? null,
    path: '/',
    label: String(label || 'Agent drew diagram').slice(0, 80),
    digest,
    length: bytes.byteLength,
    size: bytes.byteLength,
    gzip: false,
    content: JSON.parse(JSON.stringify(contentRef)),
    action: { summary: String(label || 'Agent drew diagram').slice(0, 80) },
  };
  const opId = typeof operationId === 'string' && operationId ? operationId : `excalidraw.${globalThis.crypto.randomUUID()}`;
  const sub = await session.submit({
    domain,
    operationId: opId,
    attest: true,
    updates: [{
      topic: wmTopic,
      command: 'saveGui',
      input: { command: 'saveGui', arguments: { id: win.id, build: win.build, base: head?.id ?? null, point } },
    }],
  });
  const done = await sub.materialized();
  if (typeof session.sync === 'function') await session.sync();
  if (done.outcome !== 'accepted') {
    throw Object.assign(new Error(`saveGui refused: ${done.rejectionCode ?? 'refused'}`), { code: done.rejectionCode ?? 'save_gui_refused' });
  }
  return { ok: true, windowId: win.id, pointId, elementCount: scene.elements.length, addedCount: added.length, operationId: opId };
}

/**
 * Convenience wrapper to run Python code in an open Desktop Notebook window's kernel (auto-discovering
 * its `procTopic` and `pid` from `wm` when not supplied).
 */
export async function desktopNotebookRun(session, {
  windowId = null,
  pid = null,
  topic = null,
  cell = 'c-agent',
  source = '',
  maxQuanta = 8,
  wmTopic = 'wm',
  domain = 'os',
  deviceKey = null,
} = {}) {
  let targetPid = pid;
  let targetTopic = topic;
  if (!targetPid || !targetTopic) {
    const wm = await session.query(wmTopic, { query: 'wm', arguments: {} }).catch(() => null);
    const list = Array.isArray(wm?.list) ? wm.list : Object.values(wm?.windows ?? {});
    const nbWin = windowId
      ? list.find(w => w.id === windowId)
      : list.find(w => w.kind === 'gui' && w.appName === 'notebook');
    if (nbWin?.pid) targetPid ??= nbWin.pid;
    if (nbWin?.procTopic) targetTopic ??= nbWin.procTopic;
    if (!targetTopic && targetPid) targetTopic = `proc-tree/${targetPid}`;
  }
  return notebookSandboxOp(session, {
    op: 'run',
    pid: targetPid,
    topic: targetTopic || 'procs',
    cell,
    source,
    maxQuanta,
    domain,
    deviceKey,
  });
}

/**
 * Diff or apply a declarative `chronolog-env/v1` manifest/lock (`packages`, `seeds`, `sql`, `policy`)
 * to the page's Wasm OS topic (`os/desktop` or `os/dev`). Defaults to `preview: true`!
 */
export async function pageEnvApply(session, {
  lock = null,
  topic = null,
  drive = 'vfs',
  sqlTopic = 'db',
  domain = 'os',
  prune = false,
  preview = true,
  operationId = null,
} = {}) {
  if (!lock || typeof lock !== 'object') {
    throw Object.assign(new Error('Expected a chronolog-env/v1 lock or manifest object.'), { code: 'invalid_env_lock' });
  }
  const osTopic = topic || (await discoverLogTools(session)).find(t => typeof t?.topic === 'string' && t.topic.startsWith('os/'))?.topic || 'os/desktop';
  const current = await session.query(osTopic, { query: 'environment', arguments: {} }).catch(() => null);
  const currentPkgs = current?.packages && typeof current.packages === 'object' ? current.packages : {};
  const desiredPkgs = lock.packages && typeof lock.packages === 'object' ? lock.packages : {};
  const addedPackages = [];
  const updatedPackages = [];
  const removedPackages = [];
  for (const [name, spec] of Object.entries(desiredPkgs)) {
    const desiredRef = typeof spec === 'string' ? spec : (spec?.ref ?? spec?.root ?? null);
    const curRef = typeof currentPkgs[name] === 'string' ? currentPkgs[name] : (currentPkgs[name]?.ref ?? currentPkgs[name]?.root ?? null);
    if (!curRef) addedPackages.push({ name, ref: desiredRef });
    else if (desiredRef && curRef !== desiredRef) updatedPackages.push({ name, from: curRef, to: desiredRef });
  }
  if (prune) {
    for (const name of Object.keys(currentPkgs)) {
      if (!Object.hasOwn(desiredPkgs, name)) removedPackages.push(name);
    }
  }
  const seeds = lock.seeds && typeof lock.seeds === 'object' ? Object.entries(lock.seeds) : [];
  const sqlStatements = Array.isArray(lock.sql) ? lock.sql.filter(s => typeof s === 'string' && s.trim()) : [];
  const plan = {
    topic: osTopic,
    preview: preview !== false,
    changed: addedPackages.length > 0 || updatedPackages.length > 0 || removedPackages.length > 0 || seeds.length > 0 || sqlStatements.length > 0 || Boolean(lock.policy),
    addedPackages,
    updatedPackages,
    removedPackages,
    seedPaths: seeds.map(([p]) => p),
    sqlCount: sqlStatements.length,
    hasPolicy: Boolean(lock.policy),
  };
  if (preview !== false || !plan.changed) return plan;

  const updates = [];
  if (addedPackages.length || updatedPackages.length || removedPackages.length || lock.policy) {
    updates.push({
      topic: osTopic,
      command: 'applyEnv',
      input: {
        command: 'applyEnv',
        arguments: {
          packages: desiredPkgs,
          ...(prune ? { prune: true } : {}),
          ...(lock.policy ? { policy: lock.policy } : {}),
          ...(current?.revision !== undefined ? { expectedRevision: current.revision } : {}),
        },
      },
    });
  }
  for (const [rawPath, text] of seeds) {
    const cleanPath = toVfsPath(rawPath);
    const exists = await session.query(drive, { query: 'stat', arguments: { path: cleanPath } }).catch(() => null);
    if (!exists) {
      updates.push({
        topic: drive,
        command: 'writeFile',
        input: { command: 'writeFile', arguments: { path: cleanPath, text: String(text) } },
      });
    }
  }
  if (sqlStatements.length > 0) {
    updates.push({
      topic: sqlTopic,
      command: 'execBatch',
      input: { command: 'execBatch', arguments: { statements: sqlStatements.map(sql => ({ sql })) } },
    });
  }
  if (!updates.length) return { ...plan, applied: false };
  const opId = typeof operationId === 'string' && operationId ? operationId : `env-apply.${globalThis.crypto.randomUUID()}`;
  const sub = await session.submit({ domain, operationId: opId, attest: true, updates });
  const done = await sub.materialized();
  if (typeof session.sync === 'function') await session.sync();
  if (done.outcome !== 'accepted') {
    throw Object.assign(new Error(`applyEnv refused: ${done.rejectionCode ?? 'refused'}`), { code: done.rejectionCode ?? 'env_apply_refused' });
  }
  return { ...plan, preview: false, applied: true, operationId: opId };
}

/**
 * Install or upgrade a WASI CLI binary (`kind: 'cli'`) into `os/<name>` `/pkg/<name>` OR a versioned
 * Wasm GUI app (`kind: 'gui'`) into `wm.installPackage` (with CAS content upload and `preview: true` default).
 */
export async function pagePackageInstall(session, {
  kind = 'cli',
  name,
  title = null,
  wasmBase64 = null,
  packageBase64 = null,
  base = null,
  remove = false,
  topic = null,
  wmTopic = 'wm',
  drive = 'vfs',
  domain = 'os',
  preview = true,
  operationId = null,
} = {}) {
  const cleanName = String(name || '').trim();
  if (!cleanName) throw Object.assign(new Error('Package name is required.'), { code: 'invalid_package' });
  if (kind === 'gui') {
    const pkgId = cleanName.startsWith('pkg-') ? cleanName : `pkg-${cleanName}`;
    if (!/^pkg-[a-z][a-z0-9-]{0,47}$/u.test(pkgId)) {
      throw Object.assign(new Error(`Invalid GUI package name "${pkgId}" (expected pkg-[a-z0-9-]+).`), { code: 'invalid_package' });
    }
    const bytes = remove ? new Uint8Array(0) : decodeBase64Bytes(packageBase64 || wasmBase64 || '');
    if (!remove && !bytes.byteLength) throw Object.assign(new Error('packageBase64 is required to install a GUI package.'), { code: 'invalid_package' });
    if (bytes.byteLength > 1048576) throw Object.assign(new Error('GUI package exceeds 1 MiB limit.'), { code: 'package_too_large' });
    const build = remove ? null : await sha256Hex(bytes);
    const plan = { kind: 'gui', name: pkgId, title: title || pkgId, build, bytes: bytes.byteLength, remove: Boolean(remove), preview: preview !== false };
    if (preview !== false) return plan;
    const updates = [];
    if (!remove) {
      const CHUNK = 180 * 1024;
      for (let offset = 0; offset < bytes.byteLength; offset += CHUNK) {
        const part = bytes.subarray(offset, Math.min(bytes.byteLength, offset + CHUNK));
        updates.push({
          topic: drive,
          command: 'writeFile',
          input: { command: 'writeFile', arguments: { path: `/system/packages/${build}/${offset / CHUNK}.bin`, base64: encodeBase64Bytes(part), encoding: 'base64' } },
        });
      }
    }
    updates.push({
      topic: wmTopic,
      command: 'installPackage',
      input: {
        command: 'installPackage',
        arguments: remove
          ? { name: pkgId, base, remove: true }
          : { name: pkgId, build, title: title || pkgId, base, bytes: bytes.byteLength },
      },
    });
    const opId = typeof operationId === 'string' && operationId ? operationId : `pkg-gui.${globalThis.crypto.randomUUID()}`;
    const sub = await session.submit({ domain, operationId: opId, attest: true, updates });
    const done = await sub.materialized();
    if (typeof session.sync === 'function') await session.sync();
    if (done.outcome !== 'accepted') {
      throw Object.assign(new Error(`installPackage refused: ${done.rejectionCode ?? 'refused'}`), { code: done.rejectionCode ?? 'install_refused' });
    }
    return { ...plan, preview: false, installed: true, operationId: opId };
  }

  // kind === 'cli': WASI CLI binary bound into os/<name> under /pkg/<name>
  if (!/^[a-zA-Z0-9._-]{1,64}$/u.test(cleanName)) {
    throw Object.assign(new Error(`Invalid CLI binary name "${cleanName}".`), { code: 'invalid_package' });
  }
  const osTopic = topic || (await discoverLogTools(session)).find(t => typeof t?.topic === 'string' && t.topic.startsWith('os/'))?.topic || 'os/desktop';
  const bytes = remove ? new Uint8Array(0) : decodeBase64Bytes(wasmBase64 || '');
  if (!remove && !bytes.byteLength) throw Object.assign(new Error('wasmBase64 is required to install a CLI WASI binary.'), { code: 'invalid_package' });
  const digest = remove ? null : await sha256Hex(bytes);
  const plan = { kind: 'cli', topic: osTopic, name: cleanName, targetPath: `/pkg/${cleanName}`, sha256: digest, bytes: bytes.byteLength, remove: Boolean(remove), preview: preview !== false };
  if (preview !== false) return plan;

  let ref = null;
  if (!remove) {
    if (typeof session.content?.put !== 'function') {
      throw Object.assign(new Error('Session does not support content.put for WASI binary upload.'), { code: 'content_unsupported' });
    }
    const stored = await session.content.put(bytes, { domain, deduplicate: true, mediaType: 'application/wasm' });
    ref = typeof stored === 'string' ? stored : (stored?.ref ?? `cas:sha256-${digest}`);
  }
  const opId = typeof operationId === 'string' && operationId ? operationId : `pkg-cli.${globalThis.crypto.randomUUID()}`;
  const sub = await session.submit({
    domain,
    operationId: opId,
    attest: true,
    updates: [{
      topic: osTopic,
      command: 'applyEnv',
      input: {
        command: 'applyEnv',
        arguments: remove
          ? { removePackages: [cleanName] }
          : { packages: { [cleanName]: ref } },
      },
    }],
  });
  const done = await sub.materialized();
  if (typeof session.sync === 'function') await session.sync();
  if (done.outcome !== 'accepted') {
    throw Object.assign(new Error(`CLI package install refused: ${done.rejectionCode ?? 'refused'}`), { code: done.rejectionCode ?? 'install_refused' });
  }
  return { ...plan, ref, preview: false, installed: true, operationId: opId };
}
