// OSC 7501 Program Status Protocol emitter & scanner for host terminals (Rex, Ghostty,
// Chronolog Desktop, etc.).
//
// Wire format (matching `@tendriller/kit/helpers/terminal-osc`):
//   \x1b]7501;state=<state>[:id=<id>][:kind=<permission|question|auth>][:progress=<0..100>][:app=<app>][:title=<b64>][:msg=<b64>]\x1b\\
import { readEffectiveConfigSync } from './config-cascade.ts';

export type OscProgramState = 'idle' | 'working' | 'done' | 'blocked' | 'error' | 'clear';
export type OscBlockedKind = 'permission' | 'question' | 'auth';

export interface OscStatusOptions {
  readonly state: OscProgramState;
  readonly id?: string;
  readonly kind?: OscBlockedKind;
  readonly progress?: number;
  readonly app?: string;
  readonly title?: string;
  readonly msg?: string;
}

export interface ParsedOsc7501 {
  readonly id: string;
  readonly state: OscProgramState;
  readonly kind?: OscBlockedKind;
  readonly progress?: number;
  readonly app?: string;
  readonly title?: string;
  readonly msg?: string;
}

const VALID_STATES = new Set<OscProgramState>(['idle', 'working', 'done', 'blocked', 'error', 'clear']);
const VALID_KINDS = new Set<OscBlockedKind>(['permission', 'question', 'auth']);
const CTRL_RE = /[\u0000-\u001f\u007f-\u009f]/gu;
const ID_SEG_RE = /^[A-Za-z0-9_.+-]{1,32}$/u;

function sanitizeId(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const segments = raw
    .split('/')
    .map(seg => seg.replace(/[^A-Za-z0-9_.+-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 32))
    .filter(seg => seg.length > 0 && seg !== '.' && seg !== '..')
    .slice(0, 8);
  if (segments.length === 0 || !segments.every(s => ID_SEG_RE.test(s))) return undefined;
  return segments.join('/');
}

/** `text` on one line of at most `maxChars` characters, cut between two of them to the `maxBytes` a terminal takes. */
function encodeBase64Field(text: string, maxChars: number, maxBytes: number): string {
  let clean = '', bytes = 0;
  for (const char of [...text.replace(CTRL_RE, ' ').replace(/\s+/gu, ' ').trim()].slice(0, maxChars)) {
    bytes += Buffer.byteLength(char);
    if (bytes > maxBytes) break;
    clean += char;
  }
  return Buffer.from(clean, 'utf8').toString('base64').replace(/=+$/u, '');
}

function decodeBase64Field(encoded: string, maxBytes = 512): string | null {
  if (!encoded || encoded.length > Math.ceil(maxBytes / 3) * 4 + 4) return null;
  const norm = encoded.replace(/-/gu, '+').replace(/_/gu, '/');
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(norm)) return null;
  const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4);
  try {
    const buf = Buffer.from(padded, 'base64');
    if (buf.length > maxBytes) return null;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return text.search(CTRL_RE) >= 0 ? null : text;
  } catch {
    return null;
  }
}

/** Normalize a progress value from either `0..1` (session/hub CLI convention) or `0..100` to integer `0..100`. */
export function normalizeOscProgress(progress: number | null | undefined): number | undefined {
  if (typeof progress !== 'number' || !Number.isFinite(progress)) return undefined;
  const scaled = progress >= 0 && progress <= 1 ? progress * 100 : progress;
  return Math.max(0, Math.min(100, Math.round(scaled)));
}

/** Format an `OSC 7501` escape sequence. */
export function formatOsc7501(options: OscStatusOptions): string {
  const parts = [`state=${options.state}`];
  const id = sanitizeId(options.id);
  if (id) parts.push(`id=${id}`);
  if (options.state === 'blocked' && options.kind && VALID_KINDS.has(options.kind)) {
    parts.push(`kind=${options.kind}`);
  }
  if (options.state === 'working' || options.state === 'blocked') {
    const pct = normalizeOscProgress(options.progress);
    if (pct !== undefined) parts.push(`progress=${pct}`);
  }
  if (options.app && /^[A-Za-z0-9_./+-]{1,64}$/u.test(options.app)) {
    parts.push(`app=${options.app}`);
  }
  if (options.title) parts.push(`title=${encodeBase64Field(options.title, 120, 256)}`);
  if (options.msg) parts.push(`msg=${encodeBase64Field(options.msg, 240, 512)}`);
  return `\x1b]7501;${parts.join(':')}\x1b\\`;
}

/** Map a Tendriller session/hub phase string into an `OSC 7501` state + optional blocked kind. */
export function phaseToOscState(
  phase: string | null | undefined,
  fallbackKind?: OscBlockedKind,
): { state: OscProgramState; kind?: OscBlockedKind } {
  const p = String(phase ?? 'working').trim().toLowerCase();
  if (p === 'working' || p === 'starting' || p === 'active' || p === 'running') {
    return { state: 'working' };
  }
  if (p === 'blocked' || p === 'paused') {
    return { state: 'blocked', kind: fallbackKind ?? 'permission' };
  }
  if (p === 'waiting') {
    return { state: 'blocked', kind: fallbackKind ?? 'question' };
  }
  if (p === 'done' || p === 'ended' || p === 'completed') {
    return { state: 'done' };
  }
  if (p === 'error' || p === 'failed') {
    return { state: 'error' };
  }
  if (p === 'idle') {
    return { state: 'idle' };
  }
  if (p === 'clear') {
    return { state: 'clear' };
  }
  return { state: 'working' };
}

export interface EmitOscStatusEnv {
  readonly json?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly workspaceDir?: string | null;
  readonly stream?: Pick<NodeJS.WriteStream, 'write' | 'isTTY'> | null;
}

/** Check whether `OSC 7501` emission is allowed in the current environment and config cascade. */
export function shouldEmitOscStatus({ json = false, env = process.env, cwd, workspaceDir }: Omit<EmitOscStatusEnv, 'stream'> = {}): boolean {
  if (json) return false;
  const rawEnv = env.TENDRIL_OSC_STATUS;
  if (rawEnv !== undefined && /^(?:0|false|no|off)$/iu.test(rawEnv.trim())) return false;
  try {
    const cfg = readEffectiveConfigSync({ cwd, workspaceDir, env });
    if (cfg.oscStatus === false || cfg.oscStatus === null) return false;
  } catch { /* fall back to default enabled */ }
  return true;
}

/**
 * Emit an `OSC 7501` status sequence to the active TTY (preferring stderr so stdout JSON stays clean,
 * falling back to stdout if only stdout is a TTY). Best-effort: never throws.
 */
export function emitOscStatus(
  status: OscStatusOptions,
  { json = false, env = process.env, cwd, workspaceDir, stream }: EmitOscStatusEnv = {},
): boolean {
  if (!shouldEmitOscStatus({ json, env, cwd, workspaceDir })) return false;
  const target = stream !== undefined
    ? stream
    : (process.stderr.isTTY ? process.stderr : (process.stdout.isTTY ? process.stdout : null));
  if (!target || !target.isTTY) return false;
  try {
    target.write(formatOsc7501(status));
    return true;
  } catch {
    return false;
  }
}

/** Parse one `OSC 7501` payload string (`state=...:...`). Returns null on malformed input or probes (`?`). */
export function parseOsc7501Payload(payload: string): ParsedOsc7501 | null {
  const trimmed = payload.trim();
  if (!trimmed || trimmed === '?' || trimmed.length > 4096) return null;
  const pairs = new Map<string, string>();
  for (const part of trimmed.split(':')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (!/^[a-z]+$/u.test(k)) continue;
    pairs.set(k, v);
  }
  const rawState = pairs.get('state');
  if (!rawState || !VALID_STATES.has(rawState as OscProgramState)) return null;
  const state = rawState as OscProgramState;
  const id = pairs.get('id') ?? '';
  const rawKind = state === 'blocked' ? pairs.get('kind') : undefined;
  const kind = rawKind && VALID_KINDS.has(rawKind as OscBlockedKind) ? (rawKind as OscBlockedKind) : undefined;
  let progress: number | undefined;
  if (state === 'working' || state === 'blocked') {
    const p = pairs.get('progress');
    if (p !== undefined && /^\d{1,3}$/u.test(p)) {
      const n = Number(p);
      if (n >= 0 && n <= 100) progress = n;
    }
  }
  const rawApp = pairs.get('app');
  const app = rawApp && /^[A-Za-z0-9_./+-]{1,64}$/u.test(rawApp) ? rawApp : undefined;
  const title = pairs.has('title') ? decodeBase64Field(pairs.get('title') ?? '', 256) ?? undefined : undefined;
  const msg = pairs.has('msg') ? decodeBase64Field(pairs.get('msg') ?? '', 512) ?? undefined : undefined;
  return {
    id,
    state,
    ...(kind ? { kind } : {}),
    ...(progress !== undefined ? { progress } : {}),
    ...(app ? { app } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(msg !== undefined ? { msg } : {}),
  };
}

/**
 * Scan raw terminal output bytes/text for all `OSC 7501` status reports (and `OSC 133;A` prompt resets)
 * and return the latest effective status record, or null if none is active.
 */
export function scanLatestOsc7501(rawOutput: string): ParsedOsc7501 | null {
  if (!rawOutput || !rawOutput.includes('\x1b]')) return null;
  const active = new Map<string, ParsedOsc7501>();
  const oscRe = /\x1b\](7501|133);([^\x07\x1b]*)(?:\x07|\x1b\\)/gu;
  for (const match of rawOutput.matchAll(oscRe)) {
    const code = match[1];
    const body = match[2] ?? '';
    if (code === '133') {
      if (body.split(';')[0]?.trim() === 'A') {
        for (const [k, rec] of active.entries()) {
          if (rec.state === 'working' || rec.state === 'blocked') active.delete(k);
        }
      }
      continue;
    }
    const parsed = parseOsc7501Payload(body);
    if (!parsed) continue;
    if (parsed.state === 'clear') {
      if (!parsed.id) {
        active.clear();
      } else {
        const prefix = `${parsed.id}/`;
        for (const k of [...active.keys()]) {
          if (k === parsed.id || k.startsWith(prefix)) active.delete(k);
        }
      }
      continue;
    }
    active.set(parsed.id, parsed);
  }
  if (active.size === 0) return null;
  const priority: Readonly<Record<Exclude<OscProgramState, 'clear'>, number>> = {
    blocked: 5,
    error: 4,
    working: 3,
    done: 2,
    idle: 1,
  };
  let best: ParsedOsc7501 | null = null;
  let bestScore = -1;
  for (const rec of active.values()) {
    if (rec.state === 'clear') continue;
    const score = priority[rec.state];
    if (score >= bestScore) {
      bestScore = score;
      best = rec;
    }
  }
  return best;
}
