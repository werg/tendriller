// The hooks that connect a coding harness to `tendril session hook`, for `tendril session install|hooks-config` and
// `tendril skill`. A harness's file also holds hooks and settings of the person: only ours are written or taken out.
import { readJsonObject, replaceFile } from './repo-files.ts';

export type HookHarness = 'claude-code' | 'codex' | 'antigravity';

interface HookCommand { type?: string; command?: unknown; timeout?: number }
interface HookEntry extends HookCommand { matcher?: string; hooks?: HookCommand[] }
type HookMap = Record<string, HookEntry[]>;
/** What we put in a harness's file: `hooks` by event, or Antigravity's named group; `env` for a local Claude Code install. */
export interface HooksConfig {
  hooks?: HookMap;
  'tendriller-session'?: HookMap;
  env?: Record<string, string>;
}
type HookFile = Record<string, unknown>;

const GROUP = 'tendriller-session';
const plain = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const fail = (code: string, message: string, exit: number) => Object.assign(Error(message), { code, exit });

/** The arguments of `tendril` for one event of a harness. */
export const hookArguments = (harness: HookHarness, event: string, { eager = false }: { eager?: boolean } = {}): string =>
  `session hook${harness === 'claude-code' ? '' : ` --harness ${harness}`} ${event}${eager && event === 'session-start' ? ' --eager' : ''}`;

/**
 * A command that works on any machine, with or without `tendril` on PATH. It fails open: no `tendril`, or one that fails
 * (a crash, a broken install), never fails the harness's turn. No `exec`: with it the shell is gone and `|| exit 0` never runs.
 */
export const portableHookCommand = (harness: HookHarness, event: string, options: { eager?: boolean } = {}): string =>
  `command -v tendril >/dev/null 2>&1 || exit 0; tendril ${hookArguments(harness, event, options)} || exit 0`;

/** The hooks of one harness, each running what `command` says for its event. */
export function hooksConfig(harness: HookHarness, command: (event: string) => string = event => portableHookCommand(harness, event)): HooksConfig {
  const run = (event: string, timeout: number): HookCommand => ({ type: 'command', command: command(event), timeout });
  if (harness === 'antigravity') {
    return { [GROUP]: { SessionStart: [run('session-start', 30)], PreInvocation: [run('pre-invocation', 10)], Stop: [run('stop', 10)] } };
  }
  const entry = (event: string, timeout: number, matcher?: string): HookEntry[] => [{ ...(matcher ? { matcher } : {}), hooks: [run(event, timeout)] }];
  return {
    hooks: {
      SessionStart: entry('session-start', 30, 'startup|resume|clear|compact'),
      UserPromptSubmit: entry('prompt', 10),
      PostToolUse: entry('post-tool', 10, '*'),
      Stop: entry('stop', 10),
      SessionEnd: entry('session-end', 20),
    },
  };
}

const isOurs = (hook: HookCommand | null | undefined): boolean =>
  typeof hook?.command === 'string' && /\btendril(?:\.(?:mjs|ts|exe))?["']?\s+.*session\s+hook\b/u.test(hook.command);

/** The part of an entry that is ours, or the part that is not: one entry may hold hooks of both. */
function partOf(entry: HookEntry, ours: boolean): HookEntry[] {
  if (!Array.isArray(entry?.hooks)) return isOurs(entry) === ours ? [entry] : [];
  const hooks = entry.hooks.filter(hook => isOurs(hook) === ours);
  return hooks.length === entry.hooks.length ? [entry] : hooks.length > 0 ? [{ ...entry, hooks }] : [];
}

function hooksOf(file: HookFile, ours: boolean): HookMap {
  const map: HookMap = {};
  for (const [event, entries] of Object.entries(plain(file.hooks) ? file.hooks : {})) {
    if (!Array.isArray(entries)) { if (!ours) map[event] = entries as HookEntry[]; continue; }
    const part = (entries as HookEntry[]).flatMap(entry => partOf(entry, ours));
    // An event the person left empty stays as it is
    if (part.length > 0 || (!ours && entries.length === 0)) map[event] = part;
  }
  return map;
}

/** Whether a harness's file has our hooks as `config` has them. */
export function hooksState(file: HookFile | undefined, config: HooksConfig): 'current' | 'outdated' | 'missing' {
  if (!file) return 'missing';
  const found: HookMap = config[GROUP] ? (plain(file[GROUP]) ? file[GROUP] as HookMap : {}) : hooksOf(file, true);
  const wanted: HookMap = config[GROUP] ?? config.hooks ?? {};
  const events = Object.keys(found);
  if (events.length === 0) return 'missing';
  return events.length === Object.keys(wanted).length && events.every(event => JSON.stringify(found[event]) === JSON.stringify(wanted[event])) ? 'current' : 'outdated';
}

/** The file with our hooks as in `config`, and everything else as it was. */
export function withHooks(file: HookFile, config: HooksConfig): HookFile {
  const next: HookFile = { ...file };
  if (config[GROUP]) next[GROUP] = config[GROUP];
  if (config.hooks) {
    const hooks = hooksOf(file, false);
    for (const [event, entries] of Object.entries(config.hooks)) hooks[event] = [...(Array.isArray(hooks[event]) ? hooks[event] : []), ...entries];
    next.hooks = hooks;
  }
  if (config.env) next.env = { ...(plain(file.env) ? file.env : {}), ...config.env };
  return next;
}

/** The file without our hooks; undefined when it has none. */
export function withoutHooks(file: HookFile): HookFile | undefined {
  const ours = Object.keys(hooksOf(file, true)).length > 0;
  if (!ours && !Object.hasOwn(file, GROUP)) return undefined;
  const { [GROUP]: _group, hooks: _hooks, ...rest } = file;
  const hooks = hooksOf(file, false);
  return { ...rest, ...(Object.keys(hooks).length > 0 ? { hooks } : {}) };
}

async function readHookFile(path: string): Promise<HookFile | undefined> {
  try { return await readJsonObject(path); }
  catch { throw fail('hook_config_invalid', `${path} is not a readable JSON object; fix it before changing its hooks.`, 1); }
}

const save = (path: string, file: HookFile) => replaceFile(path, JSON.stringify(file, null, 2) + '\n');

export async function installHooks(path: string, config: HooksConfig): Promise<'created' | 'updated' | 'unchanged'> {
  const file = await readHookFile(path);
  const next = withHooks(file ?? {}, config);
  // Ours may stand before or between the person's own: that order stays
  if (file && hooksState(file, config) === 'current' && JSON.stringify(next.env) === JSON.stringify(file.env)) return 'unchanged';
  await save(path, next);
  return file ? 'updated' : 'created';
}

export async function removeHooks(path: string, { dryRun = false }: { dryRun?: boolean } = {}): Promise<'removed' | 'absent'> {
  const file = await readHookFile(path);
  const next = file && withoutHooks(file);
  if (!next) return 'absent';
  if (!dryRun) await save(path, next);
  return 'removed';
}

/** What `hooksState` says of the file at a path; one that cannot be read needs attention. */
export async function inspectHooks(path: string, config: HooksConfig): Promise<'current' | 'outdated' | 'missing'> {
  try { return hooksState(await readJsonObject(path), config); }
  catch { return 'outdated'; }
}
