// SPDX-License-Identifier: MIT
// The kitty keyboard protocol, which xterm.js 6 does not have: "disambiguate escape codes" (1) and
// "report event types" (2), with a stack of flags for each of the two screens.

export type Screen = 'normal' | 'alternate';

const SUPPORTED = 3;
const DEPTH = 16;

export function createKittyFlags() {
  const stacks: Record<Screen, number[]> = { normal: [], alternate: [] };
  return {
    flags: (screen: Screen): number => stacks[screen].at(-1) ?? 0,
    /** `CSI > flags u` */
    push(screen: Screen, flags: number): void {
      stacks[screen].push(flags & SUPPORTED);
      if (stacks[screen].length > DEPTH) stacks[screen].shift();
    },
    /** `CSI < count u` */
    pop(screen: Screen, count = 1): void {
      stacks[screen].splice(Math.max(0, stacks[screen].length - Math.max(1, count)));
    },
    /** `CSI = flags ; mode u`: 1 sets, 2 adds, 3 takes away. */
    set(screen: Screen, flags: number, mode = 1): void {
      const current = stacks[screen].at(-1) ?? 0;
      const next = mode === 2 ? current | flags : mode === 3 ? current & ~flags : flags;
      stacks[screen].splice(-1, 1, next & SUPPORTED);
    },
    reset(): void {
      stacks.normal = [];
      stacks.alternate = [];
    },
  };
}

/** A key as the browser says it. */
export interface KeyPress {
  type: string;
  key: string;
  code?: string;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  getModifierState?: (name: string) => boolean;
}

const NAMED: Record<string, number> = { Escape: 27, Enter: 13, Tab: 9, Backspace: 127 };

/**
 * What a key sends under `flags`, or null where the terminal's own encoding stands (plain text,
 * arrows and function keys, Enter, Tab and Backspace without modifiers, composed characters).
 */
export function kittyKey(event: KeyPress, flags: number, { mac = false }: { mac?: boolean } = {}): string | null {
  if (!(flags & 1) || event.isComposing || event.keyCode === 229 || event.metaKey || event.getModifierState?.('AltGraph')) return null;
  const modifiers = (event.shiftKey ? 1 : 0) | (event.altKey ? 2 : 0) | (event.ctrlKey ? 4 : 0);
  let code = NAMED[event.key];
  if (code !== undefined) {
    if (code !== 27 && !modifiers) return null;
  } else {
    if ([...event.key].length !== 1 || !(event.altKey || event.ctrlKey)) return null;
    // A Mac's Option composes characters; it is a modifier only together with Control
    if (mac && !event.ctrlKey && event.key.codePointAt(0) as number > 127) return null;
    const digit = /^Digit(\d)$/u.exec(event.code ?? '')?.[1];
    code = (digit ?? event.key.toLowerCase()).codePointAt(0) as number;
  }
  const what = !(flags & 2) ? 1 : event.type === 'keyup' ? 3 : event.repeat ? 2 : 1;
  // Enter, Tab and Backspace report no release at these levels
  if (event.type === 'keyup' && (what !== 3 || (code !== 27 && !modifiers))) return null;
  const tail = what > 1 ? `;${modifiers + 1}:${what}` : modifiers ? `;${modifiers + 1}` : '';
  return `\x1b[${code}${tail}u`;
}
