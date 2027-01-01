// The commands of this CLI that the local MCP server's tools may run beside those of the page: publishing, who gets in,
// templates, notices. Each runs as `tendril` itself, so it does and says what it does in a terminal. What reads or
// writes any file of this computer, holds a key, or keeps running is for a terminal alone.
import { spawn } from 'node:child_process';
import { notSpelled } from '@tendriller/core/command-line';
import type { CommandKind } from '@tendriller/core/tendril-commands';
import { parseArgs } from './args.ts';

const FAMILIES: ReadonlySet<string> = new Set([
  'page', 'pages', 'source', 'template', 'os', 'exec', 'sql', 'reducers', 'admission', 'groups', 'refusals', 'retry', 'forks', 'info', 'meta', 'link', 'release',
  'notify', 'activity', 'status', 'doctor', 'guide', 'service', 'readiness', 'broadcasts', 'changelog', 'feedback', 'action', 'team', 'home', 'connection',
]);
const TWO_WORD: ReadonlySet<string> = new Set(['page', 'source', 'template', 'os', 'reducers', 'sql', 'connection']);
const TERMINAL_ONLY: ReadonlySet<string> = new Set([
  'page export', 'page eject', 'page init', 'page join', 'page passkey', 'source checkout', 'source export', 'source push', 'source mirror', 'source remotes',
  'template new', 'template install', 'template update', 'template publish', 'reducers publish', 'sql migrate-file', 'sql rls', 'connection connect', 'connection pull',
  'os pkg',
]);
/** Flags that name a file, a folder, another service, a local build tool, or keep a command running. */
const COMPUTER_FLAGS: ReadonlySet<string> = new Set([
  'workspace', 'project', 'repo', 'repos', 'dir', 'out', 'folder', 'from-dir', 'policies', 'server', 'context', 'local', 'tty', 'stdin', 'credential', 'manifest',
  'file', 'cargo', 'hold', 'playwright-path', 'profile', 'cdp', 'cli', 'artifacts',
]);
const READS: ReadonlySet<string> = new Set([
  'pages', 'page list', 'page info', 'page errors', 'page devices', 'source status', 'source check', 'template list', 'template show', 'template search', 'template sources',
  'reducers', 'reducers inspect', 'sql schema', 'sql tables', 'os env list', 'os env search',
  'status', 'doctor', 'guide', 'service', 'readiness', 'broadcasts', 'changelog',
]);
const CHANGES: ReadonlySet<string> = new Set([
  'page build', 'page publish', 'page restore', 'page pin', 'page unpin', 'page sync-template', 'source publish', 'os env', 'exec', 'retry', 'refusals', 'notify', 'feedback',
]);
/** Flags that make a command that reads write something of this workspace. */
const WRITES: ReadonlySet<string> = new Set(['ack', 'ack-all', 'ack-advisory']);
/** Flags that make a command do more than its name says: clear something, show a keyed address, or decide who sees it. */
const WIDENS: ReadonlySet<string> = new Set([
  'clear', 'access', 'publication', 'group', 'owner-grant', 'public', 'paranoid', 'no-paranoid', 'network', 'start-over', 'force', 'show-url',
]);
/** Families whose commands name their page as a word, not as `--page`. */
const NAMES_PAGE = /^(?:page|pages|source|template|guide|service|readiness|broadcasts|changelog|status|action|team|home|connection)$/u;

/** A package by the name of a registry, of the catalogue or of the page's own drive; anything else names a program or flake of this computer, or one to build on it. */
const PAGE_PACKAGE = /^(?:[\w.-]+=)?(?:(?:nixpkgs[:#]|pypi:|npm:|starter:|oci:|page:|cas:)\S+|[\w@+-][\w@+.-]*)$/u;
const pagePackage = (spec: string): boolean => PAGE_PACKAGE.test(spec) && (/^(?:[\w.-]+=)?(?:page|cas|oci):/u.test(spec) || !spec.endsWith('.wasm'));

/** What `tendril help` says of these commands beside those of the page. */
export const PROGRAM_HELP = `
This workspace, its pages and who gets in (tendril help <words> says more, such as tendril help page invite):
read:    pages, page info|errors|devices <slug>, source status|check <slug>, template list|show|search, status, doctor, broadcasts, changelog, guide
change:  page build|publish|restore|pin|unpin|sync-template <slug>, source publish <slug>, os env, exec, notify, retry, refusals, feedback
manage:  page new|fork|follow|merge|archive|invite|approve|access|guests|ban|withdraw|remove-device|remove-account <slug> and the other
         page commands, source delete-branch, os network, sql, admission name|recovery-*, groups, info, link, action, team, home
What works on files of this computer, keys, or what keeps running is for a terminal.
`;

export type ProgramCommand = { readonly argv: readonly string[] } | { readonly refused: string };

/** The words to start `tendril` with for this command, or why a tool of this `kind` does not run it. `spelled`: the line itself says it, not a script in it. */
export function programCommand(words: readonly string[], kind: CommandKind, page: string | undefined, spelled = true): ProgramCommand {
  if (words.length === 0) return { argv: ['help'] };
  let parsed: ReturnType<typeof parseArgs>;
  try { parsed = parseArgs([...words]); }
  catch (error) { return { refused: `tendril: ${error instanceof Error ? error.message : String(error)}` }; }
  const family = parsed.cmd ?? '', verb = parsed.args[0], sub = parsed.args[1];
  if (family === 'help') return { argv: ['help', ...parsed.args] };
  if (parsed.flags.help === true) return { argv: family ? [family, ...parsed.args, '--help'] : ['help'] };
  const name = TWO_WORD.has(family) && verb !== undefined ? `${family} ${verb}` : family;
  const flagNames = Object.keys(parsed.flags);
  const barred = flagNames.find(flag => COMPUTER_FLAGS.has(flag));
  const localFileSubcommand =
    (name === 'os env' && (sub === 'apply' || sub === 'add' && !parsed.args.slice(2).every(pagePackage))) ||
    (name === 'source publish' && parsed.args.length > 2);
  if (!FAMILIES.has(family) || TERMINAL_ONLY.has(name) || localFileSubcommand || barred !== undefined) {
    const why = barred !== undefined ? `${name} with --${barred}` : localFileSubcommand ? `${name} ${sub}` : name;
    return { refused: `tendril: ${why} works on this computer, not on a page: it runs in a terminal, not here. \`tendril help\` lists the commands.` };
  }
  const widens = flagNames.some(flag => WIDENS.has(flag) && parsed.flags[flag as keyof typeof parsed.flags] !== false);
  const reads = READS.has(name) || READS.has(`${name} ${sub ?? ''}`);
  const needs: CommandKind = widens ? 'manage' : reads ? flagNames.some(flag => WRITES.has(flag)) ? 'change' : 'read' : CHANGES.has(name) ? 'change' : 'manage';
  if (needs !== 'read' && needs !== kind) return { refused: `tendril: ${name}${widens ? ' with these flags' : ''} is for the ${needs} tool.` };
  if (needs !== 'read' && !spelled) return { refused: `tendril: ${notSpelled(name)}` };
  if (page === undefined || NAMES_PAGE.test(family) || parsed.flags.page !== undefined || parsed.flags.url !== undefined) return { argv: words };
  const sep = words.indexOf('--');
  if (sep >= 0) return { argv: [...words.slice(0, sep), '--page', page, ...words.slice(sep)] };
  if (family === 'exec' && parsed.args.length > 0) return { argv: [words[0]!, '--page', page, ...words.slice(1)] };
  return { argv: [...words, '--page', page] };
}

export interface ProgramRun { readonly code: number; readonly out: string; readonly err: string }
/** Runs `tendril` with these words. */
export type Program = (argv: readonly string[], options: { readonly stdin: string | null; readonly signal: AbortSignal }) => Promise<ProgramRun>;

/** More of an answer than this is not kept: the tool cuts it far below. */
const KEPT = 4 * 1024 * 1024;

/** `tendril` as a program of its own, in the workspace at `root`. */
export function tendrilProgram(root: string, { command, prefixArgs }: { readonly command: string; readonly prefixArgs: readonly string[] }): Program {
  return (argv, { stdin, signal }) => new Promise((resolve, reject) => {
    const child = spawn(command, [...prefixArgs, ...argv], { cwd: root, env: { ...process.env, TENDRIL_WORKSPACE: root }, stdio: ['pipe', 'pipe', 'pipe'], signal });
    const said = { out: '', err: '' };
    for (const [name, stream] of [['out', child.stdout], ['err', child.stderr]] as const) {
      stream.setEncoding('utf8').on('data', (text: string) => { if (said[name].length < KEPT) said[name] += text; });
    }
    child.on('error', reject);
    child.on('close', code => resolve({ code: code ?? 1, ...said }));
    // It may end before it reads all it is given
    child.stdin.on('error', () => {});
    child.stdin.end(stdin ?? '');
  });
}
