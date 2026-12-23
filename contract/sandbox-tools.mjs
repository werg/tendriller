/**
 * Portable `chronolog-tool/v1` discovery, invocation, and on-sandbox page build helpers shared
 * across hosted Cloud MCP (`server/src/mcp-participant.ts`), local stdio MCP, CLI, and browsers.
 *
 * Zero `@chronolog/*` or `node:*` imports — operates purely against the session contract.
 */

/** @typedef {import('./sandbox-tools-types.mjs').SandboxBranchResult} SandboxBranchResult */
/** @typedef {import('./sandbox-tools-types.mjs').SandboxUpdate} SandboxUpdate */
/** @typedef {import('./sandbox-tools-types.mjs').SandboxOutcome} SandboxOutcome */
/** @typedef {import('./sandbox-tools-types.mjs').SandboxDomain} SandboxDomain */
/** @typedef {import('./sandbox-tools-types.mjs').SandboxContent} SandboxContent */
/** @typedef {import('./sandbox-tools-types.mjs').SandboxReader} SandboxReader */
/** @typedef {import('./sandbox-tools-types.mjs').SandboxBranch} SandboxBranch */
/** @typedef {import('./sandbox-tools-types.mjs').SandboxSession} SandboxSession */
/** @typedef {import('./sandbox-tools-types.mjs').SandboxWriter} SandboxWriter */
/** @typedef {import('./sandbox-tools-types.mjs').DesktopMeta} DesktopMeta */
/** @typedef {import('./sandbox-tools-types.mjs').DesktopPreviewStatus} DesktopPreviewStatus */
/** @typedef {import('./sandbox-tools-types.mjs').PackageInstall} PackageInstall */
/** @typedef {import('./sandbox-tools-types.mjs').DriveStat} DriveStat */
/** @typedef {import('./sandbox-tools-types.mjs').DriveChunk} DriveChunk */
/** @typedef {import('./sandbox-tools-types.mjs').SandboxCommandResult} SandboxCommandResult */
/** @typedef {import('./sandbox-tools-types.mjs').DriveCommand} DriveCommand */
/** @typedef {import('./sandbox-tools-types.mjs').OsTopicState} OsTopicState */
/** @typedef {import('./sandbox-tools-types.mjs').OsRunOutcome} OsRunOutcome */
/** @typedef {import('./sandbox-tools-types.mjs').EnvPackage} EnvPackage */
/** @typedef {import('./sandbox-tools-types.mjs').OsEnvironment} OsEnvironment */
/** @typedef {import('./sandbox-tools-types.mjs').EnvLock} EnvLock */
/** @typedef {import('./sandbox-tools-types.mjs').LogTool} LogTool */
/** @typedef {import('./sandbox-tools-types.mjs').InvokeLogToolOptions} InvokeLogToolOptions */
/** @typedef {import('./sandbox-tools-types.mjs').LogToolRun} LogToolRun */
/** @typedef {import('./sandbox-tools-types.mjs').OsCommandRun} OsCommandRun */
/** @typedef {import('./sandbox-tools-types.mjs').SandboxFile} SandboxFile */
/** @typedef {import('./sandbox-tools-types.mjs').SandboxSourceFiles} SandboxSourceFiles */
/** @typedef {import('./sandbox-tools-types.mjs').PreparedPublication} PreparedPublication */
/** @typedef {import('./sandbox-tools-types.mjs').PrepareEntries} PrepareEntries */
/** @typedef {import('./sandbox-tools-types.mjs').SandboxPageBuildOptions} SandboxPageBuildOptions */
/** @typedef {import('./sandbox-tools-types.mjs').SandboxPageBuildHooks} SandboxPageBuildHooks */
/** @typedef {import('./sandbox-tools-types.mjs').SandboxLintReport} SandboxLintReport */
/** @typedef {import('./sandbox-tools-types.mjs').SandboxLintFile} SandboxLintFile */
/** @typedef {import('./sandbox-tools-types.mjs').SandboxBuildReport} SandboxBuildReport */
/** @typedef {import('./sandbox-tools-types.mjs').SandboxBuildResult} SandboxBuildResult */
/** @typedef {import('./sandbox-tools-types.mjs').SandboxEdit} SandboxEdit */
/** @typedef {import('./sandbox-tools-types.mjs').CodeSymbol} CodeSymbol */
/** @typedef {import('./sandbox-tools-types.mjs').PageFsOptions} PageFsOptions */
/** @typedef {import('./sandbox-tools-types.mjs').PageFsResult} PageFsResult */
/** @typedef {import('./sandbox-tools-types.mjs').ProcRecord} ProcRecord */
/** @typedef {import('./sandbox-tools-types.mjs').TerminalJournal} TerminalJournal */
/** @typedef {import('./sandbox-tools-types.mjs').SandboxTopics} SandboxTopics */
/** @typedef {import('./sandbox-tools-types.mjs').KernelFrame} KernelFrame */
/** @typedef {import('./sandbox-tools-types.mjs').DesktopPoint} DesktopPoint */
/** @typedef {import('./sandbox-tools-types.mjs').DesktopWindow} DesktopWindow */
/** @typedef {import('./sandbox-tools-types.mjs').DesktopPackage} DesktopPackage */
/** @typedef {import('./sandbox-tools-types.mjs').DesktopState} DesktopState */
/** @typedef {import('./sandbox-tools-types.mjs').ExcalidrawShape} ExcalidrawShape */
/** @typedef {import('./sandbox-tools-types.mjs').ExcalidrawElement} ExcalidrawElement */

/** @import { SourceContentRef, SourceQueryAnswers } from './source-types.mjs' */

/** What the first command of a submission answered: its exit code and output. */
const runResult = (/** @type {Pick<import('./sandbox-tools-types.mjs').SandboxBranchResult, 'outcomes'>} */ { outcomes }) =>
  /** @type {OsRunOutcome | undefined} */ (outcomes?.[0]?.result)?.result ?? null;

export const CHRONOLOG_TOOL_FORMAT = 'chronolog-tool/v1';
export const SANDBOX_BUILD_PROTOCOL = 'tendriller-page-build/v3-wasm';
export const DEFAULT_SDK_IMPORTMAP_PATH = '/pkg/tendriller-sdk/lib/importmap.json';

const errorText = (/** @type {unknown} */ error) => /** @type {{ message?: string } | null | undefined} */ (error)?.message ?? String(error);

/** @type {Readonly<Record<string, string>>} */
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

/** @param {string} path @returns {string} */
export const publicationMediaType = path => PUBLICATION_TYPES[String(path).split('.').at(-1) ?? ''] ?? 'application/octet-stream';

/** @param {string} b64 @returns {Uint8Array} */
export function decodeBase64Bytes(b64) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(b64);
  if (typeof Buffer === 'function') return new Uint8Array(Buffer.from(b64, 'base64'));
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

import { DRIVE_FILE_LIST_FORMAT, buildVfsCasWriteFacts, buildVfsWriteTreeBatches, partitionWriteTreeEntries, resolveVfsBlobReader, resolveVfsBlobUploader } from './vfs-write-tree.mjs';
export { buildVfsCasWriteFacts, buildVfsWriteTreeBatches, partitionWriteTreeEntries, resolveVfsBlobReader, resolveVfsBlobUploader };

/** @param {Uint8Array} bytes @returns {string} */
export function encodeBase64Bytes(bytes) {
  if (typeof Buffer === 'function') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** A guest path (`/mnt/...`) as the drive's own. @param {string} osPath */
export function toVfsPath(osPath) {
  const norm = String(osPath).replace(/\/+/gu, '/').replace(/\/$/u, '') || '/';
  if (norm === '/mnt') return '/';
  if (norm.startsWith('/mnt/')) return norm.slice(4);
  return norm.startsWith('/') ? norm : `/${norm}`;
}

/** @param {unknown} arg */
export function shellQuote(arg) {
  return `'${String(arg).replace(/'/gu, `'\\''`)}'`;
}

/**
 * Resolve the target Chronolog domain for sandbox/desktop operations.
 * Supports both unified single-domain Desktop VMs (`'app'`) and legacy two-domain logs (`'os'`).
 * @param {SandboxTopics | null | undefined} session
 * @param {string | null} [explicitDomain]
 * @param {string | null} [topic]
 * @returns {string}
 */
export function resolveSandboxDomain(session, explicitDomain = null, topic = null) {
  if (typeof explicitDomain === 'string' && explicitDomain.trim()) return explicitDomain.trim();
  /** @type {Pick<SandboxSession, 'domainOfTopic' | 'genesis'> | null | undefined} */
  const s = session?.session ?? session;
  const fromTopic = (topic && s?.domainOfTopic?.(topic))
    || s?.domainOfTopic?.('vfs')
    || s?.domainOfTopic?.('wm');
  if (typeof fromTopic === 'string' && fromTopic) return fromTopic;
  const domains = session?.genesis?.domains ?? s?.genesis?.domains;
  if (Array.isArray(domains)) {
    if (topic) {
      const exact = domains.find(d => Array.isArray(d?.topics) && d.topics.includes(topic));
      if (exact?.domain) return exact.domain;
    }
    const byCore = domains.find(d => Array.isArray(d?.topics) && (d.topics.includes('vfs') || d.topics.includes('wm') || d.topics.includes('os/desktop')));
    if (byCore?.domain) return byCore.domain;
    const osDomain = domains.find(d => d?.domain === 'os');
    if (osDomain) return 'os';
    const def = domains.find(d => d?.isDefaultDomain);
    if (def?.domain) return def.domain;
  }
  return 'os';
}

/**
 * Discover every bound topic on `session` that exposes `chronolog-tool/v1`.
 * @param {SandboxTopics & Pick<SandboxReader, 'query'>} session
 * @returns {Promise<LogTool[]>}
 */
export async function discoverLogTools(session) {
  const bindings = session.session?.authority?.latest()?.registers?.bindings
    ?? session.authority?.latest()?.registers?.bindings
    ?? null;
  /** @type {{ topic: string, domain: string | null }[]} */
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
    /** @type {Pick<LogTool, 'format'> | null} */
    let desc = null;
    try {
      const a = /** @type {Partial<LogTool> | null} */ (await session.query(topic, { query: 'describe' }));
      if (a && typeof a === 'object' && a.format === CHRONOLOG_TOOL_FORMAT) desc = { ...a, format: a.format };
    } catch {}
    if (desc === null) {
      try {
        const b = /** @type {Partial<LogTool> | null} */ (await session.query(topic, { query: 'describe', arguments: {} }));
        if (b && typeof b === 'object' && b.format === CHRONOLOG_TOOL_FORMAT) desc = { ...b, format: b.format };
      } catch {}
    }
    if (desc === null) return null;
    return {
      topic,
      domain: domain ?? resolveSandboxDomain(session, null, topic),
      ...desc,
    };
  }));
  return described.filter(tool => tool !== null);
}

const MUTATING_BINS = new Set([
  'mkdir', 'rmdir', 'rm', 'mv', 'cp', 'touch', 'chmod', 'chown', 'ln', 'install', 'dd', 'tee',
  'patch', 'tar', 'unzip', 'zip', 'gzip', 'gunzip', 'xz', 'unxz', 'bzip2', 'bunzip2', 'zstd', 'unzstd', 'lz4', 'brotli',
  'dos2unix', 'unix2dos', 'make', 'cmake', 'ninja',
  'cc', 'clang', 'clang++', 'c++', 'gcc', 'g++', 'wcc', 'ld', 'wasm-ld', 'ar', 'ranlib', 'strip', 'objcopy',
]);
/** @type {Readonly<Record<string, ReadonlySet<string>>>} */
const MUTATING_SUBCMDS = {
  git: new Set(['init', 'clone', 'add', 'rm', 'mv', 'commit', 'checkout', 'switch', 'merge', 'rebase', 'reset', 'cherry-pick', 'revert', 'apply', 'stash', 'tag', 'branch', 'clean', 'config', 'pull', 'fetch']),
  npm: new Set(['install', 'i', 'ci', 'uninstall', 'update', 'init', 'pkg', 'link', 'unlink', 'prune']),
  pip: new Set(['install', 'uninstall', 'wheel']),
  pip3: new Set(['install', 'uninstall', 'wheel']),
  cargo: new Set(['build', 'check', 'test', 'run', 'init', 'new', 'add', 'remove', 'update', 'clean']),
  'tendril-build': new Set(['page', 'transpile', 'bundle']),
  oxc: new Set(['page', 'transpile', 'bundle']),
  'wasm-tools': new Set(['parse', 'strip']),
  chronolog: new Set(['pkg', 'preview', 'env']),
};

const CHRONOLOG_VIRTUAL_ROOTS = new Set(['src', 'db', 'www', 'proc', 'sys']);

/** Whether `path` targets the unified Chronolog POSIX / Plan 9 namespace (`/src`, `/db`, `/www`, `/proc`, `/sys`). @param {unknown} path */
export function isChronologVirtualPath(path) {
  const raw = String(path ?? '').trim();
  if (!raw.startsWith('/')) return false;
  const seg = raw.slice(1).split('/')[0];
  return CHRONOLOG_VIRTUAL_ROOTS.has(seg);
}

const SQL_MUTATING_RE = /\b(?:INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|REPLACE|VACUUM|ATTACH|DETACH)\b|\bPRAGMA\s+[A-Za-z_][A-Za-z0-9_]*\s*=/iu;

/**
 * Infer Chronolog topics written by a shell command via the unified POSIX / Plan 9 mounts
 * (`/src/...`, `/db/exec`, `/db/<topic>/exec`, writable `sqlite3 /db/<name>.sqlite`, `/sys/topics/<topic>/ctl`).
 * @param {string | null} [cmd]
 * @param {readonly unknown[] | null} [argv]
 * @param {string | null} [cwd]
 * @param {readonly string[] | null} [availableTopics]
 * @returns {string[]}
 */
export function inferChronologWriteTopics(cmd = null, argv = null, cwd = null, availableTopics = null) {
  /** @type {Set<string>} */
  const found = new Set();
  const text = Array.isArray(argv) ? argv.map(String).join(' ') : String(cmd ?? '');
  const available = Array.isArray(availableTopics) ? new Set(availableTopics) : null;
  const add = (/** @type {string | undefined} */ t) => {
    if (!t) return;
    if (available && !available.has(t)) return;
    found.add(t);
  };
  const hasWriteOp = likelyMutatingShellCommand(cmd, argv);
  const mayWriteControl = hasWriteOp || /\b(?:python3?|node|js)\b/u.test(text);
  const cwdStr = String(cwd ?? '');
  if (mayWriteControl) {
    for (const m of text.matchAll(/(?:^|[\s"'=<>])\/db\/(?:([A-Za-z0-9_.-]+)\/)?exec(?=$|[\s"'|;&])/gu)) {
      const t = m[1] || (available?.has('db') ? 'db' : available?.has('sql') ? 'sql' : 'db');
      add(t);
    }
  }
  const sqliteMutating = /\bsqlite3\b/u.test(text) && (
    SQL_MUTATING_RE.test(text) || /\s-i\b/u.test(text) || /<<|(?:^|\s)<\s*\S|\|\s*(?:\/pkg\/)?sqlite3\b/u.test(text)
  );
  if (sqliteMutating) {
    const dbNameRe = cwdStr === '/db' || cwdStr.startsWith('/db/')
      ? /(?:^|[\s"'=<>])(?:\/db\/)?([A-Za-z0-9_.-]+)\.sqlite(?=$|[\s"'|;&])/gu
      : /(?:^|[\s"'=<>])\/db\/([A-Za-z0-9_.-]+)\.sqlite(?=$|[\s"'|;&])/gu;
    for (const m of text.matchAll(dbNameRe)) {
      const name = m[1];
      const t = name === 'main' ? (available?.has('db') ? 'db' : available?.has('sql') ? 'sql' : 'db') : name;
      add(t);
    }
  }
  if (mayWriteControl) {
    for (const m of text.matchAll(/(?:^|[\s"'=<>])\/sys\/topics\/([A-Za-z0-9_./-]+)\/ctl(?=$|[\s"'|;&])/gu)) {
      add(m[1]);
    }
  }
  if (hasWriteOp && (/(?:^|[\s"'=<>])\/src(?:\/|$|[\s"'|;&])/u.test(text) || cwdStr === '/src' || cwdStr.startsWith('/src/'))) {
    if (available) {
      if (available.has('source')) add('source');
      else {
        const scoped = [...available].find(t => t.startsWith('source/'));
        if (scoped) add(scoped);
      }
    } else {
      found.add('source');
    }
  }
  return [...found].sort();
}

/**
 * Conservative static hint for whether a shell command is likely to mutate VFS or staged state.
 * Skipping the speculative `session.simulate()` pass on known-mutating compiler/build commands
 * avoids executing heavy Wasm toolchains (Clang, wcc, make, tendril-build) twice.
 * @param {string | null} [cmd]
 * @param {readonly unknown[] | null} [argv]
 * @returns {boolean}
 */
export function likelyMutatingShellCommand(cmd = null, argv = null) {
  if (Array.isArray(argv) && argv.length > 0) {
    const bin = String(argv[0]).split('/').at(-1) ?? '';
    if (MUTATING_BINS.has(bin)) return true;
    if (bin === 'sqlite3' && SQL_MUTATING_RE.test(argv.slice(1).map(String).join(' '))) return true;
    if (bin === 'sed' && argv.some(a => a === '-i' || String(a).startsWith('-i'))) return true;
    const sub = MUTATING_SUBCMDS[bin];
    if (sub && argv.length > 1 && sub.has(String(argv[1]))) return true;
    return false;
  }
  const text = String(cmd ?? '').trim();
  if (!text) return false;
  // Shell output redirection (`>`, `>>`, `1>`, `2>`, `&>`, `>|`) excluding comparison ops / `/dev/null`.
  if (/(?:^|[\s\w])(?:[12&]?>[>|]?)\s*(?!\/dev\/null\b|&[12]\b)\S/u.test(text)) return true;
  for (const seg of text.split(/[;&|\n]/u)) {
    const tokens = seg.trim().split(/\s+/u).filter(Boolean);
    if (tokens.length === 0) continue;
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(tokens[idx])) idx++;
    if (idx >= tokens.length) continue;
    const bin = tokens[idx].split('/').at(-1) ?? '';
    if (MUTATING_BINS.has(bin)) return true;
    if (bin === 'sqlite3' && SQL_MUTATING_RE.test(seg)) return true;
    if (bin === 'sed' && tokens.slice(idx + 1).some(a => a === '-i' || a.startsWith('-i'))) return true;
    const sub = MUTATING_SUBCMDS[bin];
    if (sub && tokens[idx + 1] && sub.has(tokens[idx + 1])) return true;
  }
  return false;
}

/** Why a submission was refused: the update that failed says it, those rolled back with it do not. @param {readonly SandboxOutcome[] | null | undefined} outcomes */
export function refusalReason(outcomes) {
  const refused = outcomes?.filter(o => o.outcome !== 'accepted') ?? [];
  return (refused.find(o => o.reason !== 'ATOMIC_FACT_ROLLED_BACK' && o.reason !== 'ATOMIC_FACT_SKIPPED_AFTER_FAILURE') ?? refused[0])?.reason;
}

/**
 * Invoke any `chronolog-tool/v1` topic (`os/<name>`, `procs`, `proc/<id>`, `vm/<name>`).
 * Defaults to `preview: true` on an isolated ephemeral `session.branch({ domain })`.
 * @param {SandboxSession} session
 * @param {InvokeLogToolOptions} options
 * @returns {Promise<LogToolRun>}
 */
export async function invokeLogTool(session, {
  topic,
  domain = null,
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
  operationId = undefined,
}) {
  const resolvedDomain = resolveSandboxDomain(session, domain, topic);
  const isOs = topic.startsWith('os/');
  const isVm = topic.startsWith('vm/');
  const isOsOrVm = isOs || isVm;
  const isProcTree = !isOsOrVm && (command === 'spawn' || command === 'step' || command === 'deliver' || command === 'signal' || command === 'fork');
  const opId = typeof operationId === 'string' && operationId ? operationId : `tool.${globalThis.crypto.randomUUID()}`;

  const domainTopics = session.genesis?.domains?.find?.(d => d.domain === resolvedDomain)?.topics ?? null;
  const inferredWrites = isOs && command === 'run'
    ? inferChronologWriteTopics(cmd, argv, cwd, domainTopics)
    : [];
  const effectiveWrites = [...new Set([...writes, ...inferredWrites])];

  /** @type {Readonly<Record<string, unknown>>} */
  let payload;
  if (isOsOrVm && command === 'run' && input === undefined) {
    payload = {
      command: {
        ...(Array.isArray(argv) ? { argv: argv.map(String) } : { cmd: String(cmd ?? '') }),
        ...(typeof cwd === 'string' ? { cwd } : {}),
        ...(typeof stdin === 'string' ? { stdin } : {}),
      },
      ...(effectiveWrites.length > 0 ? { writes: effectiveWrites } : {}),
    };
  } else if (isProcTree && input !== undefined && input.command === undefined) {
    payload = { command, arguments: input };
  } else {
    payload = input ?? {};
  }

  const updates = [
    { topic, command, input: payload },
    ...(isOsOrVm && command === 'run'
      ? [drive, ...effectiveWrites].filter(Boolean).map(t => ({
          topic: t,
          command: 'applyFrom',
          input: { command: 'applyFrom', arguments: { topic } },
        }))
      : []),
  ];

  if (preview) {
    const branch = await session.branch({ domain: resolvedDomain });
    try {
      const res = await branch.submit({ operationId: opId, updates });
      const topicState = /** @type {OsTopicState | null} */ (res.states?.[topic] ?? await branch.query(topic, null).catch(() => null));
      const latestResult = runResult(res);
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

  const shouldTryEphemeral = isOs && command === 'run' && typeof session.simulate === 'function' && (
    ephemeral === 'always' ||
    ((ephemeral === 'auto' || ephemeral === 'smart') && !likelyMutatingShellCommand(cmd, argv))
  );
  if (shouldTryEphemeral && session.simulate) {
    const sim = await session.simulate({ updates });
    const topicState = /** @type {OsTopicState | null | undefined} */ (sim.states?.[topic]);
    const allAccepted = Array.isArray(sim.outcomes) && sim.outcomes.length > 0 && sim.outcomes.every(o => o.outcome === 'accepted');
    const modified = allAccepted && (
      (Array.isArray(topicState?.driveOutput?.commands) && topicState.driveOutput.commands.length > 0) ||
      (topicState?.staged?.topics && Object.keys(topicState.staged.topics).length > 0)
    );
    if (ephemeral === 'always' || !modified) {
      const latestResult = runResult(sim);
      return {
        preview: false,
        ephemeral: true,
        modified: false,
        accepted: allAccepted,
        rejectionCode: allAccepted ? null : refusalReason(sim.outcomes) ?? 'refused',
        topic,
        operationId: opId,
        result: allAccepted ? latestResult : null,
      };
    }
  }

  const effectiveAttest = attest ?? (isVm ? 'deferred' : true);
  const op = await session.submit({ domain: resolvedDomain, operationId: opId, attest: effectiveAttest, updates });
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
    const found = /** @type {{ result?: SandboxCommandResult | null } | null} */ (await session.query(topic, { query: 'result', operationId: opId }).catch(() => null));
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

/**
 * Resolve the active `os/<name>` Chronolog OS topic on `session`.
 * Checks explicit topic first, then authority bindings, then `discoverLogTools(session)`.
 * Returns `null` when no OS topic is bound (unlike `resolveOsTopic`, which throws).
 * @param {SandboxTopics & Pick<SandboxReader, 'query'>} session
 * @param {string | null} [explicitTopic]
 * @returns {Promise<string | null>}
 */
export async function findOsTopic(session, explicitTopic = null) {
  if (typeof explicitTopic === 'string' && explicitTopic.trim()) return explicitTopic.trim();
  const bindings = session?.session?.authority?.latest?.()?.registers?.bindings
    ?? session?.authority?.latest?.()?.registers?.bindings
    ?? null;
  if (bindings && typeof bindings.keys === 'function') {
    for (const name of bindings.keys()) {
      if (typeof name === 'string' && name.startsWith('os/')) return name;
    }
  }
  const tools = await discoverLogTools(session).catch(() => []);
  const osTool = (Array.isArray(tools) ? tools : []).find(t => typeof t?.topic === 'string' && t.topic.startsWith('os/'));
  return osTool?.topic ?? null;
}

/** @param {SandboxTopics & Pick<SandboxReader, 'query'>} session @param {string | null} [topic] */
async function resolveOsTopic(session, topic) {
  const found = await findOsTopic(session, topic);
  if (!found) {
    throw Object.assign(new Error('No os/<name> Wasm OS topic is bound on this page.'), { code: 'os_topic_missing' });
  }
  return found;
}

/**
 * Run one command on an OS topic, keeping the drive writes it staged. With `isBranch` the target is a branch.
 * @param {SandboxSession | SandboxBranch} target
 * @param {{ topic: string, domain?: string, drive?: string, cmd?: string, argv?: readonly unknown[], isBranch?: boolean, applyDrive?: boolean }} options
 * @returns {Promise<OsCommandRun>}
 */
export async function execOsCmd(target, { topic, domain, drive, cmd, argv, isBranch, applyDrive = true }) {
  const opId = `build.${globalThis.crypto.randomUUID()}`;
  const commandInput = Array.isArray(argv) ? { argv: argv.map(String) } : { cmd };
  const updates = [
    { topic, command: 'run', input: { command: commandInput } },
    ...(applyDrive && drive ? [{ topic: drive, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } }] : []),
  ];
  if (isBranch) {
    const res = await /** @type {SandboxBranch} */ (target).submit({ operationId: opId, updates });
    const topicState = /** @type {OsTopicState | null} */ (res.states?.[topic] ?? await target.query(topic, null).catch(() => null));
    const result = runResult(res);
    const rejectionCode = res.accepted ? null : (refusalReason(res.outcomes) ?? 'refused');
    return {
      accepted: res.accepted,
      rejectionCode,
      result,
      driveCommands: Array.isArray(topicState?.driveOutput?.commands) ? topicState.driveOutput.commands : [],
    };
  }
  const session = /** @type {SandboxSession} */ (target);
  const op = await session.submit({ domain, operationId: opId, attest: true, updates });
  const done = await op.materialized();
  if (typeof session.sync === 'function') await session.sync();
  const [found, topicState] = /** @type {[{ result?: SandboxCommandResult | null } | null, OsTopicState | null]} */ (await Promise.all([
    session.query(topic, { query: 'result', operationId: opId }).catch(() => null),
    session.query(topic, null).catch(() => null),
  ]));
  return {
    accepted: done.outcome === 'accepted',
    rejectionCode: done.rejectionCode ?? null,
    result: found?.result ?? null,
    driveCommands: Array.isArray(topicState?.driveOutput?.commands) ? topicState.driveOutput.commands : [],
  };
}

/**
 * Write a build's source files under its page folder.
 * @param {SandboxSession | SandboxBranch} target
 * @param {{ domain: string, drive: string, pageDir: string, sourceFiles: SandboxSourceFiles, isBranch: boolean, blobHost?: SandboxReader | null }} options
 */
async function stageSourceFiles(target, { domain, drive, pageDir, sourceFiles, isBranch, blobHost = null }) {
  const baseVfs = toVfsPath(pageDir);
  const refusedStage = (/** @type {string | null | undefined} */ reason) => Object.assign(new Error(`The source files could not be written to the page drive (${reason ?? 'refused'}).`), { code: 'sandbox_stage_refused', reason: reason ?? 'refused' });
  /** @param {readonly SandboxUpdate[]} updates @param {readonly string[] | null} [content] */
  const flush = async (updates, content = null) => {
    if (updates.length === 0) return;
    const opId = `stage.${globalThis.crypto.randomUUID()}`;
    if (isBranch) {
      const res = await /** @type {SandboxBranch} */ (target).submit({ operationId: opId, ...(content?.length ? { content } : {}), updates });
      if (!res?.accepted) throw refusedStage(refusalReason(res?.outcomes));
    } else {
      const op = await /** @type {SandboxSession} */ (target).submit({ domain, operationId: opId, attest: true, ...(content?.length ? { content } : {}), updates });
      const done = await op.materialized();
      if (done?.outcome !== 'accepted') throw refusedStage(done?.rejectionCode);
    }
  };

  /** @type {import('./vfs-write-tree.mjs').VfsWriteEntry[]} */
  let remainingEntries = Object.entries(sourceFiles).map(([rel, content]) => {
    const cleanRel = String(rel).replace(/^\/+/u, '');
    const fullVfs = baseVfs === '/' ? `/${cleanRel}` : `${baseVfs}/${cleanRel}`;
    return content instanceof Uint8Array ? { path: fullVfs, bytes: content } : { path: fullVfs, text: String(content) };
  });

  // Fast CAS path for bulk staging and large individual files (>= 24 KiB).
  const putBlob = await resolveVfsBlobUploader(blobHost ?? target, { domain });
  if (putBlob) {
    const checkDirExists = async (/** @type {string} */ dirPath) => {
      const st = /** @type {DriveStat | null} */ (await target.query(drive, { query: 'stat', arguments: { path: dirPath } }).catch(() => null));
      return Boolean(st);
    };
    const { facts, inlineEntries } = await buildVfsCasWriteFacts(remainingEntries, {
      putBlob,
      vfsTopic: drive,
      checkDirExists,
    });
    for (const fact of facts) {
      await flush(fact.updates, fact.hashes);
    }
    remainingEntries = inlineEntries;
  }

  const synced = async () => {
    if (!isBranch && 'sync' in target && typeof target.sync === 'function') await target.sync();
  };
  if (remainingEntries.length === 0) {
    await synced();
    return;
  }

  /** @type {Set<string>} */
  const dirs = new Set();
  /** @type {{ bytes: number, update: SandboxUpdate }[]} */
  const pending = [];
  const addParents = (/** @type {string} */ vfsPath) => {
    const parts = vfsPath.split('/').filter(Boolean);
    for (let i = 1; i < parts.length; i++) {
      const dir = '/' + parts.slice(0, i).join('/');
      if (!dirs.has(dir)) {
        dirs.add(dir);
        pending.push({
          bytes: dir.length + 64,
          update: { topic: drive, command: 'mkdir', input: { command: 'mkdir', arguments: { path: dir, parents: true } } },
        });
      }
    }
  };
  if (baseVfs !== '/') {
    dirs.add(baseVfs);
    pending.push({
      bytes: baseVfs.length + 64,
      update: { topic: drive, command: 'mkdir', input: { command: 'mkdir', arguments: { path: baseVfs, parents: true } } },
    });
  }
  const MAX_BATCH_BYTES = 128 * 1024;
  const MAX_BATCH_UPDATES = 20;
  for (const entry of remainingEntries) {
    const fullVfs = entry.path;
    addParents(fullVfs);
    const body = entry.bytes !== undefined ? { base64: encodeBase64Bytes(entry.bytes) } : { text: entry.text ?? '' };
    const args = { path: fullVfs, ...body, parents: true };
    pending.push({
      bytes: fullVfs.length + (body.base64 ?? body.text ?? '').length + 64,
      update: { topic: drive, command: 'writeFile', input: { command: 'writeFile', arguments: args } },
    });
  }
  if (pending.length === 0) return;
  /** @type {SandboxUpdate[]} */
  let batch = [];
  let batchBytes = 0;
  for (const item of pending) {
    if (batch.length > 0 && (batch.length >= MAX_BATCH_UPDATES || batchBytes + item.bytes > MAX_BATCH_BYTES)) {
      await flush(batch);
      batch = [];
      batchBytes = 0;
    }
    batch.push(item.update);
    batchBytes += item.bytes;
  }
  await flush(batch);
  await synced();
}

/**
 * A source file's symbols, from the builder's AST.
 * @param {SandboxSession} session
 * @param {{ topic?: string, domain?: string | null, path: string }} options
 */
export async function inspectPageAstOnSandbox(session, { topic = undefined, domain = null, path }) {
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
  return { ok: true, topic: osTopic, path, ast: /** @type {unknown} */ (JSON.parse(run.result.stdout ?? '')) };
}

/** @param {unknown} rawLint @returns {SandboxLintReport | null} */
function normalizeLintReport(rawLint) {
  if (!rawLint || typeof rawLint !== 'object') return null;
  const lint = /** @type {SandboxLintReport} */ (rawLint);
  const files = Array.isArray(lint.files) ? lint.files : [];
  const builtins = [...new Set(files.flatMap(f => Array.isArray(f.builtins) ? f.builtins : []))].sort();
  const diagnostics = files.flatMap(f => Array.isArray(f.violations) ? f.violations.map(v => ({ path: f.path, ...v })) : []);
  return { ...lint, builtins, diagnostics };
}

/**
 * Core portable on-sandbox Tendriller page build runner (`tendriller-page-build/v3-wasm`).
 * `prepareEntries(entries)` builds `{ files, assets, treeRoot, tree, blobs }`.
 *
 * Optimizations:
 * - Combines `domain.mjs` reducer lint and page build into a single `tendril-build page --lint` boot.
 * - Uses `--incremental` on persistent builds so unchanged files are reused without re-parsing or VFS churn.
 * - In `preview: true` mode, skips `vfs.applyFrom` completely and reads emitted bytes straight from
 *   `os/<name>` `driveOutput.commands` (zero VFS fold fuel and zero per-file VFS readback RPCs).
 * @param {SandboxSession | SandboxBranch} session on a branch, a preview builds on it
 * @param {SandboxPageBuildOptions} options
 * @param {SandboxPageBuildHooks} hooks
 * @returns {Promise<SandboxBuildResult>}
 */
export async function runSandboxPageBuild(session, {
  topic = undefined,
  domain = null,
  drive = 'vfs',
  pageDir = '/mnt',
  outDir = '/mnt/dist',
  importmapPath = DEFAULT_SDK_IMPORTMAP_PATH,
  minify = true,
  lint = true,
  lintOnly = false,
  incremental = undefined,
  preview = true,
  sourceFiles = null,
} = {}, { prepareEntries, persistCas = null, readBranchRefs = null }) {
  const started = Date.now();
  const osTopic = await resolveOsTopic(session, topic);
  const resolvedDomain = resolveSandboxDomain(session, domain, osTopic);
  // A page that builds on others (tendril.json "upstream") is staged composed: `/src` holds its own files only
  const fromSource = !sourceFiles && /^(?:auto|\/src\/?)$/u.test(pageDir);
  if (sourceFiles || fromSource) {
    const { composeSessionFiles } = await import('./source-upstreams.mjs');
    sourceFiles = await composeSessionFiles(session, sourceFiles, { head: fromSource });
    if (fromSource && sourceFiles) pageDir = '/mnt/src';
  }
  // A branch cannot branch again: a preview given one builds on it, and leaves it open
  const ownsBranch = preview && 'branch' in session;
  const branch = ownsBranch ? await session.branch({ domain: resolvedDomain }) : preview ? /** @type {SandboxBranch} */ (session) : null;
  const target = branch ?? session;
  try {
    if (sourceFiles && typeof sourceFiles === 'object' && Object.keys(sourceFiles).length > 0) {
      await stageSourceFiles(target, { domain: resolvedDomain, drive, pageDir, sourceFiles, isBranch: preview, blobHost: session });
    }

    let resolvedPageDir = pageDir;
    if (resolvedPageDir === 'auto' && (!sourceFiles || Object.keys(sourceFiles).length === 0)) {
      const probe = await execOsCmd(target, {
        topic: osTopic,
        domain: resolvedDomain,
        drive,
        cmd: 'if [ -f /src/tendril.json ]; then echo /src; elif [ -f /mnt/src/tendril.json ]; then echo /mnt/src; elif [ -f /mnt/shared/app/tendril.json ]; then echo /mnt/shared/app; else echo /mnt; fi',
        isBranch: preview,
        applyDrive: false,
      });
      resolvedPageDir = String(probe.result?.stdout ?? '').trim() || '/mnt';
    }
    const cleanPageDir = resolvedPageDir.replace(/\/+$/u, '');
    let domainOsPath = null;
    if (lint !== false) {
      if (isChronologVirtualPath(cleanPageDir)) {
        const probe = await execOsCmd(target, {
          topic: osTopic,
          domain: resolvedDomain,
          drive,
          cmd: `[ -f ${shellQuote(`${cleanPageDir}/domain.mjs`)} ] && echo yes || true`,
          isBranch: preview,
          applyDrive: false,
        });
        if (String(probe.result?.stdout ?? '').trim() === 'yes') domainOsPath = `${cleanPageDir}/domain.mjs`;
      } else {
        const domainVfs = toVfsPath(`${cleanPageDir}/domain.mjs`);
        const domainStat = /** @type {DriveStat | null} */ (await target.query(drive, { query: 'stat', arguments: { path: domainVfs } }).catch(() => null));
        if (domainStat) domainOsPath = `${cleanPageDir}/domain.mjs`;
      }
    }

    if (lintOnly) {
      /** @type {SandboxLintReport | null} */
      let lintResult = null;
      if (domainOsPath) {
        const lintRun = await execOsCmd(target, {
          topic: osTopic,
          domain: resolvedDomain,
          drive,
          argv: ['tendril-build', 'lint', domainOsPath],
          isBranch: preview,
          applyDrive: false,
        });
        try { lintResult = normalizeLintReport(JSON.parse(lintRun.result?.stdout ?? 'null')); } catch {}
        if (!lintRun.accepted || lintRun.result?.exitCode !== 0 || lintResult?.ok === false) {
          return {
            ok: false,
            protocol: SANDBOX_BUILD_PROTOCOL,
            stage: 'lint',
            topic: osTopic,
            pageDir,
            preview,
            buildMs: Date.now() - started,
            rejectionCode: lintRun.rejectionCode ?? null,
            lint: lintResult ?? { ok: false, stderr: lintRun.result?.stderr ?? '' },
          };
        }
      }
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

    const useIncremental = incremental !== undefined ? Boolean(incremental) : !preview;
    // Check once if the importmap package is installed on os/<name> so we can invoke `tendril-build` directly via argv (no `sh -c` wrapper!).
    let hasImportmap = false;
    let useDirectArgv = false;
    if (!importmapPath) {
      useDirectArgv = true;
    } else if (importmapPath.startsWith('/pkg/')) {
      const pkgName = importmapPath.slice(5).split('/')[0];
      const osEnv = /** @type {OsEnvironment | null} */ (await target.query(osTopic, { query: 'environment' }).catch(() => null));
      if (osEnv?.packages && Object.hasOwn(osEnv.packages, pkgName)) {
        hasImportmap = true;
        useDirectArgv = true;
      }
    } else if (importmapPath.startsWith('/mnt/')) {
      const st = /** @type {DriveStat | null} */ (await target.query(drive, { query: 'stat', arguments: { path: toVfsPath(importmapPath) } }).catch(() => null));
      hasImportmap = Boolean(st && st.kind === 'file');
      useDirectArgv = true;
    }

    const argv = ['tendril-build', 'page', cleanPageDir, '--out', outDir];
    if (minify !== false) argv.push('--minify');
    if (useIncremental) argv.push('--incremental');
    if (domainOsPath) argv.push('--lint', domainOsPath);
    if (useDirectArgv && hasImportmap && importmapPath) argv.push('--importmap', importmapPath);

    const canSkipBranchVfsApply = Boolean(typeof readBranchRefs === 'function' && typeof branch?.exportCas === 'function');
    const buildRun = useDirectArgv
      ? await execOsCmd(target, {
          topic: osTopic,
          domain: resolvedDomain,
          drive,
          argv,
          isBranch: preview,
          applyDrive: !canSkipBranchVfsApply,
        })
      : await execOsCmd(target, {
          topic: osTopic,
          domain: resolvedDomain,
          drive,
          cmd: `if test -f ${shellQuote(importmapPath)}; then ${argv.map(shellQuote).join(' ')} --importmap ${shellQuote(importmapPath)}; else ${argv.map(shellQuote).join(' ')}; fi`,
          isBranch: preview,
          applyDrive: !canSkipBranchVfsApply,
        });

    /** @type {SandboxBuildReport | null} */
    let report = null;
    try { report = JSON.parse(buildRun.result?.stdout ?? 'null'); } catch {}
    let lintResult = report?.lint ? normalizeLintReport(report.lint) : null;

    if (!buildRun.accepted || buildRun.result?.exitCode !== 0 || report?.ok === false) {
      return {
        ok: false,
        protocol: SANDBOX_BUILD_PROTOCOL,
        stage: report?.stage === 'lint' ? 'lint' : 'build',
        topic: osTopic,
        pageDir: cleanPageDir,
        outDir,
        preview,
        buildMs: Date.now() - started,
        rejectionCode: buildRun.rejectionCode ?? null,
        exitCode: buildRun.result?.exitCode ?? 1,
        stderr: buildRun.result?.stderr ?? '',
        stdout: buildRun.result?.stdout ?? '',
        lint: lintResult,
      };
    }

    // Fallback for older installed `tendril-build.wasm` binaries that do not support combined `--lint`:
    if (domainOsPath && lintResult === null) {
      const lintRun = await execOsCmd(target, {
        topic: osTopic,
        domain: resolvedDomain,
        drive,
        argv: ['tendril-build', 'lint', domainOsPath],
        isBranch: preview,
        applyDrive: false,
      });
      try { lintResult = normalizeLintReport(JSON.parse(lintRun.result?.stdout ?? 'null')); } catch {}
      if (!lintRun.accepted || lintRun.result?.exitCode !== 0 || lintResult?.ok === false) {
        return {
          ok: false,
          protocol: SANDBOX_BUILD_PROTOCOL,
          stage: 'lint',
          topic: osTopic,
          pageDir,
          outDir,
          preview,
          buildMs: Date.now() - started,
          rejectionCode: lintRun.rejectionCode ?? null,
          lint: lintResult ?? { ok: false, stderr: lintRun.result?.stderr ?? '' },
        };
      }
    }

    const vfsOutBase = toVfsPath(outDir);
    const outPrefix = vfsOutBase === '/' ? '/' : `${vfsOutBase}/`;
    const relPaths = Object.keys(report?.files ?? {}).sort();

    // Fast path: index files written directly by this build's `driveOutput.commands` (both per-file
    // `writeFile` and bulk Merkle `writeTree`) so we avoid redundant VFS `stat` + `readRange` roundtrips
    // (and in `preview: true`, skip `vfs.applyFrom` altogether!).
    /** @type {Map<string, NonNullable<DriveCommand['arguments']>>} */
    const emittedWrites = new Map();
    /** @type {string[]} */
    const blobHashes = [];
    /** @type {{ prefix: string, hash: string }[]} */
    const treeRefs = [];
    for (const cmd of buildRun.driveCommands ?? []) {
      if (cmd?.command === 'writeFile' && typeof cmd.arguments?.path === 'string' && cmd.arguments.path.startsWith(outPrefix)) {
        const rel = cmd.arguments.path.slice(outPrefix.length);
        emittedWrites.set(rel, cmd.arguments);
        const ref = cmd.arguments.casRef ?? cmd.arguments.ref;
        if (typeof ref === 'string' && /^cas:sha256-[0-9a-f]{64}$/u.test(ref)) {
          blobHashes.push(ref.slice('cas:sha256-'.length));
        }
      } else if (cmd?.command === 'writeTree' && typeof cmd.arguments?.path === 'string' && typeof cmd.arguments?.tree === 'string' && /^cas:sha256-[0-9a-f]{64}$/u.test(cmd.arguments.tree)) {
        const treePath = cmd.arguments.path.replace(/\/+$/u, '') || '/';
        if (treePath === vfsOutBase || treePath.startsWith(outPrefix)) {
          const prefix = treePath === vfsOutBase ? '' : treePath.slice(outPrefix.length);
          treeRefs.push({ prefix, hash: cmd.arguments.tree.slice('cas:sha256-'.length) });
        }
      }
    }
    const unpacked = (typeof readBranchRefs === 'function' && (blobHashes.length > 0 || treeRefs.length > 0))
      ? await readBranchRefs(branch, { blobHashes: [...new Set(blobHashes)], treeRefs }).catch(() => null)
      : null;

    const contentApi = target.content ?? session.content;
    /** @type {SandboxFile[]} */
    const entries = new Array(relPaths.length);
    /** @type {{ i: number, relPath: string, written: DriveCommand['arguments'] }[]} */
    const missing = [];
    for (let i = 0; i < relPaths.length; i++) {
      const relPath = relPaths[i];
      let bytes = unpacked?.files?.get(relPath) ?? null;
      const written = emittedWrites.get(relPath);
      if (!bytes && written) {
        const ref = written.casRef ?? written.ref;
        if (typeof written.base64 === 'string') {
          bytes = decodeBase64Bytes(written.base64);
        } else if (typeof written.text === 'string') {
          bytes = UTF8_ENCODER.encode(written.text);
        } else if (typeof ref === 'string' && /^cas:sha256-[0-9a-f]{64}$/u.test(ref)) {
          bytes = unpacked?.blobs?.get(ref.slice('cas:sha256-'.length)) ?? null;
        }
      }
      if (bytes) {
        entries[i] = { path: relPath, bytes, type: publicationMediaType(relPath) };
      } else {
        missing.push({ i, relPath, written });
      }
    }

    if (missing.length > 0) {
      // Batch-stat reused incremental outputs on one consistent readView when available.
      /** @type {Map<number, DriveStat>} */
      const statsByIdx = new Map();
      const needStat = missing.filter(m => !m.written?.casRef && !m.written?.ref);
      if (needStat.length > 1 && !branch && 'readView' in session && typeof session.readView === 'function') {
        const view = await session.readView().catch(() => null);
        if (view) {
          try {
            if (typeof view.queryMany === 'function') {
              for (let off = 0; off < needStat.length; off += 32) {
                const slice = needStat.slice(off, off + 32);
                const res = await view.queryMany(slice.map(m => ({
                  topic: drive,
                  input: { query: 'stat', arguments: { path: vfsOutBase === '/' ? `/${m.relPath}` : `${vfsOutBase}/${m.relPath}` } },
                }))).catch(() => null);
                if (Array.isArray(res) && res.length === slice.length) {
                  for (let k = 0; k < slice.length; k++) {
                    const read = res[k];
                    if (read?.ok && read.value) statsByIdx.set(slice[k].i, /** @type {DriveStat} */ (read.value));
                  }
                }
              }
            }
          } finally {
            view.release?.();
          }
        }
      }

      const readBlob = await resolveVfsBlobReader(target?.cas ? target : session);
      const READ_CONCURRENCY = (target?.cas || session?.cas) ? 16 : 4;
      let nextIdx = 0;
      await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, missing.length) }, async () => {
        while (nextIdx < missing.length) {
          const { i, relPath, written } = missing[nextIdx++];
          /** @type {Uint8Array | null} */
          let bytes = null;
          const directRef = written?.casRef ?? written?.ref;
          const st = statsByIdx.get(i) ?? null;
          const ref = (typeof directRef === 'string' && /^cas:sha256-[0-9a-f]{64}$/u.test(directRef))
            ? directRef
            : (!st?.pageRoot && typeof st?.ref === 'string' && /^cas:sha256-[0-9a-f]{64}$/u.test(st.ref) ? st.ref : null);
          if (ref && readBlob) {
            bytes = await readBlob(ref.slice('cas:sha256-'.length)).catch(() => null);
          }
          if (!bytes) {
            const vfsPath = vfsOutBase === '/' ? `/${relPath}` : `${vfsOutBase}/${relPath}`;
            bytes = await readVfsBinary(target, drive, vfsPath, contentApi).catch(err => {
              throw Object.assign(new Error(`Missing built output file in VFS: ${vfsPath} (${errorText(err)})`), { code: 'sandbox_build_output_missing', cause: err });
            });
          }
          entries[i] = { path: relPath, bytes, type: publicationMediaType(relPath) };
        }
      }));
    }

    const pub = await prepareEntries(entries);
    if (typeof persistCas === 'function') await persistCas(pub);

    return {
      ok: true,
      protocol: SANDBOX_BUILD_PROTOCOL,
      topic: osTopic,
      pageDir: cleanPageDir,
      outDir,
      preview,
      buildMs: Date.now() - started,
      totalBytes: report?.totalBytes,
      entry: report?.entry ?? 'index.html',
      html: report?.html ?? 'index.html',
      treeRoot: pub.treeRoot,
      files: pub.files,
      assets: pub.assets,
      entries,
      report: report ?? undefined,
      lint: lintResult,
    };
  } finally {
    if (ownsBranch && typeof branch?.close === 'function') await branch.close();
  }
}

/**
 * The files a `writeTree` writes, from its `chronolog-file-list/v1` blob; null when it cannot be read.
 * @param {string | undefined} tree
 * @param {((hash: string) => Promise<Uint8Array | null>) | null} readBlob
 * @returns {Promise<{ path: string, ref: string, size: number }[] | null>}
 */
async function readDriveFileList(tree, readBlob) {
  if (!readBlob || typeof tree !== 'string' || !/^cas:sha256-[0-9a-f]{64}$/u.test(tree)) return null;
  try {
    const bytes = await readBlob(tree.slice('cas:sha256-'.length));
    const list = /** @type {{ format?: string, files?: [string, string, number][] } | null} */ (bytes && JSON.parse(UTF8_DECODER.decode(bytes)));
    if (list?.format !== DRIVE_FILE_LIST_FORMAT || !Array.isArray(list.files)) return null;
    return list.files.map(([path, ref, size]) => ({ path, ref, size }));
  } catch { return null; }
}

/**
 * Create a warm incremental HMR build session over `runSandboxPageBuild`.
 *
 * Caches output bytes across consecutive edits so incremental rebuilds skip re-reading
 * unchanged files from VFS/CAS and return exact `{ changedCss, changedModules, removedFiles }`
 * patches ready for `postHmrPatch()` (sub-100ms edit-to-paint in Live Preview!).
 * @param {SandboxSession} session
 * @param {Pick<SandboxPageBuildOptions, 'topic' | 'domain' | 'drive' | 'pageDir' | 'outDir' | 'importmapPath' | 'minify'>} [options]
 * @param {Partial<Pick<SandboxPageBuildHooks, 'prepareEntries'>>} [callbacks]
 */
export function createIncrementalHmrSession(session, {
  topic = undefined,
  domain = null,
  drive = 'vfs',
  pageDir = '/mnt/shared/app',
  outDir = '/mnt/shared/dist',
  importmapPath = DEFAULT_SDK_IMPORTMAP_PATH,
  minify = false,
} = {}, callbacks = {}) {
  /** @type {Map<string, SandboxFile>} */
  const cachedEntries = new Map(); // relPath -> { bytes, type, size }
  let buildSeq = 0;

  return {
    /** @param {{ sourceFiles?: SandboxSourceFiles | null }} [options] */
    async rebuild({ sourceFiles = null } = {}) {
      const started = Date.now();
      const osTopic = await resolveOsTopic(session, topic);
      const resolvedDomain = resolveSandboxDomain(session, domain, osTopic);

      if (sourceFiles && typeof sourceFiles === 'object' && Object.keys(sourceFiles).length > 0) {
        await stageSourceFiles(session, { domain: resolvedDomain, drive, pageDir, sourceFiles, isBranch: false, blobHost: session });
      }

      const cleanPageDir = String(pageDir).replace(/\/+$/u, '');
      const argv = ['tendril-build', 'page', cleanPageDir, '--out', outDir, '--incremental'];
      if (minify) argv.push('--minify');
      if (importmapPath && importmapPath.startsWith('/pkg/')) {
        const pkgName = importmapPath.slice(5).split('/')[0];
        const osEnv = /** @type {OsEnvironment | null} */ (await session.query(osTopic, { query: 'environment' }).catch(() => null));
        if (osEnv?.packages && Object.hasOwn(osEnv.packages, pkgName)) {
          argv.push('--importmap', importmapPath);
        }
      }

      const buildRun = await execOsCmd(session, {
        topic: osTopic,
        domain: resolvedDomain,
        drive,
        argv,
        isBranch: false,
        applyDrive: true,
      });

      /** @type {SandboxBuildReport | null} */
      let report = null;
      try { report = JSON.parse(buildRun.result?.stdout ?? 'null'); } catch {}
      if (!buildRun.accepted || buildRun.result?.exitCode !== 0 || report?.ok === false) {
        return {
          ok: false,
          seq: ++buildSeq,
          buildMs: Date.now() - started,
          stderr: buildRun.result?.stderr ?? '',
          stdout: buildRun.result?.stdout ?? '',
        };
      }

      const vfsOutBase = toVfsPath(outDir);
      const outPrefix = vfsOutBase === '/' ? '/' : `${vfsOutBase}/`;
      const relPaths = Object.keys(report?.files ?? {}).sort();
      const relSet = new Set(relPaths);
      const removedFiles = [];
      for (const prev of [...cachedEntries.keys()]) {
        if (!relSet.has(prev)) {
          cachedEntries.delete(prev);
          removedFiles.push(prev);
        }
      }

      // Only read files that were actually emitted by this incremental build or missing from warm cache!
      /** @type {Map<string, NonNullable<DriveCommand['arguments']>>} */
      const emittedWrites = new Map();
      /** Which of them a `writeTree` wrote: it writes a whole tree, unchanged files too. @type {Set<string>} */
      const treeWrites = new Set();
      const readBlob = await resolveVfsBlobReader(session);
      for (const cmd of buildRun.driveCommands ?? []) {
        const args = cmd?.arguments;
        if (cmd?.command === 'move' && typeof args?.to === 'string') {
          // The command names no content: a moved file, or each below a moved folder, is read from the drive
          for (const relPath of relPaths) {
            const full = outPrefix + relPath;
            if (full !== args.to && !full.startsWith(`${args.to}/`)) continue;
            emittedWrites.set(relPath, { path: full });
            treeWrites.delete(relPath);
          }
        }
        if (typeof args?.path !== 'string') continue;
        if (cmd.command === 'writeFile' && args.path.startsWith(outPrefix)) {
          emittedWrites.set(args.path.slice(outPrefix.length), args);
          treeWrites.delete(args.path.slice(outPrefix.length));
        } else if (cmd.command === 'writeTree') {
          const base = args.path === '/' ? '/' : `${args.path.replace(/\/+$/u, '')}/`;
          if (!base.startsWith(outPrefix) && !outPrefix.startsWith(base)) continue;
          const listed = await readDriveFileList(args.tree, readBlob);
          // A list that cannot be read may have written any file below its path
          const written = listed ?? relPaths.map(p => outPrefix + p).filter(p => p.startsWith(base)).map(p => ({ path: p.slice(base.length) }));
          for (const { path, ...where } of written) {
            const full = base + path;
            if (!full.startsWith(outPrefix)) continue;
            emittedWrites.set(full.slice(outPrefix.length), { path: full, ...where });
            treeWrites.add(full.slice(outPrefix.length));
          }
        }
      }

      const contentApi = session.content;
      const changedFiles = [];
      /** @type {{ path: string, text: string }[]} */
      const changedCss = [];
      /** @type {{ path: string, text: string }[]} */
      const changedModules = [];

      for (const relPath of relPaths) {
        const written = emittedWrites.get(relPath);
        const cached = cachedEntries.get(relPath);
        if (!written && cached) continue; // Warm cache hit — 0 VFS/CAS reads!
        if (cached && treeWrites.has(relPath) && written?.ref === `cas:sha256-${await sha256Hex(cached.bytes)}`) continue; // The tree holds the same bytes

        /** @type {Uint8Array | null} */
        let bytes = null;
        if (written) {
          const ref = written.casRef ?? written.ref;
          if (typeof written.base64 === 'string') bytes = decodeBase64Bytes(written.base64);
          else if (typeof written.text === 'string') bytes = UTF8_ENCODER.encode(written.text);
          else if (typeof ref === 'string' && /^cas:sha256-[0-9a-f]{64}$/u.test(ref) && readBlob) {
            bytes = await readBlob(ref.slice('cas:sha256-'.length)).catch(() => null);
          }
        }
        if (!bytes) {
          const vfsPath = vfsOutBase === '/' ? `/${relPath}` : `${vfsOutBase}/${relPath}`;
          bytes = await readVfsBinary(session, drive, vfsPath, contentApi);
        }
        const entry = { path: relPath, bytes, type: publicationMediaType(relPath) };
        cachedEntries.set(relPath, entry);
        changedFiles.push(relPath);
        if (/\.css$/iu.test(relPath)) changedCss.push({ path: relPath, text: UTF8_DECODER.decode(bytes) });
        else if (/\.(?:mjs|js)$/iu.test(relPath)) changedModules.push({ path: relPath, text: UTF8_DECODER.decode(bytes) });
      }

      const entries = relPaths.flatMap(p => cachedEntries.get(p) ?? []);
      const pub = typeof callbacks.prepareEntries === 'function' ? await callbacks.prepareEntries(entries) : null;
      return {
        ok: true,
        seq: ++buildSeq,
        buildMs: Date.now() - started,
        rebuiltCount: changedFiles.length,
        reusedCount: relPaths.length - changedFiles.length,
        changedFiles,
        changedCss,
        changedModules,
        removedFiles,
        entries,
        ...(pub ? { treeRoot: pub.treeRoot, files: pub.files, assets: pub.assets } : {}),
        report,
      };
    },
    clearCache() {
      cachedEntries.clear();
    },
  };
}

const UTF8_DECODER = new TextDecoder();
const UTF8_ENCODER = new TextEncoder();
/** The exit status of a page_fs write whose file changed since it was read (EX_TEMPFAIL). */
const WRITE_CONFLICT_EXIT = 75;
const KERNEL_MARK = '\x1echronolog-kernel/1 ';
const SAFE_PID = /^[A-Za-z0-9._-]{1,64}$/u;

/** @param {unknown} rawPath */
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

/** A drive file's stat and text (null when it is no file, or its bytes cannot be read). @param {SandboxReader} target @param {string} drive @param {string} vfsPath @returns {Promise<{ stat: DriveStat | null, text: string | null }>} */
export async function readVfsTextAndStat(target, drive, vfsPath) {
  const st = /** @type {DriveStat | null} */ (await target.query(drive, { query: 'stat', arguments: { path: vfsPath } }).catch(() => null));
  if (!st || st.kind !== 'file') return { stat: st, text: null };
  if (!st.pageRoot && typeof st.ref === 'string' && /^cas:sha256-[0-9a-f]{64}$/u.test(st.ref) && typeof target.content?.get === 'function') {
    const raw = await target.content.get(st.ref.slice('cas:sha256-'.length));
    if (raw) return { stat: st, text: UTF8_DECODER.decode(raw) };
  }
  const chunk = /** @type {DriveChunk | null} */ (await target.query(drive, { query: 'readRange', arguments: { path: vfsPath } }).catch(() => null));
  if (!chunk) return { stat: st, text: null };
  if (typeof chunk.base64 === 'string') return { stat: st, text: UTF8_DECODER.decode(decodeBase64Bytes(chunk.base64)) };
  if (typeof chunk.ref === 'string' && /^cas:sha256-[0-9a-f]{64}$/u.test(chunk.ref) && typeof target.content?.get === 'function') {
    const raw = await target.content.get(chunk.ref.slice('cas:sha256-'.length));
    if (raw) return { stat: st, text: UTF8_DECODER.decode(raw) };
  }
  return { stat: st, text: null };
}

/**
 * CLI-equivalent shell execution on a page's `os/<name>` Wasm OS topic.
 * Auto-discovers the bound `os/*` topic when `topic` is omitted; non-modifying commands run
 * ephemerally by default (`ephemeral: 'auto'`), while writes commit atomically to the shared drive.
 * @param {SandboxSession | SandboxBranch} session a branch takes `ephemeral: 'always'` runs only: it can simulate them
 * @param {Omit<InvokeLogToolOptions, 'topic' | 'command' | 'input' | 'writes' | 'drive'> & { topic?: string | null }} [options]
 */
export async function execOsSandbox(session, {
  topic,
  domain = null,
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
  const out = await invokeLogTool(/** @type {SandboxSession} */ (session), {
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
  const exitCode = res.exitCode !== undefined && Number.isInteger(res.exitCode) ? res.exitCode : (out.accepted ? 0 : 1);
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
 * @param {SandboxWriter} session
 * @param {Pick<PageFsOptions, 'path' | 'oldText' | 'newText' | 'replaceAll' | 'drive' | 'domain' | 'operationId'>} [options]
 */
export async function editVfsFile(session, {
  path,
  oldText,
  newText,
  replaceAll = false,
  drive = 'vfs',
  domain = null,
  operationId,
} = {}) {
  const resolvedDomain = resolveSandboxDomain(session, domain, drive);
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
    domain: resolvedDomain,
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
 * @param {SandboxSession} session
 * @param {PageFsOptions} [options]
 * @returns {Promise<PageFsResult>}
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
  domain = null,
  operationId,
  expectedVersion = undefined,
} = {}) {
  const resolvedDomain = resolveSandboxDomain(session, domain, drive);
  // Unified Chronolog POSIX / Plan 9 virtual mounts (`/src`, `/db`, `/www`, `/proc`, `/sys`):
  // route seamlessly through the OS topic so agents use the exact same `page_fs` interface across
  // shared VFS, Git source, SQLite DBs, published bundles, processes, and Plan 9 control files!
  if (isChronologVirtualPath(path)) {
    const clean = String(path).trim().replace(/\/+$/u, '') || '/';
    if (clean.split('/').includes('..')) throw Object.assign(new Error(`Invalid path: ${path}`), { code: 'invalid_path' });
    const osTopic = await resolveOsTopic(session, topic);
    if (op === 'read') {
      // The file's SHA-256 comes with it, from the same run: it is the `version` a write passes
      // back (`expectedVersion`) to change the file only if it is still what was read
      const run = await invokeLogTool(session, {
        topic: osTopic, domain: resolvedDomain, drive, preview: false, ephemeral: 'always',
        cmd: `sha256sum ${shellQuote(clean)} 2>/dev/null; cat ${shellQuote(clean)}`,
      });
      if (!run.accepted || run.result?.exitCode !== 0) {
        throw Object.assign(new Error(run.result?.stderr?.trim() || `File not found: ${clean}`), { code: 'file_not_found' });
      }
      let text = String(run.result?.stdout ?? '');
      let version = null;
      const firstLine = text.slice(0, text.indexOf('\n') + 1);
      const hashed = /^([0-9a-f]{64}) {2}(.*)\n$/u.exec(firstLine);
      if (hashed && hashed[2] === clean) {
        version = hashed[1];
        text = text.slice(firstLine.length);
      }
      return { op: 'read', path: clean, version, bytes: UTF8_ENCODER.encode(text).byteLength, content: text };
    }
    if (op === 'list') {
      const run = await invokeLogTool(session, {
        topic: osTopic, domain: resolvedDomain, drive, preview: false, ephemeral: 'always',
        cmd: `ls -1ap ${shellQuote(clean)}`,
      });
      if (!run.accepted || run.result?.exitCode !== 0) {
        throw Object.assign(new Error(run.result?.stderr?.trim() || `Directory not found: ${clean}`), { code: 'dir_not_found' });
      }
      const entries = String(run.result?.stdout ?? '')
        .split('\n')
        .map(s => s.trim())
        .filter(s => s && s !== './' && s !== '../')
        .map(s => {
          const isDir = s.endsWith('/');
          const name = isDir ? s.slice(0, -1) : s;
          return { name, path: `${clean === '/' ? '' : clean}/${name}`, kind: isDir ? 'dir' : 'file' };
        });
      return { op: 'list', path: clean, entries };
    }
    if (op === 'write') {
      if (typeof content !== 'string') throw Object.assign(new Error('content must be a string.'), { code: 'invalid_write' });
      const parent = clean.slice(0, clean.lastIndexOf('/')) || '/';
      const mk = clean.startsWith('/src/') && parent !== '/src' ? `mkdir -p ${shellQuote(parent)} && ` : '';
      // Compare and swap inside the one run that writes: the file must still hash to what was read
      const expected = typeof expectedVersion === 'string' && /^[0-9a-f]{64}$/u.test(expectedVersion) ? expectedVersion : null;
      if (expectedVersion !== undefined && expectedVersion !== null && expected === null) {
        throw Object.assign(new Error('expectedVersion for this path is the SHA-256 a read returned as its version.'), { code: 'invalid_write' });
      }
      const guard = expected
        ? `if [ "$(sha256sum ${shellQuote(clean)} 2>/dev/null)" != ${shellQuote(`${expected}  ${clean}`)} ]; then echo ${shellQuote(`${clean} changed since it was read`)} >&2; exit ${WRITE_CONFLICT_EXIT}; fi; `
        : '';
      const run = await invokeLogTool(session, {
        topic: osTopic, domain: resolvedDomain, drive, preview: false, ephemeral: 'never',
        cmd: `${guard}${mk}cat > ${shellQuote(clean)}`,
        stdin: content,
        ...(typeof operationId === 'string' && operationId ? { operationId } : {}),
      });
      if (expected && run.accepted && run.result?.exitCode === WRITE_CONFLICT_EXIT) {
        throw Object.assign(new Error(`${clean} changed since it was read: read it again and redo the change.`), { code: 'write_conflict', path: clean });
      }
      if (!run.accepted || run.result?.exitCode !== 0) {
        throw Object.assign(new Error(run.result?.stderr?.trim() || `Write refused (${run.rejectionCode ?? 'error'}): ${clean}`), { code: run.rejectionCode ?? 'write_refused' });
      }
      return { ok: true, op: 'write', path: clean, bytes: UTF8_ENCODER.encode(content).byteLength, operationId: run.operationId };
    }
    if (op === 'edit') {
      if (typeof oldText !== 'string' || !oldText.length || typeof newText !== 'string') {
        throw Object.assign(new Error('oldText must be a non-empty string and newText a string.'), { code: 'invalid_edit' });
      }
      const cur = await pageFsOp(session, { op: 'read', path: clean, drive, topic: osTopic, domain: resolvedDomain });
      const before = cur.content ?? '';
      const first = before.indexOf(oldText);
      if (first < 0) {
        throw Object.assign(new Error(`oldText not found in ${clean}`), { code: 'edit_target_not_found' });
      }
      const updated = replaceAll
        ? before.split(oldText).join(newText)
        : before.slice(0, first) + newText + before.slice(first + oldText.length);
      // Written only if the file is still what was read (when the read could hash it)
      const written = await pageFsOp(session, { op: 'write', path: clean, content: updated, drive, topic: osTopic, domain: resolvedDomain, operationId,
        ...(cur.version ? { expectedVersion: cur.version } : {}) });
      return { ...written, op: 'edit' };
    }
    if (op === 'rm') {
      const run = await invokeLogTool(session, {
        topic: osTopic, domain: resolvedDomain, drive, preview: false, ephemeral: 'never',
        cmd: `rm ${recursive ? '-rf' : '-f'} ${shellQuote(clean)}`,
        ...(typeof operationId === 'string' && operationId ? { operationId } : {}),
      });
      if (!run.accepted || run.result?.exitCode !== 0) {
        throw Object.assign(new Error(run.result?.stderr?.trim() || `Delete refused: ${clean}`), { code: run.rejectionCode ?? 'delete_refused' });
      }
      return { ok: true, op: 'rm', path: clean, operationId: run.operationId };
    }
    if (op === 'symbols') {
      const cur = await pageFsOp(session, { op: 'read', path: clean, drive, topic: osTopic, domain: resolvedDomain });
      return { op: 'symbols', path: clean, symbols: extractCodeSymbols(cur.content ?? '', clean) };
    }
    if (op === 'search') {
      const run = await invokeLogTool(session, {
        topic: osTopic, domain: resolvedDomain, drive, preview: false, ephemeral: 'always',
        argv: ['rg', '-nH', ...(ignoreCase ? ['-i'] : []), ...(glob ? ['-g', String(glob)] : []), '--', String(pattern ?? ''), clean],
      });
      const stdout = String(run.result?.stdout ?? ''), stderr = String(run.result?.stderr ?? '').trim();
      // rg exits 0 with matches and 1 without; anything else is a search that did not (fully) run
      const complete = run.accepted && (run.result?.exitCode === 0 || run.result?.exitCode === 1);
      if (!complete && !stdout) throw Object.assign(new Error(stderr || `Search refused: ${clean}`), { code: run.rejectionCode ?? 'search_failed' });
      return { op: 'search', path: clean, pattern: String(pattern ?? ''), stdout, ...(complete ? {} : { stderr }) };
    }
  }
  if (op === 'read') {
    const vfsPath = normalizeSafeVfsPath(path);
    const { stat, text } = await readVfsTextAndStat(session, drive, vfsPath);
    if (!stat || text === null) throw Object.assign(new Error(`File not found: ${vfsPath}`), { code: 'file_not_found' });
    return { op: 'read', path: vfsPath, version: stat.version ?? null, bytes: stat.size ?? UTF8_ENCODER.encode(text).byteLength, content: text };
  }
  if (op === 'list') {
    const vfsPath = normalizeSafeVfsPath(path);
    const res = /** @type {DriveStat[] | { entries?: DriveStat[] } | null} */ (await session.query(drive, { query: 'readdir', arguments: { path: vfsPath } }).catch(() => null));
    const entries = Array.isArray(res) ? res : Array.isArray(res?.entries) ? res.entries : [];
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
    /** @type {SandboxUpdate[]} */
    const updates = [];
    if (parent !== '/') {
      const st = /** @type {DriveStat | null} */ (await session.query(drive, { query: 'stat', arguments: { path: parent } }).catch(() => null));
      if (!st) updates.push({ topic: drive, command: 'mkdir', input: { command: 'mkdir', arguments: { path: parent, parents: true } } });
    }
    // `expectedVersion` (the version a read returned): written only if the file is still that version
    const version = typeof expectedVersion === 'string' && /^\d+$/u.test(expectedVersion) ? Number(expectedVersion) : expectedVersion;
    const guard = version !== undefined && version !== null ? { expectedVersion: version, onConflict: 'reject' } : {};
    updates.push({ topic: drive, command: 'writeFile', input: { command: 'writeFile', arguments: { path: vfsPath, base64: encodeBase64Bytes(bytes), ...guard } } });
    const opId = typeof operationId === 'string' && operationId ? operationId : `vfs-write.${globalThis.crypto.randomUUID()}`;
    const sub = await session.submit({ domain: resolvedDomain, operationId: opId, attest: true, updates });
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
      domain: resolvedDomain, operationId: opId, attest: true,
      updates: [{ topic: drive, command: 'delete', input: { command: 'delete', arguments: { path: vfsPath, recursive: recursive === true } } }],
    });
    const done = await sub.materialized();
    if (typeof session.sync === 'function') await session.sync();
    if (done.outcome !== 'accepted') throw Object.assign(new Error(`VFS delete refused: ${done.rejectionCode ?? 'refused'}`), { code: done.rejectionCode ?? 'delete_refused' });
    return { ok: true, op: 'rm', path: vfsPath, operationId: opId };
  }
  throw Object.assign(new Error(`Unknown page_fs op: ${String(op)}`), { code: 'invalid_request' });
}

/** Extract top-level symbol declarations with 1-based line numbers (zero execution). @param {string} source @param {string} [path] @returns {CodeSymbol[]} */
export function extractCodeSymbols(source, path = '') {
  const ext = String(path).split('.').pop()?.toLowerCase() ?? '';
  const lines = String(source ?? '').split('\n');
  /** @type {CodeSymbol[]} */
  const symbols = [];
  /** @param {string} kind @param {string} name @param {number} line @param {string} sig */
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
 * @param {SandboxSession} session
 * @param {Pick<PageFsOptions, 'pattern' | 'path' | 'glob' | 'ignoreCase' | 'topic' | 'domain' | 'drive'> & { symbolsPath?: string }} [options]
 * @returns {Promise<Pick<PageFsResult, 'mode' | 'path' | 'symbols' | 'pattern' | 'matches' | 'count' | 'stderr'>>}
 */
export async function searchSandboxCode(session, {
  pattern,
  path = '/mnt',
  glob,
  ignoreCase = false,
  symbolsPath,
  topic,
  domain = null,
  drive = 'vfs',
} = {}) {
  const resolvedDomain = resolveSandboxDomain(session, domain, drive);
  if (typeof symbolsPath === 'string' && symbolsPath.trim()) {
    const vfsPath = normalizeSafeVfsPath(symbolsPath);
    const { text } = await readVfsTextAndStat(session, drive, vfsPath);
    if (text === null) throw Object.assign(new Error(`File not found: ${vfsPath}`), { code: 'file_not_found' });
    return { mode: 'symbols', path: vfsPath, symbols: extractCodeSymbols(text, vfsPath) };
  }
  if (typeof pattern !== 'string' || !pattern.length) {
    throw Object.assign(new Error('Provide either pattern (for code search) or symbolsPath (for symbol outline).'), { code: 'invalid_search' });
  }
  // Every path goes through the same check, `/mnt/...` included (it named `..` past it unchecked)
  const vfsPath = normalizeSafeVfsPath(path);
  const guestPath = vfsPath === '/' ? '/mnt' : `/mnt${vfsPath}`;
  const flags = ['--line-number', '--no-heading', '--color', 'never', '--max-count', '50'];
  if (ignoreCase) flags.push('-i');
  if (typeof glob === 'string' && glob.trim()) flags.push('-g', shellQuote(glob.trim()));
  const cmd = `rg ${flags.join(' ')} -- ${shellQuote(pattern)} ${shellQuote(guestPath)}`;
  const out = await execOsSandbox(session, { topic, domain: resolvedDomain, cmd, preview: true, ephemeral: 'always' });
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

/**
 * Run optional edits and a shell command speculatively inside an O(1) branch, compute the exact
 * VFS file diff in O(touched paths) (never crawling the entire VFS!), and optionally publish on
 * pass or save a reviewable proposal under `/shared/proposals/`.
 * @param {SandboxSession} session
 * @param {{ cmd?: string, edits?: readonly SandboxEdit[], topic?: string | null, domain?: string | null, drive?: string, publishOnPass?: boolean, proposeTitle?: string | null, proposalPath?: string | null }} [options]
 */
export async function forkAndTestSandbox(session, {
  cmd = '',
  edits = [],
  topic,
  domain = null,
  drive = 'vfs',
  publishOnPass = false,
  proposeTitle = null,
  proposalPath = null,
} = {}) {
  const osTopic = await resolveOsTopic(session, topic);
  const resolvedDomain = resolveSandboxDomain(session, domain, osTopic);
  // The fork's base: the page as it was when this forked, kept unchanged beside the working
  // branch, so a publish can tell the agent's changes from changes made on the page meanwhile
  const base = await session.branch({ domain: resolvedDomain });
  let branch;
  try {
    branch = await session.branch({ domain: resolvedDomain });
  } catch (error) {
    await base.close();
    throw error;
  }
  try {
    /** @type {SandboxUpdate[]} */
    const branchUpdates = [];
    /** @type {Map<string, { kind: 'write' | 'delete', base64?: string, ref?: string, text?: string, size?: number, heldAt?: string }>} `heldAt`: where the branch holds a moved file */
    const touchedPaths = new Map(); // by drive path
    /** @type {Set<string>} */
    const createdDirs = new Set();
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
      if (parent !== '/' && !createdDirs.has(parent)) {
        createdDirs.add(parent);
        branchUpdates.push({ topic: drive, command: 'mkdir', input: { command: 'mkdir', arguments: { path: parent, parents: true } } });
      }
      const bytes = UTF8_ENCODER.encode(afterText);
      const b64 = encodeBase64Bytes(bytes);
      branchUpdates.push({
        topic: drive,
        command: 'writeFile',
        input: { command: 'writeFile', arguments: { path: vfsPath, base64: b64 } },
      });
      touchedPaths.set(vfsPath, { kind: 'write', base64: b64, size: bytes.byteLength });
    }
    if (branchUpdates.length) {
      const staged = await branch.submit({ operationId: `fork-edit.${globalThis.crypto.randomUUID()}`, updates: branchUpdates });
      if (!staged.accepted) throw Object.assign(new Error('Speculative branch edit was refused.'), { code: 'fork_edit_refused' });
    }
    let execResult = { ok: true, exitCode: 0, stdout: '', stderr: '' };
    if (typeof cmd === 'string' && cmd.trim()) {
      const ran = await execOsCmd(branch, { topic: osTopic, domain: resolvedDomain, drive, cmd, isBranch: true, applyDrive: false });
      const res = ran.result ?? {};
      const exitCode = res.exitCode !== undefined && Number.isInteger(res.exitCode) ? res.exitCode : (ran.accepted ? 0 : 1);
      execResult = { ok: Boolean(ran.accepted) && exitCode === 0, exitCode, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
      for (const dc of ran.driveCommands ?? []) {
        const c = dc?.command;
        const a = dc?.arguments ?? {};
        if (c === 'writeFile' && typeof a.path === 'string') {
          const p = normalizeSafeVfsPath(a.path);
          const ref = a.casRef ?? a.ref;
          touchedPaths.set(p, {
            kind: 'write',
            ...(typeof a.base64 === 'string' ? { base64: a.base64, size: decodeBase64Bytes(a.base64).byteLength } : {}),
            ...(typeof a.text === 'string' ? { text: a.text, size: UTF8_ENCODER.encode(a.text).byteLength } : {}),
            ...(typeof ref === 'string' ? { ref, size: Number(a.size ?? 0) } : {}),
          });
        } else if (c === 'delete' && typeof a.path === 'string') {
          touchedPaths.set(normalizeSafeVfsPath(a.path), { kind: 'delete' });
        } else if (c === 'move' && typeof a.from === 'string' && typeof a.to === 'string') {
          const from = normalizeSafeVfsPath(a.from);
          const to = normalizeSafeVfsPath(a.to);
          // The run's drive writes are not applied to the branch: it still holds what moved at its old path
          const held = await filesBelow(branch, drive, from);
          const below = [...touchedPaths.keys()].filter(p => p === from || p.startsWith(`${from}/`));
          for (const p of new Set([...held, ...below])) {
            const moved = touchedPaths.get(p) ?? { kind: /** @type {const} */ ('write'), heldAt: p };
            touchedPaths.set(p, { kind: 'delete' });
            if (moved.kind === 'write') touchedPaths.set(to + p.slice(from.length), moved);
          }
        }
      }
    }

    // The agent's changes, against the fork's base, in O(touched paths) (never a crawl of the VFS).
    // A touched path the agent left as the base had it is no change and is never written.
    /** @type {{ path: string, change: 'added' | 'modified' | 'deleted', size?: number }[]} */
    const diff = [];
    /** @type {{ path: string, base: Uint8Array | null, ours: Uint8Array | null }[]} */
    const changes = [];
    const contentApi = branch.content ?? session.content;
    const touchedList = [...touchedPaths.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [p, entry] of touchedList) {
      /** @type {Uint8Array | null} */
      let ours = null;
      if (entry.kind !== 'delete') {
        if (typeof entry.base64 === 'string') ours = decodeBase64Bytes(entry.base64);
        else if (typeof entry.text === 'string') ours = UTF8_ENCODER.encode(entry.text);
        else if (typeof entry.ref === 'string' && /^cas:sha256-[0-9a-f]{64}$/u.test(entry.ref) && typeof contentApi?.get === 'function') {
          ours = await contentApi.get(entry.ref.slice('cas:sha256-'.length)).catch(() => null);
        }
        if (!(ours instanceof Uint8Array)) ours = (await readVfsEntry(branch, drive, entry.heldAt ?? p, contentApi).catch(() => ({ bytes: null }))).bytes;
        if (!(ours instanceof Uint8Array)) continue;
      }
      const { bytes: baseBytes } = await readVfsEntry(base, drive, p, base.content ?? session.content);
      if (sameBytes(baseBytes, ours)) continue;
      diff.push({ path: p, change: ours === null ? 'deleted' : baseBytes === null ? 'added' : 'modified', ...(ours ? { size: ours.byteLength } : {}) });
      changes.push({ path: p, base: baseBytes, ours });
    }

    let published = false;
    let savedProposalPath = null;
    /** @type {{ path: string, reason: string }[]} */
    const conflicts = [];
    /** @type {string[]} */
    const merged = [];
    let publishRejection = null;
    if (publishOnPass && execResult.ok && changes.length > 0) {
      // Each changed file against the page as it is now: unchanged since the fork takes the agent's
      // version; changed on the page takes a clean three-way merge of a text file; anything else is
      // a conflict, and then nothing is written (the agent rebases on the page as it is now)
      /** @type {SandboxUpdate[]} */
      const publishUpdates = [];
      const pubDirs = new Set();
      for (const change of changes) {
        const { stat: liveStat, bytes: live } = await readVfsEntry(session, drive, change.path, session.content);
        let next;
        if (sameBytes(live, change.base)) next = change.ours;
        else if (sameBytes(live, change.ours)) continue;
        else {
          next = change.base && change.ours && live ? mergeText3(change.base, change.ours, live) : null;
          if (next === null) {
            conflicts.push({
              path: change.path,
              reason: change.ours === null ? 'changed on the page since the fork; the agent deleted it'
                : live === null ? 'deleted on the page since the fork; the agent changed it'
                : change.base === null ? 'added on the page and by the agent since the fork'
                : 'changed on the page since the fork, overlapping the agent\'s change (or not text)',
            });
            continue;
          }
          merged.push(change.path);
        }
        // Written only if the file is still as read here: a write between this read and the publish refuses it
        const guard = live !== null && liveStat?.version !== undefined ? { expectedVersion: liveStat.version, onConflict: 'reject' } : {};
        if (next === null) {
          publishUpdates.push({ topic: drive, command: 'delete', input: { command: 'delete', arguments: { path: change.path, recursive: false } } });
          continue;
        }
        const parent = change.path.slice(0, change.path.lastIndexOf('/')) || '/';
        if (parent !== '/' && !pubDirs.has(parent)) {
          pubDirs.add(parent);
          publishUpdates.push({ topic: drive, command: 'mkdir', input: { command: 'mkdir', arguments: { path: parent, parents: true } } });
        }
        publishUpdates.push({ topic: drive, command: 'writeFile', input: { command: 'writeFile', arguments: { path: change.path, base64: encodeBase64Bytes(next), ...guard } } });
      }
      if (conflicts.length === 0) {
        if (publishUpdates.length === 0) published = true;
        else {
          const op = await session.submit({ domain: resolvedDomain, operationId: `fork-publish.${globalThis.crypto.randomUUID()}`, attest: true, updates: publishUpdates });
          const done = await op.materialized();
          if (typeof session.sync === 'function') await session.sync();
          published = done.outcome === 'accepted';
          if (!published) publishRejection = done.rejectionCode ?? 'refused';
        }
      }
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
      const op = await session.submit({ domain: resolvedDomain, operationId: `fork-propose.${globalThis.crypto.randomUUID()}`, attest: true, updates: propUpdates });
      const done = await op.materialized();
      if (typeof session.sync === 'function') await session.sync();
      if (done.outcome === 'accepted') savedProposalPath = targetPath;
    }

    return {
      ok: execResult.ok,
      result: execResult,
      diff,
      published,
      ...(merged.length ? { merged } : {}),
      ...(conflicts.length ? {
        conflicts,
        conflictMessage: `Not published: ${conflicts.length} file(s) changed on the page since the fork (${conflicts.map(c => c.path).join(', ')}). Fork again from the page as it is now and reapply the change.`,
      } : {}),
      ...(publishRejection ? { publishRejection } : {}),
      ...(savedProposalPath ? { proposalPath: savedProposalPath } : {}),
    };
  } finally {
    await branch.close();
    await base.close();
  }
}

/** A VFS path's stat and bytes (null when it is no file; an empty file is empty bytes). @param {SandboxReader} target @param {string} drive @param {string} path @param {SandboxContent} [contentApi] @returns {Promise<{ stat: DriveStat | null, bytes: Uint8Array | null }>} */
async function readVfsEntry(target, drive, path, contentApi) {
  const stat = /** @type {DriveStat | null} */ (await target.query(drive, { query: 'stat', arguments: { path } }).catch(() => null));
  if (!stat || stat.kind !== 'file') return { stat, bytes: null };
  if (Number(stat.size ?? 0) === 0) return { stat, bytes: new Uint8Array(0) };
  return { stat, bytes: await readVfsBinary(target, drive, path, contentApi) };
}

/** The files at or below a drive path. @param {SandboxReader} target @param {string} drive @param {string} path @returns {Promise<string[]>} */
async function filesBelow(target, drive, path) {
  const stat = /** @type {DriveStat | null} */ (await target.query(drive, { query: 'stat', arguments: { path } }));
  if (stat?.kind !== 'dir') return stat?.kind === 'file' ? [path] : [];
  const children = /** @type {readonly { path: string }[]} */ (await target.query(drive, { query: 'readdir', arguments: { path } }));
  return (await Promise.all(children.map(child => filesBelow(target, drive, child.path)))).flat();
}

/** @param {Uint8Array | null} a @param {Uint8Array | null} b */
function sameBytes(a, b) {
  if (a === null || b === null) return a === b;
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });
const textLines = (/** @type {Uint8Array} */ bytes) => {
  const text = STRICT_UTF8.decode(bytes);
  if (text.includes('\0')) throw new TypeError('binary');
  return text === '' ? [] : text.split(/(?<=\n)/u);
};

/** Line matches of `a` in `b` (a longest common subsequence): `map[i]` is `a[i]`'s line in `b`, or -1. Null past the size bound. @param {readonly string[]} a @param {readonly string[]} b */
function lineMatches(a, b) {
  const n = a.length, m = b.length;
  const map = new Int32Array(n).fill(-1);
  let pre = 0;
  while (pre < n && pre < m && a[pre] === b[pre]) { map[pre] = pre; pre++; }
  let suf = 0;
  while (suf < n - pre && suf < m - pre && a[n - 1 - suf] === b[m - 1 - suf]) { map[n - 1 - suf] = m - 1 - suf; suf++; }
  const an = n - pre - suf, bm = m - pre - suf;
  if (an > 0 && bm > 0) {
    if (an * bm > 4_000_000) return null;
    const w = bm + 1;
    const dp = new Uint32Array((an + 1) * w);
    for (let i = an - 1; i >= 0; i--) {
      for (let j = bm - 1; j >= 0; j--) {
        dp[i * w + j] = a[pre + i] === b[pre + j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < an && j < bm) {
      if (a[pre + i] === b[pre + j]) { map[pre + i] = pre + j; i++; j++; }
      else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) i++;
      else j++;
    }
  }
  return map;
}

/**
 * Three-way line merge of text files (diff3): the agent's change (`ours`) and the page's (`live`)
 * against the fork's `base`. Null on overlapping changes, binary content or a file too big to match.
 * @param {Uint8Array} baseBytes
 * @param {Uint8Array} oursBytes
 * @param {Uint8Array} liveBytes
 */
function mergeText3(baseBytes, oursBytes, liveBytes) {
  let base, ours, live;
  try { base = textLines(baseBytes); ours = textLines(oursBytes); live = textLines(liveBytes); } catch { return null; }
  const mo = lineMatches(base, ours), ml = lineMatches(base, live);
  if (!mo || !ml) return null;
  /** @type {string[]} */
  const out = [];
  const same = (/** @type {string[]} */ x, /** @type {string[]} */ y) => x.length === y.length && x.every((line, t) => line === y[t]);
  /** @param {string[]} b @param {string[]} o @param {string[]} l */
  const resolve = (b, o, l) => {
    if (same(o, b)) { out.push(...l); return true; }
    if (same(l, b) || same(o, l)) { out.push(...o); return true; }
    return false;
  };
  let i = 0, j = 0, k = 0;
  for (;;) {
    let s = i;
    while (s < base.length && (mo[s] < 0 || ml[s] < 0)) s++;
    if (s >= base.length) return resolve(base.slice(i), ours.slice(j), live.slice(k)) ? UTF8_ENCODER.encode(out.join('')) : null;
    if (s === i && mo[s] === j && ml[s] === k) { out.push(base[i]); i++; j++; k++; continue; }
    if (!resolve(base.slice(i, s), ours.slice(j, mo[s]), live.slice(k, ml[s]))) return null;
    i = s; j = mo[s]; k = ml[s];
  }
}

/** @param {string | undefined} stdout @returns {KernelFrame[]} */
function parseKernelFramesLocal(stdout) {
  /** @type {KernelFrame[]} */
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

/** @param {ProcRecord | null | undefined} proc @param {string | null} pid @param {string | null} [deviceKey] */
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
    if (lastFetch) {
      const name = String(lastFetch.url).split(/[?#]/u)[0].split('/').filter(Boolean).at(-1) ?? String(lastFetch.url);
      // The URL is the guest's: a malformed escape shows as written rather than failing the status
      try { waiting = decodeURIComponent(name); } catch { waiting = name; }
    }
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
 * @param {SandboxSession} session
 * @param {{ op?: string, pid?: string | null, cell?: string, source?: string, childPid?: string | null, maxQuanta?: number, topic?: string, domain?: string | null, deviceKey?: string | null }} [options]
 */
export async function notebookSandboxOp(session, {
  op = 'status',
  pid = null,
  cell = 'c1',
  source = '',
  childPid = null,
  maxQuanta = 8,
  topic = 'procs',
  domain = null,
  deviceKey = null,
} = {}) {
  const resolvedDomain = resolveSandboxDomain(session, domain, topic);
  const getProc = async (/** @type {string} */ id) => /** @type {ProcRecord | null} */ (await session.query(topic, { query: 'get', arguments: { pid: id } }));
  if (op === 'status') {
    if (typeof pid === 'string' && pid.trim()) {
      if (!SAFE_PID.test(pid)) throw Object.assign(new Error('Invalid kernel pid.'), { code: 'invalid_pid' });
      return summarizeKernelProc(await getProc(pid), pid, deviceKey);
    }
    const tree = /** @type {{ procs?: Readonly<Record<string, ProcRecord>> } | null} */ (await session.query(topic, { query: 'tree', arguments: {} }).catch(() => null));
    const procs = tree?.procs && typeof tree.procs === 'object' ? tree.procs : {};
    const kernels = Object.entries(procs)
      .filter(([id, p]) => id.startsWith('nb-') || parseKernelFramesLocal(p?.stdout).some(f => f.type === 'ready'))
      .map(([id, p]) => summarizeKernelProc(p, id, deviceKey));
    return { kernels };
  }
  if (!pid || !SAFE_PID.test(pid)) throw Object.assign(new Error('A valid kernel pid is required.'), { code: 'invalid_pid' });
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
    /** @type {{ pid: string, childPid: string, fromStep?: number, fromCheckpointRoot?: string }} */
    const args = { pid, childPid: nextPid };
    if (Number.isSafeInteger(proc.step)) args.fromStep = proc.step;
    if (typeof proc.checkpointRoot === 'string') args.fromCheckpointRoot = proc.checkpointRoot;
    const submission = await session.submit({
      domain: resolvedDomain, operationId: `nb-fork.${globalThis.crypto.randomUUID()}`, attest: true,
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
        domain: resolvedDomain, operationId: `nb-step.${globalThis.crypto.randomUUID()}`, attest: true,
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
      domain: resolvedDomain, operationId: `nb-run.${globalThis.crypto.randomUUID()}`, attest: true,
      updates: [{ topic, command: 'deliver', input: { command: 'deliver', arguments: deliverArgs } }],
    });
    const done = await sub.materialized();
    if (typeof session.sync === 'function') await session.sync();
    if (done.outcome !== 'accepted') throw Object.assign(new Error(`Kernel run refused: ${done.rejectionCode ?? 'refused'}`), { code: done.rejectionCode ?? 'run_refused' });
    let after = await getProc(pid);
    let steps = 1;
    while (after?.status === 'yielded' && steps < quanta) {
      const stepSub = await session.submit({
        domain: resolvedDomain, operationId: `nb-step.${globalThis.crypto.randomUUID()}`, attest: true,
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

/** @param {Uint8Array} bytes */
async function gunzipBytes(bytes) {
  const stream = new Blob([/** @type {Uint8Array<ArrayBuffer>} */ (bytes)]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** @param {Uint8Array} bytes */
async function sha256Hex(bytes) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', /** @type {Uint8Array<ArrayBuffer>} */ (bytes));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Single-call desktop VM snapshot: open windows, desktopMeta, Live Preview build/console errors,
 * installed packages, /shared VFS listing, and recent terminal journal outputs.
 * @param {Pick<SandboxReader, 'query'>} session
 * @param {{ vfsPath?: string, journalLimit?: number, wmTopic?: string, vfsTopic?: string, journalTopic?: string }} [options]
 */
export async function desktopSnapshot(session, {
  vfsPath = '/shared',
  journalLimit = 10,
  wmTopic = 'wm',
  vfsTopic = 'vfs',
  journalTopic = 'os/journals',
} = {}) {
  const [snapRaw, vfsEntries, journalsRaw] = /** @type {[DesktopState | null, DriveStat[] | null, TerminalJournal[] | null]} */ (await Promise.all([
    session.query(wmTopic, { query: 'desktopSnapshot', arguments: {} })
      .catch(() => session.query(wmTopic, { query: 'wm', arguments: {} }).catch(() => null)),
    session.query(vfsTopic, { query: 'readdir', arguments: { path: vfsPath } }).catch(() => []),
    session.query(journalTopic, { query: 'list', arguments: {} }).catch(() => null),
  ]));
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
    forkCount: Number.isFinite(snapRaw?.forkCount) ? snapRaw?.forkCount : Object.keys(snapRaw?.forks ?? {}).length,
    vfsPath,
    files,
    recentTerminal: recentTerminal.slice(-Math.max(1, Math.min(32, Number(journalLimit) || 10))),
  };
}

/**
 * Ergonomic Desktop app launcher (`openWindow` on `wm`).
 * @param {SandboxWriter} session
 * @param {{ app?: string, id?: string | null, title?: string | null, seed?: string | null, build?: string | null, guests?: string | null, pinned?: boolean, wmTopic?: string, domain?: string | null, operationId?: string | null }} [options]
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
  domain = null,
  operationId = null,
} = {}) {
  const resolvedDomain = resolveSandboxDomain(session, domain, wmTopic);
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
    domain: resolvedDomain,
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

// Excalidraw's element order keys: the `fractional-indexing` keys (base 62) its scenes use, so new
// elements sort after the scene's last element (`generateKeyBetween(last, null)`)
const INDEX_DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const indexIntegerLength = (/** @type {string} */ head) => (head >= 'a' && head <= 'z' ? head.charCodeAt(0) - 95
  : head >= 'A' && head <= 'Z' ? 92 - head.charCodeAt(0) : null);

/** Whether `key` is a valid fractional index (an integer part, then a fraction not ending in 0). @param {unknown} key @returns {key is string} */
function validFractionalIndex(key) {
  if (typeof key !== 'string' || key === '' || key === `A${'0'.repeat(26)}`) return false;
  if ([...key].some(c => !INDEX_DIGITS.includes(c))) return false;
  const length = indexIntegerLength(key[0]);
  return length !== null && length <= key.length && !key.slice(length).endsWith('0');
}

/** A key between fraction `a` and the end (`fractional-indexing` midpoint with no upper bound). @param {string} a @returns {string} */
function indexMidpoint(a) {
  const digit = a ? INDEX_DIGITS.indexOf(a[0]) : 0;
  if (INDEX_DIGITS.length - digit > 1) return INDEX_DIGITS[Math.round(0.5 * (digit + INDEX_DIGITS.length))];
  return INDEX_DIGITS[digit] + indexMidpoint(a.slice(1));
}

/** @param {string} x */
function incrementIndexInteger(x) {
  const head = x[0];
  const digits = x.slice(1).split('');
  let carry = true;
  for (let i = digits.length - 1; carry && i >= 0; i--) {
    const d = INDEX_DIGITS.indexOf(digits[i]) + 1;
    if (d === INDEX_DIGITS.length) digits[i] = '0';
    else { digits[i] = INDEX_DIGITS[d]; carry = false; }
  }
  if (!carry) return head + digits.join('');
  if (head === 'Z') return 'a0';
  if (head === 'z') return null;
  const next = String.fromCharCode(head.charCodeAt(0) + 1);
  if (next > 'a') digits.push('0');
  else digits.pop();
  return next + digits.join('');
}

/** The key after `a` (`generateKeyBetween(a, null)`; `a0` for an empty scene). @param {string | null} a */
function fractionalIndexAfter(a) {
  if (a === null) return 'a0';
  const integer = a.slice(0, indexIntegerLength(a[0]) ?? undefined);
  const next = incrementIndexInteger(integer);
  return next === null ? integer + indexMidpoint(a.slice(integer.length)) : next;
}

/** @param {readonly ExcalidrawShape[]} shapes @param {{ after?: string | null }} [options] @returns {ExcalidrawElement[]} */
function makeExcalidrawElements(shapes, { after = null } = {}) {
  /** @type {ExcalidrawElement[]} */
  const out = [];
  const now = Date.now();
  let seq = 1;
  let lastIndex = after;
  const nextIndex = () => { seq += 1; return (lastIndex = fractionalIndexAfter(lastIndex)); };
  for (const s of Array.isArray(shapes) ? shapes : []) {
    if (!s || typeof s !== 'object') continue;
    const type = s.type && ['rectangle', 'ellipse', 'diamond', 'text', 'arrow', 'line'].includes(s.type) ? s.type : 'rectangle';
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
      index: nextIndex(),
      roundness: type === 'rectangle' || type === 'diamond' ? { type: 3 } : null,
      seed: Math.floor(Math.random() * 1e9),
      version: 1,
      versionNonce: Math.floor(Math.random() * 1e9),
      isDeleted: false,
      boundElements: /** @type {{ id: string, type: string }[]} */ ([]),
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
          index: nextIndex(),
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
 * @param {SandboxWriter} session
 * @param {{ windowId?: string | null, shapes?: readonly ExcalidrawShape[], replace?: boolean, label?: string, wmTopic?: string, domain?: string | null, operationId?: string | null }} [options]
 */
export async function desktopDrawExcalidraw(session, {
  windowId = null,
  shapes = [],
  replace = false,
  label = 'Agent drew diagram',
  wmTopic = 'wm',
  domain = null,
  operationId = null,
} = {}) {
  const resolvedDomain = resolveSandboxDomain(session, domain, wmTopic);
  const wm = /** @type {DesktopState | null} */ (await session.query(wmTopic, { query: 'wm', arguments: {} }));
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
  /** @type {ExcalidrawElement[]} */
  let existingElements = [];
  let appState = { viewBackgroundColor: '#ffffff' };
  /** @type {unknown[]} */
  let files = [];
  if (!replace && head?.content && typeof session.content?.get === 'function') {
    // The desktop saves most drawings gzipped (gui-runtime.mjs `encode`). A scene this cannot read
    // is refused, not started over: the new point would become the window's drawing without it
    /** @type {{ elements?: unknown, appState?: unknown, files?: unknown } | null} */
    let parsed = null;
    try {
      let prevBytes = await session.content.get(head.content, { cache: true });
      if (prevBytes && head.gzip === true) prevBytes = await gunzipBytes(prevBytes);
      if (prevBytes) parsed = JSON.parse(new TextDecoder().decode(prevBytes));
    } catch { parsed = null; }
    if (!parsed || typeof parsed !== 'object') {
      throw Object.assign(
        new Error('The open drawing could not be read, so adding shapes would replace it. Try again once it has loaded, or pass replace: true to start a new drawing.'),
        { code: 'excalidraw_scene_unreadable' },
      );
    }
    if (Array.isArray(parsed.elements)) existingElements = parsed.elements;
    if (parsed.appState && typeof parsed.appState === 'object') appState = { ...appState, ...parsed.appState };
    if (Array.isArray(parsed.files)) files = parsed.files;
  }
  // New elements go after the scene's last element; one that replaces an element (the same id)
  // keeps that element's place
  const lastIndex = existingElements.map(e => e?.index).filter(validFractionalIndex).sort().at(-1) ?? null;
  const added = makeExcalidrawElements(shapes, { after: lastIndex });
  const byId = new Map(existingElements.map(e => [e.id, e]));
  for (const el of added) {
    const kept = byId.get(el.id)?.index;
    byId.set(el.id, validFractionalIndex(kept) ? { ...el, index: kept } : el);
  }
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
    domain: resolvedDomain,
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
    domain: resolvedDomain,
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
 * @param {SandboxSession} session
 * @param {{ windowId?: string | null, pid?: string | null, topic?: string | null, cell?: string, source?: string, maxQuanta?: number, wmTopic?: string, domain?: string | null, deviceKey?: string | null }} [options]
 */
export async function desktopNotebookRun(session, {
  windowId = null,
  pid = null,
  topic = null,
  cell = 'c-agent',
  source = '',
  maxQuanta = 8,
  wmTopic = 'wm',
  domain = null,
  deviceKey = null,
} = {}) {
  let targetPid = pid;
  let targetTopic = topic;
  if (!targetPid || !targetTopic) {
    const wm = /** @type {DesktopState | null} */ (await session.query(wmTopic, { query: 'wm', arguments: {} }).catch(() => null));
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

/** The ref a package entry names. @param {EnvPackage | undefined} entry */
const packageRef = entry => (typeof entry === 'string' ? entry : (entry?.ref ?? entry?.root ?? null));

/**
 * Diff or apply a declarative `chronolog-env/v1` manifest/lock (`packages`, `seeds`, `sql`, `policy`)
 * to the page's Wasm OS topic (`os/desktop` or `os/dev`). Defaults to `preview: true`!
 * @param {SandboxWriter} session
 * @param {{ lock?: EnvLock | null, topic?: string | null, drive?: string, sqlTopic?: string, domain?: string | null, prune?: boolean, preview?: boolean, operationId?: string | null }} [options]
 */
export async function pageEnvApply(session, {
  lock = null,
  topic = null,
  drive = 'vfs',
  sqlTopic = 'db',
  domain = null,
  prune = false,
  preview = true,
  operationId = null,
} = {}) {
  if (!lock || typeof lock !== 'object') {
    throw Object.assign(new Error('Expected a chronolog-env/v1 lock or manifest object.'), { code: 'invalid_env_lock' });
  }
  const osTopic = (await findOsTopic(session, topic)) || 'os/desktop';
  const resolvedDomain = resolveSandboxDomain(session, domain, osTopic);
  const current = /** @type {OsEnvironment | null} */ (await session.query(osTopic, { query: 'environment', arguments: {} }).catch(() => null));
  /** @type {Readonly<Record<string, EnvPackage>>} */
  const currentPkgs = current?.packages && typeof current.packages === 'object' ? current.packages : {};
  /** @type {Readonly<Record<string, EnvPackage>>} */
  const desiredPkgs = lock.packages && typeof lock.packages === 'object' ? lock.packages : {};
  /** @type {{ name: string, ref: string | null }[]} */
  const addedPackages = [];
  /** @type {{ name: string, from: string, to: string }[]} */
  const updatedPackages = [];
  /** @type {string[]} */
  const removedPackages = [];
  for (const [name, spec] of Object.entries(desiredPkgs)) {
    const desiredRef = packageRef(spec);
    const curRef = packageRef(currentPkgs[name]);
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

  /** @type {SandboxUpdate[]} */
  const updates = [];
  if (addedPackages.length || updatedPackages.length || removedPackages.length || lock.policy) {
    /** @type {Record<string, { ref: string, description?: string }>} */
    const addMap = {};
    /** @type {Record<string, string | null>} */
    const expectedMap = {};
    for (const [name, spec] of Object.entries(desiredPkgs)) {
      const desiredRef = packageRef(spec);
      const curRef = packageRef(currentPkgs[name]);
      if (desiredRef && desiredRef !== curRef) {
        addMap[name] = {
          ref: desiredRef,
          ...(typeof spec === 'object' && typeof spec?.description === 'string' ? { description: spec.description } : {}),
        };
        expectedMap[name] = curRef ?? null;
      }
    }
    for (const name of removedPackages) {
      const curRef = packageRef(currentPkgs[name]);
      expectedMap[name] = curRef ?? null;
    }
    updates.push({
      topic: osTopic,
      command: 'applyEnv',
      input: {
        packages: addMap,
        expected: expectedMap,
        remove: removedPackages,
        ...(lock.policy ? { policy: lock.policy } : {}),
        ...(current?.envRevision !== undefined ? { expectedRevision: current.envRevision } : {}),
      },
    });
  }
  for (const [rawPath, text] of seeds) {
    const cleanPath = normalizeSafeVfsPath(rawPath);
    const exists = /** @type {DriveStat | null} */ (await session.query(drive, { query: 'stat', arguments: { path: cleanPath } }).catch(() => null));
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
  const sub = await session.submit({ domain: resolvedDomain, operationId: opId, attest: true, updates });
  const done = await sub.materialized();
  if (typeof session.sync === 'function') await session.sync();
  if (done.outcome !== 'accepted') {
    throw Object.assign(new Error(`applyEnv refused: ${done.rejectionCode ?? 'refused'}`), { code: done.rejectionCode ?? 'env_apply_refused' });
  }
  return { ...plan, preview: false, applied: true, operationId: opId };
}

const ALLOWED_WASI_EXT_IMPORTS = new Set([
  'dup2', 'pipe', 'posix_spawn', 'proc_ids', 'fd_stat', 'path_stat', 'sig_next', 'tty_get', 'tty_set', 'waitpid',
]);

/** @param {Uint8Array} bytes */
function stripCustomWasmSections(bytes) {
  if (bytes.length < 8 || bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
    return bytes;
  }
  const kept = [bytes.subarray(0, 8)];
  let pos = 8;
  while (pos < bytes.length) {
    const start = pos;
    const id = bytes[pos++];
    let size = 0, shift = 0;
    while (pos < bytes.length) {
      const b = bytes[pos++];
      size |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
      if (shift > 35) return bytes;
    }
    const end = pos + size;
    if (end > bytes.length) return bytes;
    if (id !== 0) kept.push(bytes.subarray(start, end));
    pos = end;
  }
  const total = kept.reduce((s, c) => s + c.byteLength, 0);
  if (total === bytes.byteLength) return bytes;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of kept) { out.set(c, off); off += c.byteLength; }
  return out;
}

/** @param {SandboxReader} session @param {string} drive @param {string} rawPath @param {SandboxContent | null} [contentOverride] @returns {Promise<Uint8Array>} */
async function readVfsBinary(session, drive, rawPath, contentOverride = null) {
  const contentApi = contentOverride ?? session.content;
  const vfsPath = normalizeSafeVfsPath(rawPath);
  const st = /** @type {DriveStat | null} */ (await session.query(drive, { query: 'stat', arguments: { path: vfsPath } }).catch(() => null));
  if (!st || st.kind !== 'file') {
    throw Object.assign(new Error(`Compiled Wasm file not found in VFS: ${vfsPath}`), { code: 'file_not_found' });
  }
  const size = Number(st.size ?? 0);
  if (size <= 0 || size > 16 * 1024 * 1024) {
    throw Object.assign(new Error(`VFS binary size out of bounds (${size} bytes): ${vfsPath}`), { code: 'package_too_large' });
  }
  // Large files written by OS commands (e.g. Clang-compiled Wasm binaries) are stored by CAS ref.
  if (!st.pageRoot && typeof st.ref === 'string' && /^cas:sha256-[0-9a-f]{64}$/u.test(st.ref)) {
    if (typeof contentApi?.get === 'function') {
      const blob = await contentApi.get(st.ref.slice('cas:sha256-'.length));
      if (blob instanceof Uint8Array && blob.byteLength > 0) return blob;
    }
  }
  // Read full file (in chunks when larger than a single readRange response)
  /** @type {Uint8Array[]} */
  const chunks = [];
  let offset = 0;
  while (offset < size) {
    const res = /** @type {DriveChunk | null} */ (await session.query(drive, { query: 'readRange', arguments: { path: vfsPath, offset, length: Math.min(256 * 1024, size - offset) } }));
    if (!res) break;
    if (!res.pageRoot && typeof res.ref === 'string' && /^cas:sha256-[0-9a-f]{64}$/u.test(res.ref) && typeof contentApi?.get === 'function') {
      const blob = await contentApi.get(res.ref.slice('cas:sha256-'.length));
      if (blob instanceof Uint8Array && blob.byteLength > 0) return blob;
    }
    if (typeof res.base64 !== 'string') break;
    const part = decodeBase64Bytes(res.base64);
    if (part.byteLength === 0) break;
    chunks.push(part);
    offset += part.byteLength;
    if (res.eof === true) break;
  }
  // A read that stopped short is no file: a truncated binary must not be installed or published
  if (offset !== size) {
    throw Object.assign(new Error(`Read ${offset} of ${size} bytes of ${vfsPath}; try again once the drive has synced.`), { code: 'file_read_incomplete' });
  }
  if (chunks.length === 1) return chunks[0];
  const merged = new Uint8Array(chunks.reduce((s, c) => s + c.byteLength, 0));
  let pos = 0;
  for (const c of chunks) { merged.set(c, pos); pos += c.byteLength; }
  return merged;
}

/**
 * Install or upgrade a WASI CLI binary (`kind: 'cli'`) into `os/<name>` `/pkg/<name>` — either
 * from local `wasmBase64` OR directly from an in-VM compiled file (`vfsPath`, e.g. built with
 * `/pkg/cc`, `/pkg/wcc`, or `make`) — OR a versioned Wasm GUI app (`kind: 'gui'`) into
 * `wm.installPackage` (with CAS content upload and `preview: true` default).
 * @param {SandboxWriter} session
 * @param {{ kind?: string, name?: string, title?: string | null, description?: string | null, vfsPath?: string | null, wasmBase64?: string | null, packageBase64?: string | null, strip?: boolean, base?: string | null, remove?: boolean, topic?: string | null, wmTopic?: string, drive?: string, domain?: string | null, preview?: boolean, operationId?: string | null }} [options]
 * @returns {Promise<PackageInstall>}
 */
export async function pagePackageInstall(session, {
  kind = 'cli',
  name,
  title = null,
  description = null,
  vfsPath = null,
  wasmBase64 = null,
  packageBase64 = null,
  strip = true,
  base = null,
  remove = false,
  topic = null,
  wmTopic = 'wm',
  drive = 'vfs',
  domain = null,
  preview = true,
  operationId = null,
} = {}) {
  const cleanName = String(name || '').trim();
  if (!cleanName) throw Object.assign(new Error('Package name is required.'), { code: 'invalid_package' });
  const resolvedDomain = resolveSandboxDomain(session, domain, kind === 'gui' ? wmTopic : (topic || drive));
  if (kind === 'gui') {
    const pkgId = cleanName.startsWith('pkg-') ? cleanName : `pkg-${cleanName}`;
    if (!/^pkg-[a-z][a-z0-9-]{0,47}$/u.test(pkgId)) {
      throw Object.assign(new Error(`Invalid GUI package name "${pkgId}" (expected pkg-[a-z0-9-]+).`), { code: 'invalid_package' });
    }
    const bytes = remove
      ? new Uint8Array(0)
      : (typeof vfsPath === 'string' && vfsPath.trim()
          ? await readVfsBinary(session, drive, vfsPath)
          : decodeBase64Bytes(packageBase64 || wasmBase64 || ''));
    if (!remove && !bytes.byteLength) throw Object.assign(new Error('packageBase64 or vfsPath is required to install a GUI package.'), { code: 'invalid_package' });
    if (bytes.byteLength > 1048576) throw Object.assign(new Error('GUI package exceeds 1 MiB limit.'), { code: 'package_too_large' });
    const build = remove ? null : await sha256Hex(bytes);
    /** @type {PackageInstall} */
    const plan = { kind: 'gui', name: pkgId, title: title || pkgId, build, bytes: bytes.byteLength, ...(vfsPath ? { vfsPath: normalizeSafeVfsPath(vfsPath) } : {}), remove: Boolean(remove), preview: preview !== false };
    if (preview !== false) return plan;
    /** @type {SandboxUpdate[]} */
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
    const sub = await session.submit({ domain: resolvedDomain, operationId: opId, attest: true, updates });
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
  const osTopic = (await findOsTopic(session, topic)) || 'os/desktop';
  let rawBytes = remove
    ? new Uint8Array(0)
    : (typeof vfsPath === 'string' && vfsPath.trim()
        ? await readVfsBinary(session, drive, vfsPath)
        : decodeBase64Bytes(wasmBase64 || ''));
  if (!remove && !rawBytes.byteLength) {
    throw Object.assign(new Error('wasmBase64 or vfsPath is required to install a CLI WASI binary.'), { code: 'invalid_package' });
  }
  const rawLen = rawBytes.byteLength;
  const bytes = (!remove && strip !== false) ? stripCustomWasmSections(rawBytes) : rawBytes;
  /** @type {PackageInstall['abi'] | null} */
  let abi = null;
  if (!remove && typeof WebAssembly?.compile === 'function') {
    const mod = await WebAssembly.compile(/** @type {Uint8Array<ArrayBuffer>} */ (bytes));
    const exports = WebAssembly.Module.exports(mod);
    const imports = WebAssembly.Module.imports(mod);
    const hasStart = exports.some(e => e.name === '_start' && e.kind === 'function');
    const hasMem = exports.some(e => e.name === 'memory' && e.kind === 'memory');
    const badImport = imports.find(i =>
      i.kind !== 'function' || (i.module !== 'wasi_snapshot_preview1' && !(i.module === 'wasi_ext' && ALLOWED_WASI_EXT_IMPORTS.has(i.name)))
    );
    if (!hasStart || !hasMem || badImport) {
      throw Object.assign(
        new Error(`WASI ABI invalid for ${cleanName}: expected _start, memory, and only wasi_snapshot_preview1/wasi_ext imports${badImport ? ` (unexpected ${badImport.module}.${badImport.name})` : ''}.`),
        { code: 'wasi_abi_invalid' },
      );
    }
    const usesPosixExt = imports.some(i => i.module === 'wasi_ext');
    abi = { format: 'wasi-proc-v3', posixExt: usesPosixExt, importCount: imports.length, exportCount: exports.length };
  }
  const digest = remove ? null : await sha256Hex(bytes);
  /** @type {PackageInstall} */
  const plan = {
    kind: 'cli',
    topic: osTopic,
    name: cleanName,
    targetPath: `/pkg/${cleanName}`,
    ...(vfsPath ? { vfsPath: normalizeSafeVfsPath(vfsPath) } : {}),
    sha256: digest,
    bytes: bytes.byteLength,
    ...(rawLen !== bytes.byteLength ? { rawBytes: rawLen, savedBytes: rawLen - bytes.byteLength } : {}),
    ...(abi ? { abi } : {}),
    remove: Boolean(remove),
    preview: preview !== false,
  };
  if (preview !== false) return plan;

  let ref = null;
  /** @type {string[]} */
  let contentHashes = [];
  if (!remove) {
    if (typeof session.content?.put !== 'function') {
      throw Object.assign(new Error('Session does not support content.put for WASI binary upload.'), { code: 'content_unsupported' });
    }
    const stored = await session.content.put(bytes, { domain: resolvedDomain, deduplicate: true, mediaType: 'application/wasm' });
    ref = typeof stored === 'string' ? stored : (stored?.ref ?? (stored?.hash ? `cas:sha256-${stored.hash}` : null));
    // An encrypted page keeps content by a key's reference, not by hash: a package cannot name it
    if (!ref) throw Object.assign(new Error('This page encrypts its content, so a CLI package cannot be installed from here.'), { code: 'content_unsupported' });
    if (ref.startsWith('cas:sha256-')) contentHashes = [ref.slice('cas:sha256-'.length)];
  }
  const opId = typeof operationId === 'string' && operationId ? operationId : `pkg-cli.${globalThis.crypto.randomUUID()}`;
  const sub = await session.submit({
    domain: resolvedDomain,
    ...(contentHashes.length ? { content: contentHashes } : {}),
    operationId: opId,
    attest: true,
    updates: [{
      topic: osTopic,
      command: remove ? 'removePackage' : 'installPackage',
      input: remove
        ? { name: cleanName }
        : { name: cleanName, ref, ...(description ? { description } : {}) },
    }],
  });
  const done = await sub.materialized();
  if (typeof session.sync === 'function') await session.sync();
  if (done.outcome !== 'accepted') {
    throw Object.assign(new Error(`CLI package install refused: ${done.rejectionCode ?? 'refused'}`), { code: done.rejectionCode ?? 'install_refused' });
  }
  return { ...plan, ref, preview: false, installed: true, operationId: opId };
}

export const SOURCE_CHECK_FORMAT = 'tendriller-source-check/v1';

/** @param {readonly SandboxFile[]} entries @returns {Promise<PreparedPublication>} */
async function defaultPrepareCheckEntries(entries) {
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const files = [];
  const manifestLines = [];
  for (const { path, bytes, type } of sorted) {
    const hash = await sha256Hex(bytes);
    files.push({ path, hash, size: bytes.byteLength, type });
    manifestLines.push(`${path}:${hash}`);
  }
  const treeHash = await sha256Hex(UTF8_ENCODER.encode(manifestLines.join('\n')));
  return { files, assets: [], treeRoot: `cas:sha256-${treeHash}`, tree: { bytes: new Uint8Array(), links: [] }, blobs: [] };
}

const sourceUnreadable = (/** @type {string} */ commitSha, /** @type {string} */ why) => Object.assign(
  new Error(`The source of ${commitSha.slice(0, 12)} could not be read (${why}), so it cannot be checked.`),
  { code: 'source_ref_unreadable', commitSha },
);

/**
 * `ref`'s commit on `chronolog/source` and, with `withFiles`, every file of its tree. A tree or file
 * it cannot read refuses the check (`source_ref_unreadable`): checking part of a commit, or the
 * drive in its place, would report a result for code it did not check.
 * @param {SandboxReader} session
 * @param {string | null} ref
 * @param {{ withFiles?: boolean }} [options]
 * @returns {Promise<{ commitSha: string | null, files: Record<string, Uint8Array> | null, defaultBranch?: string }>}
 */
async function readSourceSnapshotForCheck(session, ref, { withFiles = true } = {}) {
  let commitSha = null;
  let defaultBranch;
  try {
    const summary = /** @type {SourceQueryAnswers['summary'] | null} */ (await session.query('source', { kind: 'summary' }));
    if (!summary || typeof summary !== 'object') return { commitSha: null, files: null };
    defaultBranch = typeof summary.defaultBranch === 'string' ? summary.defaultBranch : 'main';
    if (typeof ref === 'string' && ref.trim()) {
      const clean = ref.trim();
      if (/^[0-9a-f]{40}$/u.test(clean)) {
        commitSha = clean;
      } else {
        const resolved = /** @type {SourceQueryAnswers['resolve'] | null} */ (await session.query('source', {
          kind: 'resolve',
          ref: clean.startsWith('refs/') ? clean : `refs/heads/${clean}`,
          peel: true,
        }));
        commitSha = typeof resolved?.sha === 'string' ? resolved.sha : null;
      }
    } else if (typeof summary.head === 'string') {
      commitSha = summary.head;
    }
  } catch {
    return { commitSha: null, files: null };
  }
  if (!commitSha || !withFiles) return { commitSha, files: null, defaultBranch };
  const commitsRes = /** @type {SourceQueryAnswers['commits'] | null} */ (await session.query('source', { kind: 'commits', shas: [commitSha] }).catch(() => null));
  const head = commitsRes?.commits?.[0];
  if (!head?.treeRef) throw sourceUnreadable(commitSha, 'no commit tree');
  const content = session.content;
  if (typeof content?.get !== 'function') throw sourceUnreadable(commitSha, 'no content store');
  const dec = new TextDecoder();
  /** @type {Record<string, Uint8Array>} */
  const files = {};
  const read = async (/** @type {SourceContentRef} */ ref) => {
    const bytes = await content.get(ref).catch(() => null);
    if (!bytes) throw sourceUnreadable(commitSha, `missing ${String(ref).slice(0, 24)}`);
    return bytes;
  };
  /** @param {SourceContentRef} treeRef @param {string} prefix @returns {Promise<void>} */
  const walk = async (treeRef, prefix) => {
    const parsed = /** @type {{ entries?: [name: string, mode: string, sha: string, ref: SourceContentRef | null][] } | null} */ (JSON.parse(dec.decode(await read(treeRef))));
    for (const item of Array.isArray(parsed?.entries) ? parsed.entries : []) {
      const [name, mode, _sha, childRef] = item;
      const rel = prefix ? `${prefix}/${name}` : name;
      if (mode === '40000' || mode === '040000') {
        if (!childRef) throw sourceUnreadable(commitSha, `missing ${rel}`);
        await walk(childRef, rel);
      }
      else if (childRef) files[rel] = await read(childRef);
    }
  };
  await walk(head.treeRef, '');
  return { commitSha, files: Object.keys(files).length > 0 ? files : null, defaultBranch };
}

/**
 * Deterministic in-log CI / pre-merge check (`tendriller-source-check/v1`).
 * Runs completely inside an isolated ephemeral `preview: true` branch (zero log writes):
 * 1. Resolves `ref` on `chronolog/source` (works on BOTH public and encrypted private repos)
 * 2. Lints `domain.mjs` via `tendril-build` + optional QuickJS reducer dry-run
 * 3. Compiles the full page with Oxc Wasm (`tendril-build.wasm`)
 * 4. Optionally executes a shell test command (`cmd`) inside the same isolated OS sandbox
 * @param {SandboxSession} session
 * @param {{ ref?: string | null, topic?: string | null, domain?: string | null, drive?: string, cmd?: string | null, lint?: boolean, build?: boolean, minify?: boolean, sourceFiles?: SandboxSourceFiles | null }} [options]
 * @param {{ prepareEntries?: PrepareEntries | null, dryRunReducer?: ((path: string, source: string) => unknown) | null }} [hooks]
 */
export async function runSourceCheck(session, {
  ref = null,
  topic = undefined,
  domain = null,
  drive = 'vfs',
  cmd = null,
  lint = true,
  build = true,
  minify = true,
  sourceFiles = null,
} = {}, { prepareEntries = null, dryRunReducer = null } = {}) {
  const started = Date.now();
  const osTopic = await resolveOsTopic(session, topic);
  const resolvedDomain = resolveSandboxDomain(session, domain, osTopic);

  let commitSha = null;
  let effectiveFiles = sourceFiles && typeof sourceFiles === 'object' ? sourceFiles : null;
  if (!effectiveFiles && ref) {
    const snap = await readSourceSnapshotForCheck(session, ref);
    commitSha = snap.commitSha;
    effectiveFiles = snap.files;
    if (!commitSha) {
      throw Object.assign(new Error(`Source ref "${ref}" could not be resolved on chronolog/source.`), { code: 'source_ref_not_found' });
    }
    if (!effectiveFiles) throw sourceUnreadable(commitSha, 'empty tree');
  } else if (!effectiveFiles) {
    // Only HEAD's name: the check builds the drive's source as it is
    const snap = await readSourceSnapshotForCheck(session, null, { withFiles: false });
    commitSha = snap.commitSha;
  }

  let reducerDryRun = null;
  if (typeof dryRunReducer === 'function') {
    const domainBytes = effectiveFiles?.['domain.mjs'];
    if (domainBytes) {
      const domainSource = domainBytes instanceof Uint8Array ? new TextDecoder().decode(domainBytes) : String(domainBytes);
      try {
        await dryRunReducer('domain.mjs', domainSource);
        reducerDryRun = { ok: true, path: 'domain.mjs' };
      } catch (err) {
        reducerDryRun = { ok: false, path: 'domain.mjs', error: errorText(err) };
      }
    }
  }

  let buildSummary = null;
  let lintResult = null;
  let buildOk = true;
  if (build !== false || lint !== false) {
    const built = await runSandboxPageBuild(session, {
      topic: osTopic,
      domain: resolvedDomain,
      drive,
      pageDir: effectiveFiles ? '/mnt/src' : 'auto',
      outDir: '/mnt/dist',
      minify: minify !== false,
      lint: lint !== false,
      lintOnly: build === false,
      preview: true,
      ...(effectiveFiles ? { sourceFiles: effectiveFiles } : {}),
    }, {
      prepareEntries: prepareEntries ?? defaultPrepareCheckEntries,
      persistCas: null,
    });
    buildOk = built.ok === true;
    lintResult = built.lint ?? null;
    buildSummary = {
      ok: built.ok === true,
      stage: built.stage ?? 'build',
      treeRoot: built.treeRoot ?? null,
      fileCount: Array.isArray(built.files) ? built.files.length : 0,
      buildMs: built.buildMs ?? null,
      ...(built.stderr ? { stderr: built.stderr } : {}),
      ...(built.rejectionCode ? { rejectionCode: built.rejectionCode } : {}),
    };
  }

  let tests = null;
  let testsOk = true;
  if (typeof cmd === 'string' && cmd.trim()) {
    // The tests run on the source being checked: a branch with the same files staged as the build's
    // (`/mnt/src`), not the live drive
    let testRun;
    if (effectiveFiles) {
      const branch = await session.branch({ domain: resolvedDomain });
      try {
        await stageSourceFiles(branch, { domain: resolvedDomain, drive, pageDir: '/mnt/src', sourceFiles: effectiveFiles, isBranch: true });
        testRun = await execOsCmd(branch, { topic: osTopic, domain: resolvedDomain, drive, cmd: cmd.trim(), isBranch: true, applyDrive: false });
      } finally {
        await branch.close();
      }
    } else {
      testRun = await invokeLogTool(session, {
        topic: osTopic,
        domain: resolvedDomain,
        drive,
        cmd: cmd.trim(),
        preview: true,
      });
    }
    const exitCode = testRun.result?.exitCode ?? (testRun.accepted ? 0 : 1);
    testsOk = Boolean(testRun.accepted && exitCode === 0);
    tests = {
      ok: testsOk,
      cmd: cmd.trim(),
      exitCode,
      stdout: String(testRun.result?.stdout ?? ''),
      stderr: String(testRun.result?.stderr ?? ''),
    };
  }

  const dryRunOk = reducerDryRun ? reducerDryRun.ok === true : true;
  const ok = buildOk && testsOk && dryRunOk;
  return {
    format: SOURCE_CHECK_FORMAT,
    ok,
    ref: ref ?? 'HEAD',
    commitSha,
    topic: osTopic,
    treeRoot: buildSummary?.treeRoot ?? null,
    lint: lintResult,
    ...(reducerDryRun ? { reducerDryRun } : {}),
    build: buildSummary,
    ...(tests ? { tests } : {}),
    checkedAtMs: Date.now(),
    durationMs: Date.now() - started,
  };
}
