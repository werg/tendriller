// SPDX-License-Identifier: MIT
// Which browser speaks for a shared terminal program, and which of its output is new. A program is
// one log that every viewer replays: what acts outside the grid happens for new output only, once,
// and answers to the program's queries come from one browser.

/** What this browser remembers of one program while it lives, whatever views show it. */
export interface ProgramMemory {
  /** Started here. */
  launched: boolean;
  /** The writes that typed into it from here. */
  mine: Set<string>;
  /** How many bytes of its output were acted on; null before the first look. */
  mark: number | null;
  clipboard: 'unasked' | 'allowed' | 'refused';
}

export function createProgramStore() {
  const programs = new Map<string, ProgramMemory>();
  const fresh = (launched: boolean): ProgramMemory =>
    ({ launched, mine: new Set(), mark: launched ? 0 : null, clipboard: 'unasked' });
  return {
    of(pid: string): ProgramMemory {
      let memory = programs.get(pid);
      if (!memory) programs.set(pid, memory = fresh(false));
      return memory;
    },
    /** This browser started `pid`, so all it prints is new here. Called before its first view. */
    launched(pid: string): void {
      if (!programs.has(pid)) programs.set(pid, fresh(true));
    },
  };
}

/**
 * Whether this browser answers for the program: it typed into it last, or started it and nobody has
 * typed. A private program has one viewer. Never for a past step or a viewer who cannot write.
 */
export function speaksFor({ historical, canWrite, local, lastInput, sending, memory }: {
  historical: boolean;
  canWrite: boolean;
  local: boolean;
  /** The write that last typed into the program, as its record says. */
  lastInput: string | null | undefined;
  /** Input typed here is on its way. */
  sending: boolean;
  memory: Pick<ProgramMemory, 'launched' | 'mine'>;
}): boolean {
  if (historical) return false;
  if (local) return true;
  if (!canWrite) return false;
  if (sending) return true;
  return lastInput ? memory.mine.has(lastInput) : memory.launched;
}

/** The UTF-8 length of `text`: what a process record counts its output in. */
export function utf8Bytes(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) as number;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/**
 * How many characters at the end of `text` are new, where the program's whole output is `position`
 * bytes long; they are not new again. The first look at a program started elsewhere is all old.
 */
export function freshChars(memory: Pick<ProgramMemory, 'mark'>, text: string, position: number): number {
  if (memory.mark === null) { memory.mark = position; return 0; }
  let left = position - memory.mark;
  if (left <= 0) return 0;
  memory.mark = position;
  let at = text.length;
  while (left > 0 && at > 0) {
    const low = text.charCodeAt(at - 1);
    const width = low >= 0xdc00 && low <= 0xdfff && at > 1 ? 2 : 1;
    at -= width;
    left -= utf8Bytes(text.slice(at, at + width));
  }
  return text.length - at;
}

/**
 * A view of the program closes: what it prints until the next one is replayed there, not new. A
 * view that never showed anything leaves a program started here as it was.
 */
export function leaveProgram(memory: Pick<ProgramMemory, 'mark'>): void {
  if (memory.mark) memory.mark = null;
}

/** This browser's programs. One for the page: whatever launches a program and whatever shows it. */
export const programs = createProgramStore();
