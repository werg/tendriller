// The `tendril` commands that a line of shell spells out, word for word. What needs a shell to know (`$x`, `$(…)`, `*`, a
// script) is not among them. A line of nothing else runs without a shell, and only what a line spells out may delete,
// publish or let people in: a script that somebody left on the page cannot do it in the name of whoever runs it.

import { ShellLineError, skipQuoted, wordEnd } from './shell-line.ts';

export interface SpelledCommand {
  /** Whether it runs after the one before it in any case, if that one went well (`&&`), or if it failed (`||`). */
  readonly when: 'always' | 'ok' | 'failed';
  /** The words after `tendril`. */
  readonly words: readonly string[];
  /** What `<<` gives it to read. */
  readonly stdin: string | null;
}
export interface SpelledLine {
  readonly commands: readonly SpelledCommand[];
  /** Whether the line is these commands and nothing else. */
  readonly whole: boolean;
}

/** Words of the shell after which a command begins. */
const RESERVED = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', 'time']);

/** Where `reads` says something ends, or null where the line ends first. */
const closes = (reads: () => number): number | null => {
  try { return reads(); }
  catch (error) { if (error instanceof ShellLineError) return null; throw error; }
};

export function spelledCommands(line: string): SpelledLine {
  type Reading = { when: SpelledCommand['when']; words: (string | null)[]; stdin: string | null; literal: boolean };
  const read: Reading[] = [], heredocs: { of: Reading; end: string; tabs: boolean; quoted: boolean }[] = [];
  let whole = true, when: SpelledCommand['when'] = 'always', target = false;
  const begin = (): Reading => ({ when, words: [], stdin: null, literal: true });
  let command = begin();
  /** The word being read: undefined where none has begun, null for one that only a shell can say. */
  let word: string | null | undefined;
  const add = (text: string): void => { if (word !== null) word = (word ?? '') + text; };
  const endWord = (): void => {
    if (word === undefined) return;
    // A redirection's file is no word of the command
    if (target) target = false;
    else if (command.words.length > 0 || !RESERVED.has(word ?? '')) command.words.push(word);
    else whole = false;
    word = undefined;
  };
  const endCommand = (next: SpelledCommand['when']): void => {
    endWord();
    target = false;
    if (command.words.length > 0) read.push(command);
    when = next;
    command = begin();
  };
  /** Where the quoted text that begins at `at` ends, and what it says: null for what only a shell can say. */
  const quoted = (at: number): [end: number, text: string | null] => {
    const end = closes(() => skipQuoted(line, at));
    if (end === null) return [line.length, null];
    if (line[at] === "'") return [end, line.slice(at + 1, end - 1)];
    let text = '';
    for (let i = at + 1; i < end - 1; i++) {
      if (line[i] === '$' || line[i] === '`') return [end, null];
      if (line[i] === '\\' && /[$`"\\\n]/u.test(line[i + 1] ?? '')) { if (line[++i] !== '\n') text += line[i]!; } else text += line[i]!;
    }
    return [end, text];
  };

  for (let i = 0; i < line.length;) {
    const c = line[i]!, next = line[i + 1];
    if (c === '\\') {
      if (next !== '\n') add(next ?? '');
      i += 2;
    } else if (c === "'" || c === '"') {
      const [end, text] = quoted(i);
      if (text === null) word = null; else add(text);
      i = end;
    } else if (c === '$' && (next === "'" || next === '{')) {
      // Its text is data, whatever commands it may look like
      word = null;
      i = closes(() => skipQuoted(line, i)) ?? line.length;
    } else if (c === '\n') {
      // After `&&` the line goes on
      if (command.words.length > 0 || word !== undefined) endCommand('always');
      i++;
      for (const { of, end, tabs, quoted: plain } of heredocs.splice(0)) {
        let body = '', found = false;
        while (i < line.length && !found) {
          const stop = line.indexOf('\n', i), row = line.slice(i, stop < 0 ? undefined : stop), text = tabs ? row.replace(/^\t+/u, '') : row;
          i = stop < 0 ? line.length : stop + 1;
          if (text === end) found = true; else body += `${text}\n`;
        }
        if (found && (plain || !/[$`\\]/u.test(body))) of.stdin = body; else of.literal = false;
      }
    } else if (/\s/u.test(c)) {
      endWord();
      i++;
    } else if (c === '#' && word === undefined) {
      const end = line.indexOf('\n', i);
      i = end < 0 ? line.length : end;
    } else if (c === ';') {
      if (next === ';') whole = false;
      endCommand('always');
      i++;
    } else if ((c === '&' || c === '|') && next === c) {
      endCommand(c === '&' ? 'ok' : 'failed');
      i += 2;
    } else if (c === '<' && next === '<' && line[i + 2] !== '<') {
      endWord();
      const tabs = line[i + 2] === '-', begins = i + /^<<-?[ \t]*/u.exec(line.slice(i))![0].length;
      const end = closes(() => wordEnd(line, begins)), said = line.slice(begins, end ?? line.length), name = said.replace(/['"\\]/gu, '');
      if (end === null || said === '') command.literal = false; else heredocs.push({ of: command, end: name, tabs, quoted: name !== said });
      i = end ?? line.length;
    } else if (c === '<' || c === '>' || (c === '&' && next === '>')) {
      whole = false;
      if (/^\d+$/u.test(word ?? '')) word = undefined; else endWord();
      i += /^&?[<>]{1,3}[&|]?/u.exec(line.slice(i))![0].length;
      target = true;
    } else if (c === '|' || c === '&' || c === ')') {
      whole = false;
      endCommand('always');
      i++;
    } else if (c === '(') {
      // `$(`, or a subshell: another command begins, and the one around it only a shell can say
      whole = false;
      if (word !== undefined || command.words.length > 0) command.literal = false;
      endCommand('always');
      i++;
    } else if (c === '{' && next === '}') {
      // An empty JSON object: braces with nothing in them stand for themselves
      add('{}');
      i += 2;
    } else {
      if ('$`*?[~'.includes(c) || '{}'.includes(c) && (word !== undefined || !/^\s|^$/u.test(next ?? ''))) word = null;
      else add(c);
      i++;
    }
  }
  if (heredocs.length > 0) whole = false;
  endCommand('always');
  const commands = read.filter(({ literal, words }) => literal && words[0] === 'tendril' && words.every(at => at !== null));
  return { commands: commands.map(({ when: at, words, stdin }) => ({ when: at, words: words.slice(1) as string[], stdin })), whole: whole && read.length > 0 && commands.length === read.length };
}

/** Whether `line` itself says `tendril <words>`, word for word: a script or a variable that says it does not count. */
export const spells = (line: string, words: readonly string[]): boolean =>
  spelledCommands(line).commands.some(({ words: said }) => said.length === words.length && said.every((word, at) => word === words[at]));
