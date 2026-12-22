// SPDX-License-Identifier: MIT
/**
 * VFS and presence MCP tools for external coding agents (Claude, Cursor, Antigravity, CLI).
 *
 * Connects external agents directly into the multiplayer browser workspace:
 * - `page_vfs_read` / `page_vfs_tree` / `page_vfs_write`: direct VFS I/O (zero shell spawn)
 * - `page_presence_announce`: what the agent is doing, in its device's presence (`session.presence`)
 */

/** @typedef {{ type: string, pattern?: string, maxLength?: number, minimum?: number, maximum?: number, enum?: string[] }} Schema */
/** A tool call's arguments once `validate` has held them to the tool's schema (which fields a tool has depends on its name).
 * @typedef {{ path: string, text: string, mediaType?: string, vfsTopic?: string, preview?: boolean, operationId?: string, maxEntries?: number,
 *   phase: string, label?: string, summary?: string, targetPath?: string, [key: string]: unknown }} ToolArgs */
/** The attached page session, as far as these tools use it.
 * @typedef {import('@tendriller/core/presence').PresenceSession & {
 *   query(topic: string, input: object): Promise<unknown>,
 *   simulate(request: { updates: Parameters<import('@chronolog/peer-session').LogApplicationSession['simulate']>[0]['updates'] }): Promise<{ outcomes: readonly { outcome: string }[] }>,
 *   submit?: Parameters<typeof import('@tendriller/core/os-bridge').createOsBridge>[0]['submit'] }} StudioSession A query answers in the shape of its question */

const loadOsBridge = () => import('@tendriller/core/os-bridge').then(m => m.createOsBridge);
import { pagePresence } from '@tendriller/core/presence';

const invalid = (/** @type {string} */ message) => Object.assign(Error(message), { code: 'invalid_arguments' });
const fail = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(Error(message), { code });
const plain = (/** @type {unknown} */ value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const str = (/** @type {number} */ maxLength) => ({ type: 'string', maxLength });
const name = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$' };
const vfsPath = { type: 'string', pattern: '^/[^\\u0000]{0,1023}$' };
const opId = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.:#-]{0,95}$' };
const oneOf = (/** @type {string[]} */ ...values) => ({ type: 'string', enum: values });
const flag = { type: 'boolean' };
const tool = (/** @type {string} */ toolName, /** @type {string} */ description, /** @type {Record<string, Schema>} */ properties, /** @type {string[]} */ required = []) => ({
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
      phase: oneOf('idle', 'inspecting', 'reading', 'editing', 'running', 'drawing', 'compiling', 'ready', 'accepted', 'rejected', 'focused'),
      label: str(64),
      summary: str(128),
      targetPath: vfsPath,
    },
    ['phase'],
  ),
];

const schemas = new Map(studioTools.map(t => [t.name, t.inputSchema]));
export const isStudioTool = (/** @type {string} */ key) => schemas.has(key);

function matches(/** @type {unknown} */ value, /** @type {Schema} */ schema) {
  if (schema.type === 'integer') return Number.isSafeInteger(value) && /** @type {number} */ (value) >= /** @type {number} */ (schema.minimum) && /** @type {number} */ (value) <= /** @type {number} */ (schema.maximum);
  if (schema.type === 'boolean') return typeof value === 'boolean';
  return typeof value === 'string' &&
    (!schema.pattern || new RegExp(schema.pattern, 'u').test(value)) &&
    (!schema.maxLength || value.length <= schema.maxLength) &&
    (!schema.enum || schema.enum.includes(value));
}

/**
 * @param {string} key @param {unknown} given
 * @returns {asserts given is ToolArgs}
 */
function validate(key, given) {
  const schema = schemas.get(key);
  const args = /** @type {Record<string, unknown>} */ (given);
  if (!schema || !plain(given) || schema.required.some(f => !Object.hasOwn(args, f)) ||
      Object.entries(args).some(([f, v]) => !Object.hasOwn(schema.properties, f) || !matches(v, /** @type {Record<string, Schema>} */ (schema.properties)[f]))) {
    throw invalid('Invalid ' + key + ' arguments.');
  }
  if (key === 'page_vfs_write' && args.preview === false && !args.operationId) {
    throw invalid('Live VFS writes require a stable operationId.');
  }
}

function normalizeVfsPath(/** @type {string | undefined} */ raw) {
  const clean = String(raw || '/').replace(/\/+/gu, '/').replace(/\/$/u, '') || '/';
  return clean.startsWith('/mnt/') ? clean.slice(4) : (clean === '/mnt' ? '/' : clean);
}

async function readVfsText(/** @type {StudioSession} */ session, /** @type {string} */ path, vfsTopic = 'vfs') {
  const norm = normalizeVfsPath(path);
  const chunks = [];
  let offset = 0;
  const pageSize = 65_536;
  while (true) {
    const res = /** @type {Partial<Record<'base64' | 'totalSize' | 'text' | 'content', unknown>> | null} */ (await session.query(vfsTopic, {
      query: 'readRange',
      arguments: { path: norm, offset, length: pageSize, encoding: 'base64' },
    }).catch(() => null));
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

/** @typedef {string | { path?: string, name?: string, kind?: string, type?: string, size?: number, isDirectory?: boolean }} VfsEntry */
async function listVfsTree(/** @type {StudioSession} */ session, rootPath = '/shared', { vfsTopic = 'vfs', maxEntries = 200 } = {}) {
  const start = normalizeVfsPath(rootPath);
  /** @type {{ path: string, name: string, kind: 'dir' | 'file', type: 'dir' | 'file', size: number | null }[]} */
  const entries = [];
  const walk = async (/** @type {string} */ dir) => {
    if (entries.length >= maxEntries) return;
    // Entries are names or records, in a list or under `entries`
    const listed = /** @type {VfsEntry[] & { entries?: VfsEntry[] } | null} */ (await session.query(vfsTopic, { query: 'readdir', arguments: { path: dir } }).catch(() => null));
    const items = Array.isArray(listed?.entries) ? listed.entries : (Array.isArray(listed) ? listed : []);
    for (const item of items) {
      if (entries.length >= maxEntries) break;
      const rawPath = typeof item === 'string' ? item : (item?.path ?? item?.name);
      if (!rawPath || rawPath === '.' || rawPath === '..') continue;
      const itemName = rawPath.includes('/') ? rawPath.slice(rawPath.lastIndexOf('/') + 1) : rawPath;
      if (!itemName || itemName === '.' || itemName === '..') continue;
      const childPath = rawPath.startsWith('/') ? rawPath : (dir === '/' ? `/${itemName}` : `${dir}/${itemName}`);
      const entry = typeof item === 'string' ? undefined : item;
      const isDir = entry?.type === 'dir' || entry?.kind === 'dir' || entry?.kind === 'directory' || entry?.isDirectory === true;
      entries.push({ path: childPath, name: itemName, kind: isDir ? 'dir' : 'file', type: isDir ? 'dir' : 'file', size: entry?.size ?? null });
      if (isDir) await walk(childPath);
    }
  };
  await walk(start);
  return entries;
}

/** Set this agent device's `who` and `activity` presence sections (the page session's one presence). */
/** @param {StudioSession} session @param {ToolArgs} args */
async function sendPresence(session, { phase, label = 'MCP Agent', summary = '', targetPath = undefined }) {
  const own = /** @type {Partial<import('@tendriller/core/presence').PagePresence> & { start?: () => unknown } | null | undefined} */ (session.presence);
  if (!own || own.available === false || typeof own.set !== 'function') return false;
  if (typeof own.start === 'function') {
    await Promise.resolve(own.start()).catch(() => {});
  }
  const presence = typeof own.section === 'function' ? /** @type {import('@tendriller/core/presence').PagePresence} */ (own) : pagePresence(session);
  if (!presence.available) return false;
  const cleanLabel = String(label).slice(0, 64);
  const slugHandle = cleanLabel.trim().toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 32);
  const validHandle = /^[a-z][a-z0-9_-]{1,31}$/u.test(slugHandle) ? slugHandle : null;
  await Promise.all([
    presence.set('who', { label: cleanLabel, kind: 'agent' }),
    presence.set('activity', { phase, ...(targetPath ? { path: targetPath } : {}), ...(summary ? { summary: String(summary).slice(0, 128) } : {}) }),
    ...(validHandle && !presence.section('agent') ? [presence.set('agent', {
      handle: validHandle,
      bio: `${cleanLabel} agent`.slice(0, 160),
      capabilities: ['chat', 'shell', 'vfs', 'apps'],
      wake: 'live',
      route: validHandle,
      routeReachable: true,
      workers: [{ consumerId: `agent-${validHandle}`, role: 'agent', topics: ['agent/message', 'os/desktop', 'wm'], state: 'listening', startedAtMs: Date.now() }],
    })] : []),
  ]).catch(() => {});
  return true;
}

/** @param {StudioSession} session @param {string} key @param {unknown} args */
export async function runStudioTool(session, key, args, /** @type {{ signal?: AbortSignal }} */ { signal } = {}) {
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
      const accepted = sim.outcomes.length > 0 && sim.outcomes.every((/** @type {{ outcome: string }} */ o) => o.outcome === 'accepted');
      return { vfsTopic, path, preview: true, accepted, outcomes: sim.outcomes };
    }
    // The OS bridge's write is the Desktop's own: guarded by the file's revision (a concurrent edit is refused, not
    // overwritten), chunked under the wire limit, parents created with it, pushed to the host, and a refused write
    // throws (vfs_write_rejected:<code>) instead of coming back inside a success.
    const createOsBridge = await loadOsBridge();
    const materialized = await createOsBridge(session, { vfsTopic }).writeFiles(
      [{ path, text: args.text, mediaType }], { push: typeof session.submit === 'function', signal, operationId: args.operationId });
    return { vfsTopic, path, preview: false, operationId: args.operationId, materialized };
  }

  if (key === 'page_presence_announce') {
    const sent = await sendPresence(session, args);
    return { sent, durable: false, phase: args.phase, label: args.label ?? 'MCP Agent' };
  }

  throw invalid('Unknown studio tool ' + key + '.');
}
