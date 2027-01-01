// What the CLI can do and an assistant with only the hosted connector can or can't: every command that `tendril --help`
// names has a hosted command, a reason to stay on a computer, or a place among what is still missing.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TENDRIL_COMMANDS } from '../../../contract/tendril-commands.ts';
import { BOOLEAN, VALUES } from '../lib/args.ts';
import { arity, flagsByCommand, usage, workspaceFree } from '../lib/cli.ts';

/** CLI command → the `tendril` command of the connector's command tools that does the same. */
const HOSTED: Record<string, string> = {
  guide: 'guide', service: 'page connected', broadcasts: 'guide notices', changelog: 'guide changelog', feedback: 'feedback',
  connect: 'page connected', status: 'account show', pages: 'page list',
  'page new': 'page new', 'page list': 'page list', 'page info': 'page show', 'page errors': 'page errors', 'page archive': 'page archive',
  'page restore': 'page restore', 'page pin': 'page pin', 'page unpin': 'page unpin', 'page build': 'page check', 'page publish': 'page publish', 'template list': 'page templates', 'template show': 'page templates', 'source publish': 'page publish', 'page devices': 'people list',
  'page fork': 'account action', 'page subdomain': 'account action', 'page grant': 'account action', 'page purge-rooms': 'account action',
  'source status': 'source published', 
  'source push': 'source commit', 'source upstreams': 'source upstream list',
  'team *': 'account action', 'action *': 'account action', 'home *': 'account action',
  'agent profile': 'account agent', 'connection providers': 'account service list', 'connection connect': 'account service connect',
  'connection list': 'account service list', 'connection revoke': 'account action',
  info: 'page show', 'info link list': 'page show', 'activity remove': 'page delete',
  'os chat': 'chat read', 'os presence': 'chat status', 'os env': 'os env',
  retry: 'data run', ps: 'os ps', inspect: 'os inspect', logs: 'os inspect',
  
  refusals: 'data events', 'refusals send-again': 'data run', 'page export': 'data export', 
  reducers: 'page show', 
};

/** Commands an assistant needs no hosted match for, by why. */
const NOT_NEEDED: Record<string, readonly string[]> = {
  'the command tools run the page’s shell and files themselves': ['exec', 'shell', 'cp'],
  'wait_for_messages, a tool of its own': ['listen', 'watch'],
  'a page’s own commands, through data run and data query': ['session *', 'hub *'],
  'sets up, checks or runs software on this computer': [
    'probe', 'readiness', 'handoff *', 'upgrade', 'verify', 'host *', 'bench', 'up', 'up down', 'context *', 'mcp-stdio', 'agent run', 'self', 'self endpoints', 'self doctor', 'self status',
    'api *', 'skill *', 'config *', 'qr', 'attention', 'os wait',
  ],
  'a workspace is a folder on this computer': ['workspace *', 'template new', 'template install', 'template update', 'page init', 'page handle', 'page eject'],
  'shares a site or port of this computer': ['share', 'share *', 'tunnel *'],
  'moves files between the page and a folder or Git on this computer': ['source checkout', 'source export', 'source remotes', 'source mirror', 'git'],
  'signs a device in with a code; the connector signs in by itself': ['join', 'page join'],
  'hands out a secret': ['connection pull', 'info create', 'info rotate', 'info remove'],
  'needs the passkey or the devices of a person': ['page passkey', 'admission recovery-*'],
  'the person disconnects the connector instead': ['info release'],
  'the same as another command here': ['groups', 'groups *', 'feedback list', 'refusals dismiss'],
};

/** What an assistant can't do yet, by what it takes. Move a command to `HOSTED` when it can. */
const MISSING: Record<string, readonly string[]> = {
  'the rights of an administrator, for a page’s topics and programs': ['source init', 'reducers publish', 'page sync-template'],
  'the rights of an administrator': [
    'os network',
    'source delete-branch',
    'page groups', 'page approve', 'page remove-device', 'page remove-account', 'page let-back-in', 'page access', 'page guests', 'page ban', 'page withdraw',
    'page retention', 'page paranoid', 'page owner-grant', 'page invite', 'page revoke-invite', 'page checkpoint', 'info meta',
  ],
  'a right to write SQL that no command of the page does': ['sql'],
  'a right to notify people': ['notify'],
  'work on the host only': ['page follow', 'page merge', 'template sources', 'template search', 'template publish', 'forks', 'blueprint export', 'content put', 'content get', 'activity', 'admission name'],
};

/** The commands a usage text names: the words before the first argument, with `a|b` spelled out and ` | b` under the same group. */
function commandsIn(text: string): string[] {
  const found = new Set<string>();
  for (const [, line = ''] of text.matchAll(/^ {2}([a-z].*)$/gmu)) {
    const [first = '', ...others] = line.split(/ {2,}/u)[0]!.split(' | ');
    const words = (syntax: string): string[][] => {
      const at: string[][] = [];
      for (const word of syntax.trim().split(' ')) { if (!/^[a-z][a-z0-9-]*(?:\|[a-z][a-z0-9-]*)*$/u.test(word)) break; at.push(word.split('|')); }
      return at;
    };
    const spelled = (at: string[][]): string[] => at.length === 0 ? [] : at.reduce<string[]>((names, next) => names.flatMap(name => next.map(word => `${name} ${word}`.trim())), ['']);
    const group = words(first)[0]?.[0];
    for (const name of spelled(words(first))) found.add(name);
    for (const other of others) for (const name of spelled(words(other))) found.add(name === group || name.startsWith(`${group} `) ? name : `${group} ${name}`);
  }
  return [...found];
}

/** `home *` names every command under `home`, `admission recovery-*` those that begin so. */
const covers = (pattern: string, command: string): boolean => pattern.endsWith('*') ? command.startsWith(pattern.slice(0, -1)) : command === pattern;

test('every CLI command has a hosted match, a reason to have none, or is listed as missing', () => {
  const commands = commandsIn(usage);
  assert.ok(commands.length > 200, `the usage text names ${commands.length} commands`);
  const patterns = [...Object.keys(HOSTED), ...Object.values(NOT_NEEDED).flat(), ...Object.values(MISSING).flat()];
  // The CLI runs a page's commands from the same table
  const same = (command: string): boolean => TENDRIL_COMMANDS.some(({ name }) => name === command || name.startsWith(`${command} `));
  assert.deepEqual(commands.filter(command => !same(command) && !patterns.some(pattern => covers(pattern, command))), [], 'name these in HOSTED, NOT_NEEDED or MISSING');
  assert.deepEqual(patterns.filter(pattern => !commands.some(command => covers(pattern, command))), [], 'the CLI has these no more');
  assert.deepEqual(patterns.filter((pattern, at) => patterns.indexOf(pattern) !== at), [], 'named twice');
});

test('the CLI runs every command it documents, and its parser knows the flags of its commands and no others', () => {
  // `git` is run before the table; the page's own commands have theirs
  const elsewhere = new Set(['git', 'help', ...TENDRIL_COMMANDS.map(({ name }) => name.split(' ')[0])]);
  const words = new Set(commandsIn(usage).map(command => command.split(' ')[0]!));
  assert.deepEqual([...words, ...workspaceFree].filter(word => !elsewhere.has(word) && !Object.hasOwn(flagsByCommand, word)), [], 'documented, but refused as unknown');
  assert.deepEqual(Object.keys(flagsByCommand).filter(word => !Object.hasOwn(arity, word)), [], 'no arity');
  const known = new Set<string>([...BOOLEAN, ...VALUES, 'param']);
  const accepted = new Set([...Object.values(flagsByCommand).flat(), 'pretty', 'timeout', 'workspace', 'page', 'context', 'project', 'url', 'local', 'follow', 'json', 'help']);
  assert.deepEqual([...accepted].filter(flag => !known.has(flag)), [], 'the parser does not know these');
  // tendril-preview shares the parser
  const preview = new Set(['headed', 'desktop', 'steps']);
  assert.deepEqual([...known].filter(flag => !accepted.has(flag) && !preview.has(flag)), [], 'no command takes these');
});

test('every hosted match exists', () => {
  const hosted = new Set(TENDRIL_COMMANDS.map(({ name }) => name));
  assert.deepEqual(Object.values(HOSTED).filter(name => !hosted.has(name)), []);
});
