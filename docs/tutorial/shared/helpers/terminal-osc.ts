// SPDX-License-Identifier: MIT
// What a terminal program asks for outside its grid (xterm-terminal.ts): titles, links, the
// clipboard and notifications, and what goes into a program: a paste and the mouse. Pure functions.

// Control characters and the marks that turn the direction of text around
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/gu;

/** A program's words as plain text of at most `max` characters. */
export function plainText(text: string, max = 100): string {
  return [...text.replace(HIDDEN, ' ').replace(/\s+/gu, ' ').trim()].slice(0, max).join('').trim();
}

/** A pasted text without the mark that would end a bracketed paste inside it. */
export function sanitizePaste(text: string): string {
  let clean = text;
  for (;;) {
    const next = clean.replace(/(?:\x1b\[|\x9b)201~/gu, '');
    if (next === clean) return next;
    clean = next;
  }
}

/** A mouse report (SGR) of movement with no button held. */
export function isIdleMotion(data: string): boolean {
  const button = Number(/^\x1b\[<(\d+);\d+;\d+M$/u.exec(data)?.[1] ?? Number.NaN);
  return (button & 96) === 32 && (button & 3) === 3;
}

/** A pointer position on an element drawn at `scale`, as if it were not scaled. */
export const unscaled = (client: number, origin: number, scale: number): number => origin + (client - origin) / scale;

/** One whole frame, painted at once: a synchronized block the program left open in `stream` stays open. */
export function synchronizedFrame(frame: string, stream: string): string {
  const open = stream.lastIndexOf('\x1b[?2026h') > stream.lastIndexOf('\x1b[?2026l');
  return `\x1b[?2026h\x1b[?1049h${frame}${open ? '' : '\x1b[?2026l'}`;
}

export type LinkVerdict =
  | { kind: 'refuse' }
  /** `ask`: name `host` and ask first. `local`: a server inside the machine. */
  | { kind: 'open' | 'ask'; url: string; host: string; local: boolean };

/**
 * What a click on a program's hyperlink (OSC 8) does. `shown`: the text the link covers. It opens
 * directly only where that text is the address itself.
 */
export function linkVerdict(uri: string, shown: string | null): LinkVerdict {
  let url: URL;
  try { url = new URL(uri); } catch { return { kind: 'refuse' }; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { kind: 'refuse' };
  const bare = (text: string): string => text.trim().replace(/\/+$/u, '');
  const lookalike = url.username !== '' || url.password !== '' || /(?:^|\.)xn--/u.test(url.hostname);
  return {
    kind: shown !== null && bare(shown) === bare(uri) && !lookalike ? 'open' : 'ask',
    url: url.href,
    host: url.host,
    local: url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]',
  };
}

export const CLIPBOARD_LIMIT = 1024 * 1024;

/**
 * The text a program writes to the clipboard (OSC 52, `targets;base64`), or null: a question for
 * the clipboard (`?`), which is never answered, more than `limit` bytes, or not UTF-8.
 */
export function clipboardWrite(data: string, limit = CLIPBOARD_LIMIT): string | null {
  const at = data.indexOf(';');
  if (at < 0 || !/^[cpsq0-7]*$/u.test(data.slice(0, at))) return null;
  const encoded = data.slice(at + 1);
  if (!encoded || encoded.length > Math.ceil(limit / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) return null;
  try {
    const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    return bytes.length > limit ? null : new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { return null; }
}

/** A notification a program asked for. */
export interface ProgramNote { title: string; body: string }

const note = (title: string, body: string): ProgramNote | null => {
  const made = { title: plainText(title, 80), body: plainText(body, 240) };
  return made.title || made.body ? made : null;
};

/** `OSC 9 ; 4 ; state ; percent`: the percentage, null to take it away, undefined: not about progress. */
export function progressOf(data: string): number | null | undefined {
  const parts = /^4(?:;(\d*)(?:;(\d*))?)?$/u.exec(data);
  if (!parts) return undefined;
  const state = Number(parts[1] || 0);
  return state === 1 || state === 2 || state === 4 ? Math.min(100, Number(parts[2] || 0)) : null;
}

/** OSC 9 (`message`) and OSC 777 (`notify;title;body`). */
export function noteOf(code: 9 | 777, data: string): ProgramNote | null {
  // `9;<number>;…` are a terminal's own commands (progress, working directory), not messages
  if (code === 9) return /^\d+(?:;|$)/u.test(data) ? null : note('', data);
  const parts = data.split(';');
  return parts[0] === 'notify' ? note(parts[1] ?? '', parts.slice(2).join(';')) : null;
}

const MAX_OPEN_URL_CHARS = 2048;

/**
 * OSC 777 (`open-url;<url>`): validates an `http:` or `https:` URL a program asks to open in the
 * Desktop's default browser, or returns null for any other scheme or malformed input.
 */
export function openUrlOf(code: 777, data: string): string | null {
  if (code !== 777) return null;
  const at = data.indexOf(';');
  if (at < 0 || data.slice(0, at) !== 'open-url') return null;
  const raw = data.slice(at + 1).trim();
  if (!raw || raw.length > MAX_OPEN_URL_CHARS) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

const OPEN_URL_OSC_RE = /\x1b\]777;open-url;([^\x07\x1b]{1,2048})(?:\x07|\x1b\\)/gu;

/**
 * Extracts valid `http(s):` URLs emitted via `OSC 777;open-url;<url>` from one-shot command output
 * and returns the cleaned display text with those control sequences stripped.
 */
export function extractOpenUrls(raw: string): { text: string; urls: string[] } {
  const urls: string[] = [];
  const seen = new Set<string>();
  const text = String(raw ?? '').replace(OPEN_URL_OSC_RE, (_match, candidate: string) => {
    const valid = openUrlOf(777, `open-url;${candidate}`);
    if (valid && !seen.has(valid)) {
      seen.add(valid);
      urls.push(valid);
    }
    return '';
  });
  return { text, urls };
}

/** OSC 99 (kitty): a title and a body, in one piece or several of one id. */
export function createNote99(): (data: string) => ProgramNote | null {
  const open = new Map<string, ProgramNote>();
  return data => {
    const at = data.indexOf(';');
    if (at < 0) return null;
    const keys = new Map(data.slice(0, at).split(':').map(pair => [pair.slice(0, 1), pair.slice(2)]));
    const part = keys.get('p') || 'title';
    if (part !== 'title' && part !== 'body') return null;
    let payload = data.slice(at + 1, at + 1 + 4096);
    if (keys.get('e') === '1') {
      try { payload = new TextDecoder().decode(Uint8Array.from(atob(payload), char => char.charCodeAt(0))); } catch { return null; }
    }
    const id = keys.get('i') ?? '';
    const whole = open.get(id) ?? { title: '', body: '' };
    whole[part] = (whole[part] + payload).slice(0, 4096);
    open.delete(id);
    if (keys.get('d') === '0') {
      if (open.size >= 8) open.delete(open.keys().next().value as string);
      open.set(id, whole);
      return null;
    }
    return note(whole.title, whole.body);
  };
}

/**
 * At most one notification each `interval`: the latest of those that came meanwhile follows, with
 * how many others it stands for. One said again within the interval is said once.
 */
export function createNoteLimiter(
  show: (note: ProgramNote, others: number) => unknown,
  { interval = 2000, now = Date.now, schedule = setTimeout as (run: () => void, delay: number) => unknown } = {},
): (note: ProgramNote) => void {
  let shownAt = -Infinity;
  let last = '';
  let waiting: { note: ProgramNote; others: number } | null = null;
  const key = (value: ProgramNote): string => JSON.stringify([value.title, value.body]);
  const say = (value: ProgramNote, others: number): void => {
    shownAt = now();
    last = key(value);
    show(value, others);
  };
  return value => {
    const since = now() - shownAt;
    if (waiting) {
      if (key(value) !== key(waiting.note)) waiting = { note: value, others: waiting.others + 1 };
    } else if (since >= interval) say(value, 0);
    else if (key(value) !== last) {
      waiting = { note: value, others: 0 };
      schedule(() => {
        const next = waiting;
        waiting = null;
        if (next) say(next.note, next.others);
      }, interval - since);
    }
  };
}

// ---- Program Status Protocol (OSC 7501), Program Resume Protocol (OSC 7577), Shell Prompt (OSC 133) ----

export type ProgramStatusState = 'idle' | 'working' | 'done' | 'blocked' | 'error' | 'clear';
export type ProgramBlockedKind = 'permission' | 'question' | 'auth';

export interface ProgramStatusRecord {
  readonly id: string;
  readonly state: Exclude<ProgramStatusState, 'clear'>;
  readonly kind?: ProgramBlockedKind;
  readonly progress?: number;
  readonly app?: string;
  readonly title?: string;
  readonly msg?: string;
}

export interface ProgramStatusReport {
  readonly kind: 'report' | 'probe';
  readonly id: string;
  readonly state?: ProgramStatusState;
  readonly blockedKind?: ProgramBlockedKind;
  readonly progress?: number;
  readonly app?: string;
  readonly title?: string;
  readonly msg?: string;
}

export interface ProgramStatusSummary {
  readonly state: Exclude<ProgramStatusState, 'clear'> | null;
  readonly primary: ProgramStatusRecord | null;
  readonly records: readonly ProgramStatusRecord[];
}

export interface ProgramResumeHint {
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly pid?: number;
  readonly time?: number;
  readonly token?: string;
}

const OSC_STATUS_STATES = new Set<ProgramStatusState>(['idle', 'working', 'done', 'blocked', 'error', 'clear']);
const OSC_BLOCKED_KINDS = new Set<ProgramBlockedKind>(['permission', 'question', 'auth']);
const OSC_STATUS_PRIORITY: Readonly<Record<Exclude<ProgramStatusState, 'clear'>, number>> = {
  blocked: 5,
  error: 4,
  working: 3,
  done: 2,
  idle: 1,
};
const OSC_ID_SEGMENT_RE = /^[A-Za-z0-9_.+-]{1,32}$/u;
const OSC_CTRL_RE = /[\u0000-\u001f\u007f-\u009f]/u;

function decodeOscBase64(encoded: string, maxBytes = 1024): string | null {
  if (!encoded || encoded.length > Math.ceil(maxBytes / 3) * 4 + 4) return null;
  const norm = encoded.replace(/-/gu, '+').replace(/_/gu, '/');
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(norm)) return null;
  const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4);
  try {
    const bin = atob(padded);
    if (bin.length > maxBytes) return null;
    const bytes = Uint8Array.from(bin, ch => ch.charCodeAt(0));
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return OSC_CTRL_RE.test(decoded) ? null : decoded;
  } catch {
    return null;
  }
}

/** `text` on one line, without control characters, and cut between two characters to what a reader takes. */
function oneLine(text: string, maxBytes: number): string {
  let out = '', bytes = 0;
  for (const char of text.replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ').replace(/\s+/gu, ' ').trim()) {
    bytes += new TextEncoder().encode(char).length;
    if (bytes > maxBytes) break;
    out += char;
  }
  return out;
}

function encodeOscBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/=+$/u, '');
}

const validStatusId = (id: string): boolean => !id || (id.split('/').length <= 8 && id.split('/').every(s => s !== '.' && s !== '..' && OSC_ID_SEGMENT_RE.test(s)));

/** Parse an `OSC 7501` Program Status Protocol payload (`pairs` or `?` feature probe). */
export function parseProgramStatus(data: string): ProgramStatusReport | null {
  if (typeof data !== 'string' || data.length === 0 || data.length > 4096) return null;
  const trimmed = data.trim();
  if (trimmed === '?') return { kind: 'probe', id: '' };
  const pairs = new Map<string, string>();
  for (const raw of trimmed.split(':')) {
    const eq = raw.indexOf('=');
    if (eq <= 0) continue;
    const k = raw.slice(0, eq).trim();
    const v = raw.slice(eq + 1).trim();
    if (!/^[a-z]+$/u.test(k)) continue;
    if (!/^[A-Za-z0-9_.,+/=-]*$/u.test(v)) {
      if (k === 'msg' || k === 'title' || k === 'id' || k === 'state') return null;
      continue;
    }
    pairs.set(k, v);
  }
  const rawState = pairs.get('state');
  if (!rawState || !OSC_STATUS_STATES.has(rawState as ProgramStatusState)) return null;
  const state = rawState as ProgramStatusState;
  const id = pairs.get('id') ?? '';
  if (!validStatusId(id)) return null;
  let title: string | undefined;
  if (pairs.has('title')) {
    const d = decodeOscBase64(pairs.get('title') ?? '', 256);
    if (d === null) return null;
    title = d;
  }
  let msg: string | undefined;
  if (pairs.has('msg')) {
    const d = decodeOscBase64(pairs.get('msg') ?? '', 512);
    if (d === null) return null;
    msg = d;
  }
  const rawKind = state === 'blocked' ? pairs.get('kind') : undefined;
  const blockedKind = rawKind && OSC_BLOCKED_KINDS.has(rawKind as ProgramBlockedKind) ? rawKind as ProgramBlockedKind : undefined;
  let progress: number | undefined;
  if (state === 'working' || state === 'blocked') {
    const rawProgress = pairs.get('progress');
    if (rawProgress !== undefined && /^\d{1,3}$/u.test(rawProgress)) {
      const n = Number(rawProgress);
      if (n >= 0 && n <= 100) progress = n;
    }
  }
  const rawApp = pairs.get('app');
  const app = rawApp && /^[A-Za-z0-9_./+-]{1,64}$/u.test(rawApp) ? rawApp : undefined;
  return {
    kind: 'report',
    id,
    state,
    ...(blockedKind ? { blockedKind } : {}),
    ...(progress !== undefined ? { progress } : {}),
    ...(app ? { app } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(msg !== undefined ? { msg } : {}),
  };
}

/** Format an `OSC 7501` escape sequence suitable for writing to a terminal. */
export function formatProgramStatus(options: {
  readonly state: ProgramStatusState;
  readonly id?: string;
  readonly kind?: ProgramBlockedKind;
  readonly progress?: number;
  readonly app?: string;
  readonly title?: string;
  readonly msg?: string;
}): string {
  const parts = [`state=${options.state}`];
  if (options.id && validStatusId(options.id)) parts.push(`id=${options.id}`);
  if (options.state === 'blocked' && options.kind && OSC_BLOCKED_KINDS.has(options.kind)) parts.push(`kind=${options.kind}`);
  if ((options.state === 'working' || options.state === 'blocked') && typeof options.progress === 'number' && Number.isFinite(options.progress)) {
    parts.push(`progress=${Math.max(0, Math.min(100, Math.round(options.progress)))}`);
  }
  if (options.app && /^[A-Za-z0-9_./+-]{1,64}$/u.test(options.app)) parts.push(`app=${options.app}`);
  const title = oneLine(options.title ?? '', 256), msg = oneLine(options.msg ?? '', 512);
  if (title) parts.push(`title=${encodeOscBase64(title)}`);
  if (msg) parts.push(`msg=${encodeOscBase64(msg)}`);
  return `\x1b]7501;${parts.join(':')}\x1b\\`;
}

/** Parse an `OSC 7577` Program Resume Protocol payload (`argv`, optional `cwd`, `pid`, `time`, `token`). */
export function parseProgramResume(data: string): ProgramResumeHint | null {
  if (typeof data !== 'string' || data.length === 0 || data.length > 4096) return null;
  const pairs = new Map<string, string>();
  for (const raw of data.trim().split(':')) {
    const eq = raw.indexOf('=');
    if (eq <= 0) continue;
    const k = raw.slice(0, eq).trim();
    const v = raw.slice(eq + 1).trim();
    if (!/^[a-z]+$/u.test(k) || !/^[A-Za-z0-9_.,+/=-]*$/u.test(v)) continue;
    pairs.set(k, v);
  }
  const rawArgv = pairs.get('argv');
  if (!rawArgv) return null;
  const pieces = rawArgv.split(',');
  if (pieces.length > 64) return null;
  const argv: string[] = [];
  for (const piece of pieces) {
    // An argument may be empty; left out, it would make another command
    const decoded = piece === '' ? '' : decodeOscBase64(piece, 1024);
    if (decoded === null) return null;
    argv.push(decoded);
  }
  if (!argv[0]) return null;
  let cwd: string | undefined;
  if (pairs.has('cwd')) {
    const decoded = decodeOscBase64(pairs.get('cwd') ?? '', 1024);
    if (decoded === null) return null;
    cwd = decoded;
  }
  const pid = pairs.get('pid') && /^\d{1,10}$/u.test(pairs.get('pid')!) ? Number(pairs.get('pid')) : undefined;
  const time = pairs.get('time') && /^\d{1,16}$/u.test(pairs.get('time')!) ? Number(pairs.get('time')) : undefined;
  const token = pairs.get('token');
  return { argv, ...(cwd !== undefined ? { cwd } : {}), ...(pid !== undefined ? { pid } : {}), ...(time !== undefined ? { time } : {}), ...(token ? { token } : {}) };
}

/** Whether an `OSC 133` payload marks the start of a new shell prompt (`A`). */
export const isPromptStart133 = (data: string): boolean => typeof data === 'string' && data.split(';')[0]?.trim() === 'A';

/** Stateful per-terminal `OSC 7501` status store with hierarchical clear, `app` inheritance, and prompt-start cleanup. */
export function createProgramStatusStore() {
  const records = new Map<string, ProgramStatusRecord>();

  const inheritApp = (id: string): string | undefined => {
    const parts = id ? id.split('/') : [];
    for (let len = parts.length - 1; len >= 0; len--) {
      const parent = records.get(parts.slice(0, len).join('/'));
      if (parent?.app) return parent.app;
    }
    return undefined;
  };

  const summary = (): ProgramStatusSummary => {
    // In the order of the code units, which is the same in every locale; the root record's id is empty
    const list = [...records.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    let primary: ProgramStatusRecord | null = null;
    for (const rec of list) {
      if (!primary || OSC_STATUS_PRIORITY[rec.state] > OSC_STATUS_PRIORITY[primary.state]) primary = rec;
    }
    return { state: primary?.state ?? null, primary, records: list };
  };

  return {
    apply(report: ProgramStatusReport): ProgramStatusSummary {
      if (report.kind !== 'report' || !report.state) return summary();
      if (report.state === 'clear') {
        if (!report.id) records.clear();
        else {
          const prefix = `${report.id}/`;
          for (const key of [...records.keys()]) if (key === report.id || key.startsWith(prefix)) records.delete(key);
        }
        return summary();
      }
      if (!records.has(report.id) && records.size >= 64) {
        const oldest = records.keys().next().value;
        if (oldest !== undefined) records.delete(oldest);
      }
      const app = report.app ?? inheritApp(report.id);
      records.set(report.id, {
        id: report.id,
        state: report.state,
        ...(report.blockedKind ? { kind: report.blockedKind } : {}),
        ...(report.progress !== undefined ? { progress: report.progress } : {}),
        ...(app ? { app } : {}),
        ...(report.title !== undefined ? { title: report.title } : {}),
        ...(report.msg !== undefined ? { msg: report.msg } : {}),
      });
      return summary();
    },
    onPromptOrExit(): ProgramStatusSummary {
      for (const [id, rec] of [...records.entries()]) {
        if (rec.state === 'working' || rec.state === 'blocked') records.delete(id);
      }
      return summary();
    },
    acknowledge(): ProgramStatusSummary {
      for (const [id, rec] of [...records.entries()]) {
        if (rec.state === 'done' || rec.state === 'error') records.delete(id);
      }
      return summary();
    },
    reset(): ProgramStatusSummary {
      records.clear();
      return summary();
    },
    summary,
  };
}
