// SPDX-License-Identifier: MIT
/**
 * Live Agent Studio & VFS MCP tools for external coding agents (Claude, Cursor, Antigravity, CLI).
 *
 * Connects external agents directly into the multiplayer browser workspace:
 * - `page_vfs_read` / `page_vfs_tree` / `page_vfs_write`: direct VFS I/O (zero shell spawn)
 * - `page_presence_announce`: what the agent is doing, in its device's presence (`session.presence`)
 * - `page_proposal_create` / `page_proposal_list` / `page_proposal_decide`:
 *   branch-staged edits -> `/pkg/tendril-build` Oxc Wasm compile -> colored unified diff +
 *   sandboxed preview HTML -> live review card in every connected browser tab for 1-click Accept.
 */

const invalid = message => Object.assign(Error(message), { code: 'invalid_arguments' });
const fail = (code, message) => Object.assign(Error(message), { code });
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const str = maxLength => ({ type: 'string', maxLength });
const name = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$' };
const vfsPath = { type: 'string', pattern: '^/[^\\u0000]{0,1023}$' };
const opId = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.:#-]{0,95}$' };
const oneOf = (...values) => ({ type: 'string', enum: values });
const flag = { type: 'boolean' };
const tool = (toolName, description, properties, required = []) => ({
  name: toolName,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
});

export const studioTools = [
  tool(
    'page_vfs_read',
    'Read a file directly from the page VFS topic (default vfs) without spawning a shell.',
    { path: vfsPath, vfsTopic: name },
    ['path'],
  ),
  tool(
    'page_vfs_tree',
    'List files and directories recursively under a VFS path (default /shared) without spawning a shell.',
    { path: vfsPath, vfsTopic: name, maxEntries: { type: 'integer', minimum: 1, maximum: 500 } },
  ),
  tool(
    'page_vfs_write',
    'Write a text file directly to the page VFS topic. Preview (simulate) by default; pass preview:false and operationId for a live write.',
    { path: vfsPath, text: str(524288), mediaType: str(128), vfsTopic: name, preview: flag, operationId: opId },
    ['path', 'text'],
  ),
  tool(
    'page_presence_announce',
    'Show what this agent is doing in the page\'s presence (the people list of every open browser); signed, republished while the agent is connected, 0 log facts.',
    {
      phase: oneOf('idle', 'reading', 'editing', 'compiling', 'ready', 'accepted', 'rejected', 'focused'),
      label: str(64),
      summary: str(128),
      targetPath: vfsPath,
    },
    ['phase'],
  ),
  tool(
    'page_proposal_create',
    'Stage an agentic app edit under /shared/proposals/<id>, compile it with /pkg/tendril-build (Oxc Wasm), show its progress in the page presence, and open a live review card (diff + preview iframe) in connected browsers for 1-click Accept & Hot-Publish.',
    {
      title: str(160),
      summary: str(500),
      targetPath: vfsPath,
      content: str(524288),
      appDir: vfsPath,
      topic: name,
      vfsTopic: name,
      wmTopic: name,
      domain: name,
      actorLabel: str(64),
      operationId: opId,
    },
    ['title', 'targetPath', 'content'],
  ),
  tool(
    'page_proposal_list',
    'List open and decided Agent Studio proposals on the page along with the current live appRevision.',
    { wmTopic: name },
  ),
  tool(
    'page_proposal_decide',
    'Accept (promote staged edit to targetPath and bump appRevision across connected tabs) or reject an Agent Studio proposal.',
    {
      proposalId: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,64}$' },
      decision: oneOf('accept', 'reject'),
      vfsTopic: name,
      wmTopic: name,
      actorLabel: str(64),
      operationId: opId,
    },
    ['proposalId', 'decision'],
  ),
];

const schemas = new Map(studioTools.map(t => [t.name, t.inputSchema]));
export const isStudioTool = key => schemas.has(key);

function matches(value, schema) {
  if (schema.type === 'integer') return Number.isSafeInteger(value) && value >= schema.minimum && value <= schema.maximum;
  if (schema.type === 'boolean') return typeof value === 'boolean';
  return typeof value === 'string' &&
    (!schema.pattern || new RegExp(schema.pattern, 'u').test(value)) &&
    (!schema.maxLength || value.length <= schema.maxLength) &&
    (!schema.enum || schema.enum.includes(value));
}

function validate(key, args) {
  const schema = schemas.get(key);
  if (!schema || !plain(args) || schema.required.some(f => !Object.hasOwn(args, f)) ||
      Object.entries(args).some(([f, v]) => !Object.hasOwn(schema.properties, f) || !matches(v, schema.properties[f]))) {
    throw invalid('Invalid ' + key + ' arguments.');
  }
  if (key === 'page_vfs_write' && args.preview === false && !args.operationId) {
    throw invalid('Live VFS writes require a stable operationId.');
  }
}

function normalizeVfsPath(raw) {
  const clean = String(raw || '/').replace(/\/+/gu, '/').replace(/\/$/u, '') || '/';
  return clean.startsWith('/mnt/') ? clean.slice(4) : (clean === '/mnt' ? '/' : clean);
}

function toMountPath(raw) {
  const vfs = normalizeVfsPath(raw);
  return vfs === '/' ? '/mnt' : `/mnt${vfs}`;
}

/**
 * A proposal's staging tree mirrors its appDir, so a target nested under appDir is staged at its
 * relative path, not at `<stagingDir>/<file name>`. The window manager keeps only `targetPath` and
 * `stagingDir`, so `proposal.json` in the staging tree names the staged file for Accept.
 */
const PROPOSAL_MANIFEST = 'proposal.json';
const PROPOSAL_MANIFEST_FORMAT = 'tendriller-studio-proposal/v1';

async function stagedTargetPath(session, proposal, vfsTopic) {
  if (!proposal.stagingDir) return proposal.stagedPath ?? null;
  const dir = normalizeVfsPath(proposal.stagingDir);
  let manifest = null;
  try { manifest = JSON.parse((await readVfsText(session, `${dir}/${PROPOSAL_MANIFEST}`, vfsTopic)) ?? ''); } catch { /* older proposal */ }
  const staged = typeof manifest?.stagedPath === 'string' ? normalizeVfsPath(manifest.stagedPath) : null;
  if (manifest?.format === PROPOSAL_MANIFEST_FORMAT && manifest.targetPath === proposal.targetPath
      && staged?.startsWith(`${dir}/`) && !staged.split('/').includes('..')) return staged;
  // Proposals staged before the manifest, and Agent Studio's own, keep the target's file name at the root.
  return `${dir}/${proposal.targetPath?.split('/').pop() || 'page.tsx'}`;
}

async function readVfsText(session, path, vfsTopic = 'vfs') {
  const norm = normalizeVfsPath(path);
  const chunks = [];
  let offset = 0;
  const pageSize = 65_536;
  while (true) {
    const res = await session.query(vfsTopic, {
      query: 'readRange',
      arguments: { path: norm, offset, length: pageSize, encoding: 'base64' },
    }).catch(() => null);
    if (!res || typeof res !== 'object') return offset === 0 ? null : Buffer.concat(chunks).toString('utf8');
    if (typeof res.base64 === 'string') {
      const buf = Buffer.from(res.base64, 'base64');
      chunks.push(buf);
      offset += buf.length;
      if (buf.length < pageSize || (typeof res.totalSize === 'number' && offset >= res.totalSize)) break;
    } else if (typeof res.text === 'string') {
      return res.text;
    } else if (typeof res.content === 'string') {
      return res.content;
    } else {
      return offset === 0 ? null : Buffer.concat(chunks).toString('utf8');
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function listVfsTree(session, rootPath = '/shared', { vfsTopic = 'vfs', maxEntries = 200 } = {}) {
  const start = normalizeVfsPath(rootPath);
  const entries = [];
  const walk = async dir => {
    if (entries.length >= maxEntries) return;
    const listed = await session.query(vfsTopic, { query: 'readdir', arguments: { path: dir } }).catch(() => null);
    const items = Array.isArray(listed?.entries) ? listed.entries : (Array.isArray(listed) ? listed : []);
    for (const item of items) {
      if (entries.length >= maxEntries) break;
      const rawPath = typeof item === 'string' ? item : (item?.path ?? item?.name);
      if (!rawPath || rawPath === '.' || rawPath === '..') continue;
      const itemName = rawPath.includes('/') ? rawPath.slice(rawPath.lastIndexOf('/') + 1) : rawPath;
      if (!itemName || itemName === '.' || itemName === '..') continue;
      const childPath = rawPath.startsWith('/') ? rawPath : (dir === '/' ? `/${itemName}` : `${dir}/${itemName}`);
      const isDir = item?.type === 'dir' || item?.kind === 'dir' || item?.kind === 'directory' || item?.isDirectory === true;
      entries.push({ path: childPath, name: itemName, kind: isDir ? 'dir' : 'file', type: isDir ? 'dir' : 'file', size: item?.size ?? null });
      if (isDir) await walk(childPath);
    }
  };
  await walk(start);
  return entries;
}

async function ensureVfsParents(session, filePath, { vfsTopic = 'vfs', domain = 'os' } = {}) {
  const parts = normalizeVfsPath(filePath).split('/').filter(Boolean);
  let cur = '';
  for (let i = 0; i < parts.length - 1; i++) {
    cur += '/' + parts[i];
    const exists = await session.query(vfsTopic, { query: 'stat', arguments: { path: cur } }).catch(() => null);
    if (!exists) {
      const op = await session.submit({
        domain,
        operationId: `studio.mkdir.${cur.replace(/[^a-zA-Z0-9]/g, '_')}.${crypto.randomUUID().slice(0, 8)}`,
        updates: [{ topic: vfsTopic, command: 'mkdir', input: { command: 'mkdir', arguments: { path: cur } } }],
      });
      await op.materialized().catch(() => {});
    }
  }
}

async function writeVfsFile(session, path, text, { vfsTopic = 'vfs', domain = 'os', mediaType = 'text/plain', operationId } = {}) {
  const norm = normalizeVfsPath(path);
  await ensureVfsParents(session, norm, { vfsTopic, domain });
  const op = await session.submit({
    domain,
    operationId: operationId ?? `studio.write.${crypto.randomUUID()}`,
    updates: [{ topic: vfsTopic, command: 'writeFile', input: { command: 'writeFile', arguments: { path: norm, text, mediaType } } }],
  });
  return op.materialized();
}

/** Set this agent device's `who` and `activity` presence sections (the page session's one presence). */
async function sendPresence(session, { phase, label = 'MCP Agent', summary = '', targetPath = null }) {
  if (session.presence?.available !== true || typeof session.presence.section !== 'function') return false;
  await Promise.all([
    session.presence.set('who', { label: String(label).slice(0, 64), kind: 'agent' }),
    session.presence.set('activity', { phase, ...(targetPath ? { path: targetPath } : {}), ...(summary ? { summary: String(summary).slice(0, 128) } : {}) }),
  ]).catch(() => {});
  return true;
}

async function resolveOsTopic(session, requestedTopic) {
  if (requestedTopic) return requestedTopic;
  for (const candidate of ['os/desktop', 'os/commons', 'os/dev']) {
    const state = await session.query(candidate, null).catch(() => null);
    if (state && typeof state === 'object') return candidate;
  }
  return 'os/desktop';
}

async function runWmCommand(session, wmTopic, command, args, operationId) {
  const opIdVal = operationId ?? `studio.${command}.${crypto.randomUUID()}`;
  if (wmTopic === 'wm' && typeof session.command === 'function') {
    const op = await session.command(command, args, { operationId: opIdVal });
    return op.materialized();
  }
  const op = await session.submit({
    operationId: opIdVal,
    updates: [{ topic: wmTopic, command, input: { command, arguments: args } }],
  });
  return op.materialized();
}

export async function runStudioTool(session, key, args, { signal } = {}) {
  validate(key, args);
  signal?.throwIfAborted();

  if (key === 'page_vfs_read') {
    const vfsTopic = args.vfsTopic ?? 'vfs';
    const path = normalizeVfsPath(args.path);
    const [stat, text] = await Promise.all([
      session.query(vfsTopic, { query: 'stat', arguments: { path } }).catch(() => null),
      readVfsText(session, path, vfsTopic),
    ]);
    if (text === null && !stat) throw fail('vfs_not_found', `File not found in ${vfsTopic}: ${path}`);
    return { vfsTopic, path, stat, text };
  }

  if (key === 'page_vfs_tree') {
    const vfsTopic = args.vfsTopic ?? 'vfs';
    const path = normalizeVfsPath(args.path ?? '/shared');
    const entries = await listVfsTree(session, path, { vfsTopic, maxEntries: args.maxEntries ?? 200 });
    return { vfsTopic, path, count: entries.length, entries };
  }

  if (key === 'page_vfs_write') {
    const vfsTopic = args.vfsTopic ?? 'vfs';
    const path = normalizeVfsPath(args.path);
    const mediaType = args.mediaType ?? 'text/plain';
    const updates = [{ topic: vfsTopic, command: 'writeFile', input: { command: 'writeFile', arguments: { path, text: args.text, mediaType } } }];
    if (args.preview !== false) {
      const sim = await session.simulate({ updates });
      const accepted = sim.outcomes.length > 0 && sim.outcomes.every(o => o.outcome === 'accepted');
      return { vfsTopic, path, preview: true, accepted, outcomes: sim.outcomes };
    }
    const materialized = await writeVfsFile(session, path, args.text, { vfsTopic, mediaType, operationId: args.operationId });
    await session.sync?.().catch(() => {});
    return { vfsTopic, path, preview: false, operationId: args.operationId, materialized };
  }

  if (key === 'page_presence_announce') {
    const sent = await sendPresence(session, args);
    return { sent, durable: false, phase: args.phase, label: args.label ?? 'MCP Agent' };
  }

  if (key === 'page_proposal_list') {
    const wmTopic = args.wmTopic ?? 'wm';
    const wm = await session.query(wmTopic, { query: 'wm', arguments: {} }).catch(() => null);
    if (!wm) throw fail('wm_unavailable', `Window manager / studio topic "${wmTopic}" not found on this page.`);
    return {
      wmTopic,
      appRevision: wm.appRevision ?? 1,
      proposals: wm.proposalList ?? Object.values(wm.proposals ?? {}),
    };
  }

  if (key === 'page_proposal_decide') {
    const wmTopic = args.wmTopic ?? 'wm';
    const vfsTopic = args.vfsTopic ?? 'vfs';
    const label = args.actorLabel ?? 'MCP Agent';
    const wm = await session.query(wmTopic, { query: 'wm', arguments: {} }).catch(() => null);
    const proposal = wm?.proposals?.[args.proposalId];
    if (!proposal) throw fail('proposal_not_found', `Proposal "${args.proposalId}" not found.`);

    if (args.decision === 'accept') {
      const stagedPath = await stagedTargetPath(session, proposal, vfsTopic);
      const stagedText = stagedPath ? await readVfsText(session, stagedPath, vfsTopic) : null;
      if (stagedText === null) throw fail('proposal_staged_missing', `Staged file missing: ${stagedPath}`);
      await writeVfsFile(session, proposal.targetPath, stagedText, {
        vfsTopic,
        operationId: args.operationId ? `${args.operationId}.vfs` : undefined,
      });
      const mat = await runWmCommand(session, wmTopic, 'acceptProposal', { id: args.proposalId }, args.operationId);
      await sendPresence(session, { phase: 'accepted', label, summary: `Published ${proposal.title}`, targetPath: proposal.targetPath });
      await session.sync?.().catch(() => {});
      const nextWm = await session.query(wmTopic, { query: 'wm', arguments: {} }).catch(() => null);
      return {
        proposalId: args.proposalId,
        decision: 'accept',
        targetPath: proposal.targetPath,
        appRevision: nextWm?.appRevision ?? ((wm?.appRevision ?? 1) + 1),
        materialized: mat,
      };
    }

    const mat = await runWmCommand(session, wmTopic, 'rejectProposal', { id: args.proposalId }, args.operationId);
    await sendPresence(session, { phase: 'rejected', label, summary: `Rejected ${proposal.title}`, targetPath: proposal.targetPath });
    await session.sync?.().catch(() => {});
    return { proposalId: args.proposalId, decision: 'reject', materialized: mat };
  }

  // `page_proposal_create`: full end-to-end branch-staged agentic edit + Oxc Wasm build + live review card
  const vfsTopic = args.vfsTopic ?? 'vfs';
  const wmTopic = args.wmTopic ?? 'wm';
  const domain = args.domain ?? 'os';
  const label = args.actorLabel ?? 'MCP Agent';
  const targetPath = normalizeVfsPath(args.targetPath);
  const appDir = normalizeVfsPath(args.appDir ?? (targetPath.slice(0, targetPath.lastIndexOf('/')) || '/shared/app'));
  const proposalId = `prop-${crypto.randomUUID().slice(0, 8)}`;
  const stagingDir = `/shared/proposals/${proposalId}`;
  const relFile = targetPath.startsWith(appDir + '/') ? targetPath.slice(appDir.length + 1) : targetPath.split('/').pop();
  const stagedPath = `${stagingDir}/${relFile}`;
  const diffPath = `${stagingDir}/diff.patch`;
  const previewPath = `${stagingDir}/preview.html`;

  await sendPresence(session, { phase: 'editing', label, summary: args.title, targetPath });

  const [{ computeUnifiedDiff }, { buildPageOnSandbox }, { buildSelfContainedPreviewHtml }] = await Promise.all([
    import('@tendriller/core/view-protocol'),
    import('@tendriller/core/sandbox-build'),
    import('@tendriller/core/os-bridge'),
  ]);

  const beforeText = (await readVfsText(session, targetPath, vfsTopic)) ?? '';
  const diff = computeUnifiedDiff(beforeText, args.content, { path: targetPath.slice(1) });

  // Stage sibling files from appDir directly into stagingDir so `/pkg/tendril-build` and Agent Studio match 1:1
  const appFiles = await listVfsTree(session, appDir, { vfsTopic, maxEntries: 64 });
  for (const item of appFiles) {
    if (item.kind !== 'file') continue;
    const rel = item.path.startsWith(appDir + '/') ? item.path.slice(appDir.length + 1) : item.name;
    const dest = `${stagingDir}/${rel}`;
    const text = item.path === targetPath ? args.content : ((await readVfsText(session, item.path, vfsTopic)) ?? '');
    await writeVfsFile(session, dest, text, { vfsTopic, domain });
  }
  if (!appFiles.some(f => f.path === targetPath)) {
    await writeVfsFile(session, stagedPath, args.content, { vfsTopic, domain });
  }
  await writeVfsFile(session, diffPath, diff || '(no textual diff)', { vfsTopic, domain, mediaType: 'text/plain' });
  await writeVfsFile(session, `${stagingDir}/${PROPOSAL_MANIFEST}`, JSON.stringify({ format: PROPOSAL_MANIFEST_FORMAT, targetPath, stagedPath }), {
    vfsTopic, domain, mediaType: 'application/json',
  });

  await sendPresence(session, { phase: 'compiling', label, summary: 'Compiling with /pkg/tendril-build (Oxc Wasm)…', targetPath });
  signal?.throwIfAborted();

  const osTopic = await resolveOsTopic(session, args.topic);
  const t0 = Date.now();
  let built = null;
  let buildError = null;
  try {
    built = await buildPageOnSandbox(session, {
      topic: osTopic,
      domain,
      pageDir: toMountPath(stagingDir),
      outDir: `${toMountPath(stagingDir)}/dist`,
      preview: true,
      minify: true,
      lint: true,
    });
  } catch (err) {
    buildError = err?.message ?? String(err);
  }
  const durationMs = Date.now() - t0;

  let previewWritten = false;
  if (built?.ok) {
    const previewHtml = buildSelfContainedPreviewHtml(built);
    if (previewHtml) {
      await writeVfsFile(session, previewPath, previewHtml, { vfsTopic, domain, mediaType: 'text/html' });
      previewWritten = true;
    }
  }

  // Strip `cas:` prefix on informational digest strings so Chronolog's CAS referential-integrity gate stays happy
  const cleanTreeRoot = typeof built?.treeRoot === 'string'
    ? built.treeRoot.replace(/^cas:/u, '')
    : '';
  const totalBytes = built?.totalBytes ?? (Array.isArray(built?.entries)
    ? built.entries.reduce((sum, f) => sum + (f.bytes?.byteLength ?? 0), 0)
    : 0);
  const warnings = Array.isArray(built?.lintWarnings) ? built.lintWarnings : (Array.isArray(built?.warnings) ? built.warnings : []);
  const diagnostics = built?.ok
    ? (warnings.length ? `Oxc Wasm compile ok (${warnings.length} warning${warnings.length === 1 ? '' : 's'})` : 'Oxc Wasm compile + lint clean')
    : (buildError || built?.stderr || built?.stdout || 'build failed');

  const openMat = await runWmCommand(session, wmTopic, 'openProposal', {
    id: proposalId,
    title: args.title,
    summary: args.summary ?? `${label} proposed an edit to ${targetPath}`,
    author: label,
    targetPath,
    stagingDir,
    build: {
      ok: Boolean(built?.ok),
      totalBytes,
      treeRoot: cleanTreeRoot,
      diagnostics,
    },
  }, args.operationId);

  await sendPresence(session, {
    phase: 'ready',
    label,
    summary: built?.ok ? `Ready: ${args.title}` : `Build failed: ${args.title}`,
    targetPath,
  });
  await session.sync?.().catch(() => {});

  return {
    proposalId,
    title: args.title,
    targetPath,
    stagingDir,
    stagedPath,
    diffPath,
    previewPath: previewWritten ? previewPath : null,
    osTopic,
    diff,
    build: {
      ok: Boolean(built?.ok),
      totalBytes,
      durationMs,
      warnings,
      diagnostics,
      treeRoot: cleanTreeRoot,
      ...(buildError ? { error: buildError } : {}),
    },
    materialized: openMat,
  };
}
