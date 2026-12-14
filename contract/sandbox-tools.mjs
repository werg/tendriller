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
