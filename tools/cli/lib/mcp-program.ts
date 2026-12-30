// The commands of this CLI that the local MCP server's tools may run beside those of the page: publishing, who gets in,
// templates, notices. Each runs as `tendril` itself, so it does and says what it does in a terminal. What reads or
// writes any file of this computer, holds a key, or keeps running is for a terminal alone.
import { spawn } from 'node:child_process';
import { notSpelled } from '@tendriller/core/command-line';
import type { CommandKind } from '@tendriller/core/tendril-commands';

const FAMILIES: ReadonlySet<string> = new Set([
  'page', 'pages', 'source', 'template', 'os', 'exec', 'sql', 'reducers', 'admission', 'groups', 'refusals', 'retry', 'forks', 'info', 'meta', 'link', 'release',
  'notify', 'activity', 'status', 'doctor', 'guide', 'service', 'readiness', 'broadcasts', 'changelog', 'feedback', 'action', 'team', 'home', 'connection',
]);
const TERMINAL_ONLY: ReadonlySet<string> = new Set([
  'page export', 'page eject', 'page init', 'page join', 'page passkey', 'source checkout', 'source export', 'source push', 'source mirror', 'source remotes',
  'template new', 'template install', 'template update', 'template publish', 'reducers publish', 'sql migrate-file', 'sql rls', 'connection connect', 'connection pull',
]);
/** Flags that name a file, a folder or another service. */
const COMPUTER_FLAGS = /^--(?:workspace|project|repo|dir|out|folder|from-dir|policies|server|context|local|tty|stdin|credential|manifest)(?:=|$)/u;
const READS: ReadonlySet<string> = new Set([
  'pages', 'page list', 'page info', 'page errors', 'page devices', 'source status', 'source check', 'template list', 'template show', 'template search', 'template sources',
  'status', 'doctor', 'guide', 'service', 'readiness', 'broadcasts', 'changelog',
]);
const CHANGES: ReadonlySet<string> = new Set([
  'page build', 'page publish', 'page restore', 'page pin', 'page unpin', 'page sync-template', 'source publish', 'os env', 'os app', 'exec', 'retry', 'refusals', 'notify', 'feedback',
]);
/** Flags that make a command do more than its name says: clear something, or decide who sees it. */
const WIDENS = /^--(?:clear|access|publication|group|owner-grant|public|paranoid|no-paranoid|network|start-over|force)(?:=|$)/u;
/** Families whose commands name their page as a word, not as `--page`. */
const NAMES_PAGE = /^(?:page|pages|source|template|guide|service|readiness|broadcasts|changelog|status|action|team|home|connection)$/u;

/** What `tendril help` says of these commands beside those of the page. */
export const PROGRAM_HELP = `
This workspace, its pages and who gets in (tendril help <words> says more, such as tendril help page invite):
read:    pages, page info|errors|devices <slug>, source status|check <slug>, template list|show|search, status, doctor, broadcasts, changelog, guide
change:  page build|publish|restore|pin|unpin|sync-template <slug>, source publish <slug>, os env|app, exec, notify, retry, refusals, feedback
manage:  page new|fork|follow|merge|archive|invite|approve|access|guests|ban|withdraw|remove-device|remove-account <slug> and the other
         page commands, source delete-branch, os network, sql, admission, groups, info, link, action, team, home
What works on files of this computer, keys, or what keeps running is for a terminal.
`;

const named = (words: readonly string[]): string => {
  const plain = words.filter(word => !word.startsWith('-')), [family = '', verb] = plain;
  return ['page', 'source', 'template', 'os', 'reducers', 'sql', 'connection'].includes(family) && verb !== undefined ? `${family} ${verb}` : family;
};

export type ProgramCommand = { readonly argv: readonly string[] } | { readonly refused: string };

/** The words to start `tendril` with for this command, or why a tool of this `kind` does not run it. `spelled`: the line itself says it, not a script in it. */
export function programCommand(words: readonly string[], kind: CommandKind, page: string | undefined, spelled = true): ProgramCommand {
  if (words.length === 0 || words[0] === 'help' || words.some(word => word === '--help' || word === '-h')) return { argv: words.length === 0 ? ['help'] : words };
  const name = named(words), barred = words.find(word => COMPUTER_FLAGS.test(word));
  if (!FAMILIES.has(words[0]!) || TERMINAL_ONLY.has(name) || barred !== undefined) {
    return { refused: `tendril: ${barred === undefined ? name : `${name} with ${barred.replace(/=.*/su, '')}`} works on this computer, not on a page: it runs in a terminal, not here. \`tendril help\` lists the commands.` };
  }
  const widens = words.some(word => WIDENS.test(word)), needs: CommandKind = widens ? 'manage' : READS.has(name) ? 'read' : CHANGES.has(name) ? 'change' : 'manage';
  if (needs !== 'read' && needs !== kind) return { refused: `tendril: ${name}${widens ? ' with these flags' : ''} is for the ${needs} tool.` };
  if (needs !== 'read' && !spelled) return { refused: `tendril: ${notSpelled(name)}` };
  return { argv: page === undefined || NAMES_PAGE.test(words[0]!) || words.some(word => /^--(?:page|url)(?:=|$)/u.test(word)) ? words : [...words, '--page', page] };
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
