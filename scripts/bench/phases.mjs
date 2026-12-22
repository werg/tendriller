// Where a page creation's time and requests went, from the CLI processes' trace
// (scripts/bench/trace-preload.mjs) and the host's request log (scripts/harness/front-worker.mjs).
//
// Each moment of the page's creation belongs to the innermost phase running then: a span the
// product code marks, else the CLI process (its startup, module loading and unmarked work), else
// the bench between processes. A phase's `ms` is that exclusive time, so the phases add up to the
// page's time; `totalMs` includes its nested phases. Each host request belongs to the phase
// running when the host received it.
import { readFile } from 'node:fs/promises';

const SEP = ' › ';

/** The JSON lines of a trace file (none when it does not exist). */
export async function readTrace(path) {
  const text = await readFile(path, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

/** The phase tree of `records` within [start, end]: the root, one node per process, one per span. */
function phaseNodes(records, start, end) {
  const root = { id: 'root', path: 'bench', start, end, depth: 0 };
  const nodes = new Map(/** @type {[string, { id: string, path?: string, start: number, end: number, depth?: number, parentId?: string, parentRecord?: string, pid?: number, name?: string }][]} */ ([['root', root]]));
  const exits = new Map(records.filter(r => r.type === 'process-exit').map(r => [r.pid, r.end]));
  const lastSeen = new Map();
  for (const r of records) lastSeen.set(r.pid, Math.max(lastSeen.get(r.pid) ?? -Infinity, r.end ?? r.start ?? -Infinity));
  for (const r of records) if (r.type === 'process') {
    nodes.set(`p${r.pid}`, { id: `p${r.pid}`, parentId: 'root', name: r.step ?? r.script ?? `pid ${r.pid}`, start: r.start, end: exits.get(r.pid) ?? lastSeen.get(r.pid) ?? end });
  }
  // A span runs in its parent span, else in its process (a span of a process without a record, in the root)
  for (const r of records) if (r.type === 'span') nodes.set(r.id, { id: r.id, parentRecord: r.parent, pid: r.pid, name: r.name, start: r.start, end: r.end });
  for (const node of nodes.values()) if (node.parentId === undefined && node !== root) {
    node.parentId = node.parentRecord && nodes.has(node.parentRecord) ? node.parentRecord : nodes.has(`p${node.pid}`) ? `p${node.pid}` : 'root';
  }
  const place = node => {
    if (node.path !== undefined) return node;
    const parent = place(nodes.get(node.parentId));
    node.path = parent === root ? node.name : parent.path + SEP + node.name;
    node.depth = parent.depth + 1;
    return node;
  };
  return [...nodes.values()].map(place);
}

/** The innermost node running at `t` (the deepest; of equals, the latest started). */
function innermost(nodes, t) {
  let best = null;
  for (const node of nodes) {
    if (!(node.start <= t && t < node.end)) continue;
    if (!best || node.depth > best.depth || (node.depth === best.depth && node.start > best.start)) best = node;
  }
  return best;
}

/**
 * `[{ name, ms, totalMs, count, requests, bytes, sentBytes, receivedBytes }]` in the order the
 * phases first started, from trace `records` and host `requests` (`{ t, requestBytes, bytes }`)
 * within the page's [start, end].
 */
export function phaseBreakdown({ records, requests = [], start, end }) {
  const nodes = phaseNodes(records, start, end).map(node => ({ ...node, start: Math.max(start, node.start), end: Math.min(end, node.end) }))
    .filter(node => node.end > node.start || node.id === 'root');
  const phases = new Map();
  const phase = path => {
    let p = phases.get(path);
    if (!p) phases.set(path, p = { name: path, first: Infinity, ms: 0, totalMs: 0, count: 0, requests: 0, bytes: 0, sentBytes: 0, receivedBytes: 0 });
    return p;
  };
  for (const node of nodes) {
    const p = phase(node.path);
    p.first = Math.min(p.first, node.start);
    if (node.id !== 'root') { p.count += 1; p.totalMs += node.end - node.start; }
  }
  const bounds = [...new Set(nodes.flatMap(node => [node.start, node.end]))].sort((a, b) => a - b);
  for (let i = 0; i + 1 < bounds.length; i++) {
    const [a, b] = [bounds[i], bounds[i + 1]];
    const node = innermost(nodes, (a + b) / 2);
    if (node) phase(node.path).ms += b - a;
  }
  for (const item of requests) {
    const node = innermost(nodes, Math.min(Math.max(item.t, start), end - 1e-6)) ?? nodes[0];
    const p = phase(node.path);
    p.requests += 1;
    p.sentBytes += item.requestBytes ?? 0;
    p.receivedBytes += item.bytes ?? 0;
    p.bytes = p.sentBytes + p.receivedBytes;
  }
  phase('bench').totalMs = end - start;
  return [...phases.values()].sort((x, y) => x.first - y.first)
    .map(({ name, ms, totalMs, count, requests: n, bytes, sentBytes, receivedBytes }) =>
      ({ name, ms: Math.round(ms), totalMs: Math.round(totalMs), count, requests: n, bytes, sentBytes, receivedBytes }));
}

/** Function names of a fetch's frames, without the HTTP plumbing beneath the code that asked. */
const PLUMBING = /^(?:\(anonymous\)|fetch|tracedFetch|traceSpan|doFetch|call|request|Object\.request|.*\.request|.*#withHostClock|.*#withTimeout)$/u;
const callerOf = frames => (frames ?? []).map(f => f.split(' ')[0]).filter(fn => !PLUMBING.test(fn)).slice(0, 6);

/**
 * What the page's `pullAfter` requests were for: grouped by the process, the phase they ran in and
 * the code that made them, with how many came back empty (no entries, nothing more: a poll that
 * waited), the domains and distinct cursors they asked for, and how they were spread in time.
 */
export function pullBreakdown({ records, start }) {
  const steps = new Map(records.filter(r => r.type === 'process').map(r => [r.pid, r.step]));
  const spans = new Map(records.filter(r => r.type === 'span').map(r => [r.id, r]));
  const spanPath = id => {
    const names = [];
    for (let span = spans.get(id); span; span = spans.get(span.parent)) names.unshift(span.name);
    return names.join(SEP);
  };
  const groups = new Map();
  for (const r of records) {
    if (r.type !== 'fetch' || !r.route?.endsWith('/pullAfter')) continue;
    const caller = callerOf(r.frames);
    const key = [r.pid, r.span ? spanPath(r.span) : '', caller.join(' < ')].join('|');
    let g = groups.get(key);
    if (!g) groups.set(key, g = { step: steps.get(r.pid) ?? null, phase: r.span ? spanPath(r.span) : null, caller, example: r.frames ?? [], count: 0, empty: 0, withEntries: 0, failed: 0, domains: {}, cursors: new Set(), at: [], waitedMs: 0 });
    g.count += 1;
    const shape = r.result ?? null;
    if (r.error || (r.status ?? 200) >= 400) g.failed += 1;
    else if ((shape?.arrays?.entries ?? 0) > 0) g.withEntries += 1;
    else if (shape && shape.values?.more !== true && Object.values(shape.arrays ?? {}).every(n => n === 0)) g.empty += 1;
    if (r.pull?.domain) g.domains[r.pull.domain] = (g.domains[r.pull.domain] ?? 0) + 1;
    if (r.pull?.cursor) g.cursors.add(`${r.pull.domain}@${r.pull.cursor}`);
    g.at.push(r.start - start);
    g.waitedMs += (r.end ?? r.start) - r.start;
  }
  return [...groups.values()].sort((a, b) => b.count - a.count).map(g => {
    const at = g.at.sort((a, b) => a - b);
    const gaps = at.slice(1).map((t, i) => t - at[i]).sort((a, b) => a - b);
    const { cursors, at: _at, ...rest } = g;
    return { ...rest, distinctCursors: cursors.size, firstMs: Math.round(at[0] ?? 0), lastMs: Math.round(at.at(-1) ?? 0),
      medianGapMs: gaps.length ? Math.round(gaps[Math.floor(gaps.length / 2)]) : null, waitedMs: Math.round(g.waitedMs) };
  });
}

/** Requests the host saw that this trace's fetches did not make (sockets, other processes), by route. */
export function untracedRoutes({ records, requests }) {
  const counts = new Map();
  for (const item of requests) { const route = `${item.method} ${item.route}${item.ws ? ' [ws]' : ''}`; counts.set(route, (counts.get(route) ?? 0) + 1); }
  for (const r of records) if (r.type === 'fetch' && r.route) {
    const route = `${r.method} ${r.route}`;
    if (counts.has(route)) counts.set(route, counts.get(route) - 1);
  }
  return [...counts].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).map(([route, count]) => ({ route, count }));
}

/** One line of the phases that took at least `minShare` of the page's time (or `minMs`), in order. */
export function formatPhases(phases, { minShare = 0.02, minMs = 250 } = {}) {
  const total = phases.reduce((n, p) => n + p.ms, 0) || 1;
  return phases.filter(p => p.ms >= minMs || p.ms / total >= minShare)
    .map(p => `${p.name} ${(p.ms / 1000).toFixed(1)} s/${p.requests} req`).join('; ');
}

// Two fresh accounts took 34 requests each with the template already on
// the host. Include untraced calls and allow three requests for timing variation.
export const MAX_DESKTOP_REQUESTS = 37;
export function desktopRequestFailures(pages) {
  return pages.filter(page => !page.official &&
    (!Number.isSafeInteger(page.requests) || page.requests < 1 || page.requests > MAX_DESKTOP_REQUESTS));
}
