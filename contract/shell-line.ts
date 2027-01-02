// A shell line with `tendril` in it. Top-level `tendril` commands are cut out so each shell segment commits its file
// writes before the next `tendril` command runs (avoiding stale reads and O(N²) shell replays). Compound constructs
// (`if`, loops, functions, `$(…)`, `( )`, `{ }`, `!`, `time`, `trap`, or scripts) stay as shell segments and run
// `/pkg/tendril` (`contract/os-tendril.ts`) inside the page's own Chronolog OS shell.

/** One word of a `tendril` command: its text, or null where only the shell can say it (`$x`, `*.json`, `~`). */
export interface ShellWord {
  readonly raw: string;
  readonly text: string | null;
}

/** Where a `tendril` command's output goes. */
export interface ShellOutput { readonly to: '>' | '>>' | '>|'; readonly target: ShellWord }

export type ShellPart =
  /** `redirect`: what the `tendril` command after it reads from, and so a part of that command. */
  | { readonly kind: 'shell'; readonly text: string; readonly redirect?: 'input' }
  /** `outputs`: its redirects of its output, in their order: each is opened before it runs, and the last is written. */
  | { readonly kind: 'tendril'; readonly words: readonly ShellWord[]; readonly errors: 'show' | 'join' | 'drop'; readonly outputs: readonly ShellOutput[] };

/** Parts that hand their output to the next one, run if the step before ended as `when` says. */
export interface ShellStep {
  readonly when: 'always' | 'ok' | 'failed';
  readonly parts: readonly ShellPart[];
}

export class ShellLineError extends Error {
  readonly code = 'shell_syntax';
}

interface Heredoc { readonly end: string; readonly tabs: boolean; readonly at: number }
/** The body of a here-document, and where in the line it stands. */
interface Body { readonly from: number; readonly text: string }
interface Stage { readonly start: number; end: number; readonly bodies: Body[]; nestedTendril: boolean }
interface Pipeline { readonly stages: Stage[]; before: '' | '&&' | '||' | ';'; end: number; nestedTendril: boolean; background: boolean }

const OPENS: Readonly<Record<string, string>> = { if: 'fi', for: 'done', while: 'done', until: 'done', select: 'done', case: 'esac', '{': '}' };
const CLOSES = new Set(['fi', 'done', 'esac', '}']);
/** Words after which a command begins. */
const LEADS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '{', '!', 'time']);
const WORD_END = /[\s;&|()<>]/u;

/** Where the quote, expansion or substitution that starts at `at` ends (the index after it); `at` itself where none starts. */
export function skipQuoted(text: string, at: number): number {
  const char = text[at], open = (what: string): never => { throw new ShellLineError(`The line has ${what} without its end.`); };
  if (char === '\\') return at + 2;
  if (char === '\'') {
    const end = text.indexOf('\'', at + 1);
    return end < 0 ? open('a quote \'') : end + 1;
  }
  if (char === '$' && text[at + 1] === '\'') {
    for (let i = at + 2; i < text.length; i++) {
      if (text[i] === '\\') i++;
      else if (text[i] === '\'') return i + 1;
    }
    return open('a quote $\'');
  }
  if (char === '"' || char === '`') {
    for (let i = at + 1; i < text.length;) {
      if (text[i] === char) return i + 1;
      const next = text[i] === '\\' || text[i] === '$' && /[({]/u.test(text[i + 1] ?? '') || char === '"' && text[i] === '`' ? skipQuoted(text, i) : i + 1;
      i = next;
    }
    return open(`a quote ${char}`);
  }
  if (char === '$' && text[at + 1] === '{') {
    for (let i = at + 2; i < text.length;) {
      if (text[i] === '}') return i + 1;
      i = Math.max(skipQuoted(text, i), i + 1);
    }
    return open('${');
  }
  if ((char === '$' || char === '<' || char === '>') && text[at + 1] === '(') {
    let depth = 1;
    for (let i = at + 2; i < text.length;) {
      if (text[i] === '(') depth++;
      if (text[i] === ')' && --depth === 0) return i + 1;
      i = Math.max(skipQuoted(text, i), i + 1);
    }
    return open(`${char}(`);
  }
  return at;
}

/** The word that starts at `at`: where it ends. */
export function wordEnd(text: string, at: number): number {
  let i = at;
  while (i < text.length && !WORD_END.test(text[i]!)) i = Math.max(skipQuoted(text, i), i + 1);
  return Math.min(i, text.length);
}

/** `raw` as the shell reads it, or null where that depends on the shell's state. */
function literal(raw: string): string | null {
  let out = '';
  if (raw.startsWith('~')) return null;
  for (let i = 0; i < raw.length;) {
    const char = raw[i]!;
    if (char === '\'') {
      const end = raw.indexOf('\'', i + 1);
      out += raw.slice(i + 1, end);
      i = end + 1;
    } else if (char === '"') {
      for (i++; raw[i] !== '"'; i++) {
        if (raw[i] === '$' || raw[i] === '`') return null;
        if (raw[i] === '\\' && /["\\$`\n]/u.test(raw[i + 1] ?? '')) {
          i++;
          if (raw[i] === '\n') continue;
        }
        out += raw[i];
      }
      i++;
    } else if (char === '\\') {
      if (raw[i + 1] !== '\n') out += raw[i + 1] ?? '';
      i += 2;
    } else if (/[$`*?[<>]/u.test(char) || char === '{' && /,|\.\./u.test(raw.slice(i))) return null;
    else { out += char; i++; }
  }
  return out;
}

/** Whether a `$(…)`, backticks or `<(…)` in `word` runs `tendril`. */
function substitutes(word: string): boolean {
  let quoted = false;
  for (let i = 0; i < word.length;) {
    const char = word[i]!;
    if (char === '\\') { i += 2; continue; }
    if (char === '"') quoted = !quoted;
    if (!quoted && (char === '\'' || char === '$' && word[i + 1] === '\'')) { i = skipQuoted(word, i); continue; }
    // In "…" the shell reads $( ) and backticks, and takes <( as it stands
    const opens = char === '`' ? 1 : (char === '$' || !quoted && /[<>]/u.test(char)) && word[i + 1] === '(' ? 2 : 0;
    if (opens === 0) { i++; continue; }
    const end = skipQuoted(word, i), inner = word.slice(i + opens, end - 1);
    try {
      const { lines } = pipelines(inner);
      if (lines.some(line => line.nestedTendril || runsTopTendril(line, inner))) return true;
    } catch (error) {
      // What is wrong with it, the shell says
      if (!(error instanceof ShellLineError)) throw error;
    }
    i = end;
  }
  return false;
}

/** `tendril` after assignments that stand for themselves: one that runs or expands something (`X=$(…)`, `X="$y"`) is the shell's. */
const TENDRIL_PREFIX = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:[^\s'"`$\\<>;&|()]|'[^']*'|"[^"`$\\]*")*\s+)*tendril(?=[\s<>]|$)/u;
const isTendril = (text: string): boolean => TENDRIL_PREFIX.test(text);
const isTopTendrilStage = (stage: Stage, text: string): boolean => !stage.nestedTendril && isTendril(text.slice(stage.start, stage.end));
const runsTopTendril = ({ stages, background }: Pipeline, text: string): boolean => !background && stages.some(stage => isTopTendrilStage(stage, text));

/**
 * The pipelines of `text` that stand outside every loop, function and group.
 * Per pipeline, `nestedTendril` marks a `tendril` inside a nested construct (`if`, loop, `$(…)`, `!`, `( )`, `{ }`),
 * and `trapped` marks a `trap` outside `( )`.
 */
function pipelines(text: string): { readonly lines: Pipeline[]; readonly trapped: boolean } {
  const all: Pipeline[] = [];
  let trapped = false;
  const nested: string[] = [];
  let line: Pipeline | null = null, before: Pipeline['before'] = '', leads = true, documents: { doc: Heredoc; stage: Stage }[] = [];
  // After a | the pipeline goes on, over newlines and comments, to its next command
  let piping = false;
  const stage = (at: number): Stage => {
    piping = false;
    if (line === null) all.push(line = { stages: [], before, end: at, nestedTendril: false, background: false });
    if (line.stages.length === 0 || line.stages.at(-1)!.end >= 0) line.stages.push({ start: at, end: -1, bodies: [], nestedTendril: false });
    return line.stages.at(-1)!;
  };
  const markNested = (): void => {
    if (line !== null) {
      line.nestedTendril = true;
      const last = line.stages.at(-1);
      if (last) last.nestedTendril = true;
    }
  };
  const markBackground = (): void => { if (line !== null) line.background = true; };
  const endStage = (at: number): void => { const last = line?.stages.at(-1); if (last && last.end < 0) last.end = at; };
  const endLine = (at: number, by: Pipeline['before'], background = false): void => {
    endStage(at);
    if (line !== null) {
      line.end = at;
      if (background) line.background = true;
    }
    // A line may break after && and ||, which then still hold
    if (line !== null || by !== ';') before = by;
    line = null;
    piping = false;
  };
  let i = 0;
  while (i < text.length) {
    const char = text[i]!, two = text.slice(i, i + 2), top = nested.length === 0;
    if (char === '\n') {
      let after = i + 1;
      for (const { doc, stage: of } of documents) {
        const from = after;
        for (let found = false; !found;) {
          if (after >= text.length) throw new ShellLineError(`The line has a here-document without its end, ${doc.end}.`);
          const stop = text.indexOf('\n', after), row = text.slice(after, stop < 0 ? text.length : stop);
          after = stop < 0 ? text.length : stop + 1;
          found = (doc.tabs ? row.replace(/^\t+/u, '') : row) === doc.end;
        }
        of.bodies.push({ from, text: text.slice(from, after) });
      }
      if (top && !piping) {
        endLine(i, ';');
        if (documents.length > 0) all.at(-1)!.end = after;
      }
      documents = [];
      leads = true;
      i = after;
      continue;
    }
    if (two === '\\\n') { i += 2; continue; }
    if (/\s/u.test(char)) { i++; continue; }
    // # begins a comment where it begins a word: at the start, or after a blank or an operator
    if (char === '#' && (i === 0 || WORD_END.test(text[i - 1]!))) {
      const end = text.indexOf('\n', i);
      i = end < 0 ? text.length : end;
      continue;
    }
    if (two === '&&' || two === '||') {
      if (top) endLine(i, two);
      leads = true;
      i += 2;
      continue;
    }
    if (two === ';;' || two === ';&') { leads = true; i += 2; continue; }
    if (char === ';' || (char === '&' && text[i + 1] !== '>')) {
      if (top) endLine(char === '&' ? i + 1 : i, ';', char === '&');
      else if (char === '&') markBackground();
      leads = true;
      i++;
      continue;
    }
    if (char === '|') {
      if (top) {
        endStage(i);
        piping = line !== null;
      }
      leads = true;
      i += two === '|&' ? 2 : 1;
      continue;
    }
    if (top) stage(i);
    if (leads && two === '((') {
      // Arithmetic, where << and < redirect nothing
      const from = i;
      i += skipQuoted(`$${text.slice(i)}`, 0) - 1;
      if (substitutes(`$${text.slice(from, i)}`)) markNested();
      leads = false;
      continue;
    }
    if (leads && two === '[[' && wordEnd(text, i) === i + 2) {
      // A test, whose && || ( ) < > are its own
      for (i += 2; ;) {
        if (i >= text.length) throw new ShellLineError('The line has a [[ without its ]].');
        const to = Math.max(wordEnd(text, skipQuoted(text, i)), i + 1), said = text.slice(i, to);
        if (substitutes(said)) markNested();
        i = to;
        if (said === ']]') break;
      }
      leads = false;
      continue;
    }
    if (char === '(') { nested.push(')'); leads = true; i++; continue; }
    if (char === ')') {
      if (nested.at(-1) === ')') nested.pop();
      // Else the end of a pattern in `case`
      else if (nested.at(-1) !== 'esac') throw new ShellLineError('The line has a ) that opens nowhere.');
      leads = true;
      i++;
      continue;
    }
    if (char === '<' || char === '>' || two === '&>') {
      if (text.startsWith('<<<', i)) { i += 3; continue; }
      if (two === '<<') {
        const tabs = text[i + 2] === '-';
        let from = i + (tabs ? 3 : 2);
        while (text[from] === ' ' || text[from] === '\t') from++;
        const to = wordEnd(text, from);
        documents.push({ doc: { end: text.slice(from, to).replace(/['"\\]/gu, ''), tabs, at: i }, stage: nested.length === 0 ? stage(i) : all.at(-1)!.stages.at(-1)! });
        i = to;
        continue;
      }
      // What follows a <(…) without a blank is part of its word
      if (text[i + 1] === '(') {
        const to = wordEnd(text, skipQuoted(text, i));
        if (substitutes(text.slice(i, to))) markNested();
        i = to;
        leads = false;
        continue;
      }
      i += /^(?:&>>|>>|>&|<&|<>|>\||&>)/u.exec(text.slice(i, i + 3))?.[0].length ?? 1;
      while (text[i] === ' ' || text[i] === '\t') i++;
      const to = wordEnd(text, i);
      if (substitutes(text.slice(i, to))) markNested();
      i = to;
      continue;
    }
    const end = wordEnd(text, i), word = text.slice(i, end);
    if (leads && word === 'tendril' && (nested.length > 0 || !isTendril(text.slice(line!.stages.at(-1)!.start, end)))) markNested();
    if (substitutes(word)) markNested();
    // In ( ) a trap ends with its part
    trapped ||= leads && word === 'trap' && !nested.includes(')');
    if (leads && CLOSES.has(word)) {
      if (nested.at(-1) !== word) throw new ShellLineError(`The line has a ${word} that nothing opens.`);
      nested.pop();
    } else if (leads && Object.hasOwn(OPENS, word)) nested.push(OPENS[word]!);
    leads = leads && (LEADS.has(word) || /^[A-Za-z_][A-Za-z0-9_]*\+?=/u.test(word)) || (LEADS.has(word) && nested.length > 0);
    i = end;
  }
  if (documents.length > 0) throw new ShellLineError(`The line has a here-document without its end, ${documents[0]!.doc.end}.`);
  if (nested.length > 0) throw new ShellLineError(`The line ends before its ${nested.at(-1)}.`);
  if (piping) throw new ShellLineError('The line ends after a |.');
  endLine(text.length, ';');
  return { lines: all, trapped };
}

/** A `tendril` command with what it reads from and writes to, which the shell does; null for exotic redirects left to the OS shell. */
function tendrilParts({ start, end, bodies }: Stage, line: string): ShellPart[] | null {
  const text = line.slice(start, end), words: ShellWord[] = [], outputs: ShellOutput[] = [];
  const word = (from: number, to: number): ShellWord => ({ raw: text.slice(from, to), text: literal(text.slice(from, to)) });
  let input = '', errors: 'show' | 'join' | 'drop' = 'show';
  const match = TENDRIL_PREFIX.exec(text);
  if (!match) return null;
  for (let i = match[0].length; i < text.length;) {
    if (text.startsWith('\\\n', i)) { i += 2; continue; }
    if (/\s/u.test(text[i]!)) { i++; continue; }
    if (text[i] === '#') break;
    const redirect = /^(\d*)(<<<|<<-?|<&|<>|<(?!\()|&>>?|>>|>&|>\||>(?!\())[ \t]*/u.exec(text.slice(i));
    if (redirect) {
      const [all, from, kind] = redirect, to = wordEnd(text, i + all.length), target = text.slice(i + all.length, to), whole = text.slice(i, to);
      if (kind!.startsWith('<') && from === '') input += ` ${whole}`;
      else if (kind === '>&' && from === '2' && target === '1') errors = 'join';
      else if (kind === '>' && from === '2' && target === '/dev/null') errors = 'drop';
      // A `>(…)` would be gone before the command's output is written
      // After `2>&1`, which sends errors to where the output went until then
      else if (errors !== 'join' && /^(?:>>?|>\|)$/u.test(kind!) && (from === '' || from === '1') && target !== '' && !/^[<>]\(/u.test(target)) outputs.push({ to: kind as ShellOutput['to'], target: word(i + all.length, to) });
      else return null;
      i = to;
      continue;
    }
    const to = wordEnd(text, i);
    if (to === i) return null;
    words.push(word(i, to));
    i = to;
  }
  const read = bodies.map(body => body.text).join('');
  return [
    ...(input ? [{ kind: 'shell' as const, text: `cat${input}${read ? `\n${read}` : ''}`, redirect: 'input' as const }] : []),
    { kind: 'tendril', words, errors, outputs },
  ];
}

/**
 * The steps of a shell line. Top-level `tendril` commands are cut out so preceding shell segments commit first.
 * Compound `tendril` blocks (`for`, `if`, `$(…)`, `!`, `( )`) are kept as shell steps (after flushing preceding
 * shell edits) and run `/pkg/tendril` inside the OS shell. A line with a `trap` outside `( )` runs whole in one shell.
 */
export function shellSteps(line: string): ShellStep[] {
  const whole: ShellStep[] = [{ when: 'always', parts: [{ kind: 'shell', text: line }] }];
  if (!/\btendril\b/u.test(line)) return whole;
  let parsed: ReturnType<typeof pipelines>;
  try { parsed = pipelines(line); }
  catch (error) {
    if (error instanceof ShellLineError) return whole;
    throw error;
  }
  const { lines, trapped } = parsed;
  if (trapped) return whole;
  const hasTop = (at: Pipeline): boolean => runsTopTendril(at, line);
  if (!lines.some(at => hasTop(at) || at.nestedTendril)) return whole;

  const steps: ShellStep[] = [];
  // Whether a `tendril` step came earlier in this chain of && and ||: from there each command is its own step
  let chain = false, run: Pipeline[] = [];
  const when = ({ before }: Pipeline): ShellStep['when'] => before === '&&' ? 'ok' : before === '||' ? 'failed' : 'always';
  /** A here-document's body may stand after where its command ends. */
  const bodiesAfter = (stages: readonly Stage[], end: number): string => stages.flatMap(stage => stage.bodies).filter(body => body.from >= end).map(body => body.text).join('');
  const flush = (): void => {
    if (run.length > 0) {
      const { start } = run[0]!.stages[0]!, { end } = run.at(-1)!, after = bodiesAfter(run.flatMap(at => at.stages), end);
      steps.push({ when: when(run[0]!), parts: [{ kind: 'shell', text: line.slice(start, end) + (after ? `\n${after}` : '') }] });
    }
    run = [];
  };
  /** Split off the tail of `run` before an `&&`/`||` boundary so errexit stays faithful. */
  const flushBefore = (at: Pipeline): void => {
    if (at.before === '&&' || at.before === '||') {
      const from = run.findLastIndex(({ before }) => before === ';' || before === '');
      if (from > 0) {
        const last = run.slice(from);
        run = run.slice(0, from);
        flush();
        run = last;
      }
    }
    flush();
  };

  for (const at of lines) {
    if (at.before === ';' || at.before === '') chain = false;
    // Keep background jobs (`&`) in the same shell run as what follows (such as `wait`)
    if (run.at(-1)?.background) {
      run.push(at);
      continue;
    }
    if (!hasTop(at)) {
      if (at.nestedTendril) {
        flushBefore(at);
        chain = true;
        run.push(at);
        if (!at.background) flush();
        continue;
      }
      if (chain) flush();
      run.push(at);
      if (chain && !at.background) flush();
      continue;
    }
    // Cut out standalone `tendril` (and pure `tendril | tendril`) pipelines so preceding shell edits commit first and
    // top-level redirects probe cleanly. Mixed `tendril | shell` pipelines stay in one OS shell so `/pkg/tendril` streams
    // arbitrarily large data over native POSIX pipes with faithful `pipefail` / `PIPESTATUS` semantics.
    const builtParts: ShellPart[] = [];
    let shell: Stage | null = null, fallback = at.stages.length > 1 && at.stages.some(stage => !isTopTendrilStage(stage, line));
    const flushShell = (): void => {
      if (shell) {
        const { start, end } = shell, after = bodiesAfter([shell], end);
        builtParts.push({ kind: 'shell', text: line.slice(start, end).trim() + (after ? `\n${after}` : '') });
      }
      shell = null;
    };
    if (!fallback) {
      for (const stage of at.stages) {
        if (isTopTendrilStage(stage, line)) {
          const cutParts = tendrilParts(stage, line);
          if (cutParts === null) { fallback = true; break; }
          flushShell();
          builtParts.push(...cutParts);
        } else shell = shell ? { start: shell.start, end: stage.end, bodies: [...shell.bodies, ...stage.bodies], nestedTendril: shell.nestedTendril || stage.nestedTendril } : stage;
      }
    }
    flushBefore(at);
    chain = true;
    if (fallback) {
      run.push(at);
      flush();
    } else {
      flushShell();
      steps.push({ when: when(at), parts: builtParts });
    }
  }
  flush();
  return steps;
}
