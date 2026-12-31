// SPDX-License-Identifier: MIT
// The protocols of a program on an xterm.js terminal (xterm-terminal.ts, or a headless one):
// xterm answers queries by itself and acts while it parses, which a replay of a shared program's
// output must not repeat. Every write here says which part of it is new.

import {
  createNote99,
  createProgramStatusStore,
  clipboardWrite,
  isPromptStart133,
  noteOf,
  openUrlOf,
  parseProgramResume,
  parseProgramStatus,
  plainText,
  progressOf,
  type ProgramNote,
  type ProgramResumeHint,
  type ProgramStatusSummary,
} from './terminal-osc.ts';
import { createKittyFlags, type Screen } from './terminal-kitty.ts';

/** What a program's view does for it. */
export interface ProgramHooks {
  /** This browser answers for the program now (terminal-who.ts `speaksFor`). */
  speaks(): boolean;
  /** An answer to the program. */
  send(data: string): void;
  /** Its window title, null: none. State: told again as output is replayed. */
  title?(title: string | null): void;
  /** Its progress in percent (OSC 9;4), null: none. */
  progress?(percent: number | null): void;
  /** Structured Program Status Protocol (OSC 7501) state summary across root & child records. */
  status?(summary: ProgramStatusSummary): void;
  /** Opt-in Program Resume Protocol (OSC 7577) hint for restarting the program after disconnect. */
  resume?(hint: ProgramResumeHint): void;
  notify?(note: ProgramNote): void;
  bell?(): void;
  /** It writes `text` to the clipboard. Only where `speaks`. */
  clipboard?(text: string): void;
  /** It asks to open `url` (`http:`/`https:`) in the Desktop's default browser. Only where `speaks`. */
  openUrl?(url: string): void;
}

type Params = readonly (number | number[])[];
interface Disposable { dispose(): void }

/** What this needs of an xterm.js terminal. */
export interface ProgramTerminal {
  write(data: string, callback?: () => void): void;
  readonly buffer: { readonly active: { readonly type: Screen } };
  onBell(listener: () => void): Disposable;
  onTitleChange(listener: (title: string) => void): Disposable;
  readonly parser: {
    registerCsiHandler(id: { prefix?: string; intermediates?: string; final: string }, handler: (params: (number | number[])[]) => boolean): Disposable;
    registerDcsHandler(id: { intermediates?: string; final: string }, handler: () => boolean): Disposable;
    registerEscHandler(id: { final: string }, handler: () => boolean): Disposable;
    registerOscHandler(ident: number, handler: (data: string) => boolean): Disposable;
  };
}

/** `old`: replayed output. `past`: an earlier step is shown. */
type Phase = 'old' | 'live' | 'past';

export function attachProgramProtocols(term: ProgramTerminal, hooks: ProgramHooks | null = null) {
  let phase: Phase = 'old';
  // What the next data event of the terminal is, set as xterm parses what causes it
  let expected: 'answer' | 'drop' | null = null;
  const kitty = createKittyFlags();
  const note99 = createNote99();
  const statusStore = createProgramStatusStore();
  const screen = (): Screen => term.buffer.active.type;
  const emitStatus = (summary: ProgramStatusSummary): void => {
    if (phase !== 'past') hooks?.status?.(summary);
  };
  const answers = (): boolean => phase === 'live' && Boolean(hooks?.speaks());
  const expect = (answer: boolean): void => {
    expected = answer ? 'answer' : 'drop';
    queueMicrotask(() => { expected = null; });
  };
  /** A query: xterm's own handler answers it where this browser may, else nothing does. */
  const guard = (): boolean => {
    if (!answers()) return true;
    expect(true);
    return false;
  };
  const first = (params: Params, at = 0): number => {
    const value = params[at];
    return Array.isArray(value) ? value[0] ?? 0 : value ?? 0;
  };
  const csi = term.parser.registerCsiHandler.bind(term.parser);
  const osc = term.parser.registerOscHandler.bind(term.parser);
  const notify = (note: ProgramNote | null): void => { if (note && phase === 'live') hooks?.notify?.(note); };
  const disposables: Disposable[] = [
    ...[
      { final: 'c' }, { prefix: '>', final: 'c' }, { prefix: '=', final: 'c' }, { final: 'n' }, { prefix: '?', final: 'n' },
      { intermediates: '$', final: 'p' }, { prefix: '?', intermediates: '$', final: 'p' },
    ].map(id => csi(id, guard)),
    term.parser.registerDcsHandler({ intermediates: '$', final: 'q' }, guard),
    // Colour queries; setting a colour goes through
    ...[4, 10, 11, 12].map(ident => osc(ident, data => /(?:^|;)\?(?:;|$)/u.test(data) && guard())),
    // Asking for focus reports sends one at once
    csi({ prefix: '?', final: 'h' }, params => {
      if (params.includes(1004)) expect(answers());
      return false;
    }),
    csi({ prefix: '>', final: 'u' }, params => { kitty.push(screen(), first(params)); return true; }),
    csi({ prefix: '<', final: 'u' }, params => { kitty.pop(screen(), first(params)); return true; }),
    csi({ prefix: '=', final: 'u' }, params => { kitty.set(screen(), first(params), first(params, 1) || 1); return true; }),
    csi({ prefix: '?', final: 'u' }, () => {
      if (answers()) hooks?.send(`\x1b[?${kitty.flags(screen())}u`);
      return true;
    }),
    term.parser.registerEscHandler({ final: 'c' }, () => { kitty.reset(); emitStatus(statusStore.reset()); return false; }),
    osc(9, data => {
      const progress = progressOf(data);
      if (progress === undefined) notify(noteOf(9, data));
      else if (phase !== 'past') hooks?.progress?.(progress);
      return true;
    }),
    osc(99, data => { notify(note99(data)); return true; }),
    osc(133, data => {
      if (isPromptStart133(data)) emitStatus(statusStore.onPromptOrExit());
      return true;
    }),
    osc(777, data => {
      const url = openUrlOf(777, data);
      if (url !== null) {
        if (answers()) hooks?.openUrl?.(url);
        return true;
      }
      notify(noteOf(777, data));
      return true;
    }),
    osc(7501, data => {
      const parsed = parseProgramStatus(data);
      if (!parsed) return true;
      if (parsed.kind === 'probe') {
        if (answers()) hooks?.send('\x1b]7501;state=idle\x1b\\');
        return true;
      }
      emitStatus(statusStore.apply(parsed));
      return true;
    }),
    osc(7577, data => {
      const hint = parseProgramResume(data);
      if (hint && phase !== 'past') hooks?.resume?.(hint);
      return true;
    }),
    osc(52, data => {
      const text = answers() ? clipboardWrite(data) : null;
      if (text !== null) hooks?.clipboard?.(text);
      return true;
    }),
    term.onBell(() => { if (phase === 'live') hooks?.bell?.(); }),
    term.onTitleChange(title => { if (phase !== 'past') hooks?.title?.(plainText(title) || null); }),
  ];

  return {
    kittyFlags: (): number => kitty.flags(screen()),
    statusSummary: (): ProgramStatusSummary => statusStore.summary(),
    acknowledgeStatus: (): ProgramStatusSummary => {
      const next = statusStore.acknowledge();
      hooks?.status?.(next);
      return next;
    },
    onProcessExit: (): ProgramStatusSummary => {
      const next = statusStore.onPromptOrExit();
      hooks?.status?.(next);
      return next;
    },
    reset: (): void => { kitty.reset(); emitStatus(statusStore.reset()); },
    /**
     * Write `data`, whose last `fresh` characters are new output. `past`: it shows an earlier step.
     */
    write(data: string, { fresh = 0, past = false, done }: { fresh?: number; past?: boolean; done?: () => void } = {}): void {
      const cut = past ? data.length : Math.max(0, data.length - fresh);
      // xterm calls these as it gets there: the phase holds for what is queued between them
      term.write('', () => { phase = past ? 'past' : 'old'; });
      term.write(data.slice(0, cut));
      if (cut < data.length) {
        term.write('', () => { phase = 'live'; });
        term.write(data.slice(cut));
      }
      term.write('', () => { phase = 'old'; done?.(); });
    },
    /**
     * A data event of the terminal: true where it is what was typed, pasted or pointed, which the
     * caller sends. Answers and focus reports are sent or dropped here.
     */
    typed(data: string): boolean {
      const report = data === '\x1b[I' || data === '\x1b[O';
      const verdict = expected ?? (report ? (hooks?.speaks() ? 'answer' : 'drop') : null);
      if (verdict === null) return true;
      expected = null;
      if (verdict === 'answer') hooks?.send(data);
      return false;
    },
    dispose(): void {
      for (const disposable of disposables) disposable.dispose();
    },
  };
}
