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
