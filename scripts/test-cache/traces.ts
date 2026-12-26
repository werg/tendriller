// Turns the tracer's per-process trace files into one input set per test file.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { digestInputs, resolutionContext, type GlobInput, type InputContext, type InputSet } from './inputs.ts';

export interface TraceStartRecord {
  t: 'start';
  v: number;
  owner: string;
  pid: number;
  ppid: number;
  thread: number;
  spawn: string | null;
  argv: string[];
}

export type TraceEventRecord =
  | { t: 'u'; reason: string }
  | { t: 's'; id: string; cmd: string }
  | { t: 'w'; p: string }
  | { t: 'f'; p: string; size: number | null; mtime: number | null }
  | { t: 'd'; p: string }
  | { t: 'p'; p: string }
  | { t: 'r'; p: string }
  | { t: 'g'; pattern: string; cwd: string }
  | { t: 'x'; files: string[] };

export interface OwnerTrace {
  processes: TraceStartRecord[];
  records: TraceEventRecord[];
}

export interface TraceInputsResult {
  cacheable: boolean;
  reasons: string[];
  inputs: InputSet | null;
  processes?: number;
}

/** Every trace record, grouped by the test file (owner) whose processes wrote them. */
export function readTraces(traceDir: string): Map<string, OwnerTrace> {
  const owners = new Map<string, OwnerTrace>();
  let names: string[] = [];
  try { names = readdirSync(traceDir).filter(name => name.endsWith('.jsonl')); } catch {}
  for (const name of names) {
    const lines = readFileSync(join(traceDir, name), 'utf8').split('\n');
    let start: TraceStartRecord | null = null;
    const records: TraceEventRecord[] = [];
    for (const line of lines) {
      if (!line) continue;
      let record: TraceStartRecord | TraceEventRecord;
      try { record = JSON.parse(line) as TraceStartRecord | TraceEventRecord; } catch { continue; } // a line cut off by a kill
      if (record.t === 'start') start = record; else records.push(record);
    }
    if (!start) continue;
    let owner = owners.get(start.owner);
    if (!owner) {
      owner = { processes: [], records: [] };
      owners.set(start.owner, owner);
    }
    owner.processes.push(start);
    owner.records.push(...records);
  }
  return owners;
}

/**
 * The inputs of one test file from its traces: `{ cacheable, reasons, inputs, processes }`.
 * A test is uncacheable when any of its processes said so, when a child it started left no trace
 * (a non-Node program, or a Node process that dropped the tracer), when it wrote inside the
 * repository, or when a file it read changed while it ran.
 */
export function inputsFromTrace(ctx: InputContext, trace: OwnerTrace | undefined): TraceInputsResult {
  const reasons = new Set<string>();
  if (!trace) return { cacheable: false, reasons: ['no trace: the test file never started under the tracer'], inputs: null };
  const traced = new Set(trace.processes.map(start => start.spawn).filter((id): id is string => Boolean(id)));
  const files = new Map<string, { size: number | null; mtime: number | null } | null>();
  const dirs = new Set<string>();
  const probes = new Set<string>();
  const trees = new Set<string>();
  const globs = new Map<string, GlobInput>();
  const bundled = new Set<string>();
  for (const record of trace.records) {
    switch (record.t) {
      case 'u': reasons.add(record.reason); break;
      case 's': if (!traced.has(record.id)) reasons.add(`started a process the tracer cannot follow: ${record.cmd}`); break;
      case 'w': reasons.add(`writes inside the repository: ${relativeTo(ctx.root, record.p)}`); break;
      case 'f': if (!files.has(record.p)) files.set(record.p, record); break;
      case 'd': dirs.add(record.p); break;
      case 'p': probes.add(record.p); break;
      case 'r': trees.add(record.p); break;
      case 'g': globs.set(`${record.cwd}\0${record.pattern}`, { pattern: record.pattern, cwd: record.cwd }); break;
      case 'x': for (const path of record.files) bundled.add(path); break;
    }
  }
  for (const [path, record] of files) {
    if (!record) continue;
    let now: { size: number; mtime: number } | null = null;
    try { const stat = statSync(path); now = { size: stat.size, mtime: stat.mtimeMs }; } catch {}
    if ((now?.size ?? null) !== record.size || (now?.mtime ?? null) !== record.mtime) {
      reasons.add(`an input changed while the test ran: ${relativeTo(ctx.root, path)}`);
    }
  }
  // A bundler's resolution reads more than the files it bundles.
  const context = resolutionContext(ctx.root, [...bundled]);
  for (const path of context.files) if (!files.has(path)) files.set(path, null);
  for (const path of context.dirs) dirs.add(path);
  for (const path of context.probes) probes.add(path);
  const inputs = digestInputs(ctx, { files: [...files.keys()], dirs: [...dirs], probes: [...probes], trees: [...trees], globs: [...globs.values()] });
  return { cacheable: reasons.size === 0, reasons: [...reasons].sort(), inputs, processes: trace.processes.length };
}

const relativeTo = (root: string, path: string): string => path.startsWith(root + '/') ? path.slice(root.length + 1) : path;
