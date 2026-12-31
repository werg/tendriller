// Multi-harness Skill & Hook Lifecycle manager (`tendril skill setup | status | remove | show`).
//
// Auto-detects and manages concise dynamic skills + fail-open hooks across:
//   - Claude Code  (~/.claude/skills/tendriller/SKILL.md + ~/.claude/settings.json)
//   - Codex        (~/.agents/skills/tendriller/SKILL.md + ~/.codex/hooks.json)
//   - Antigravity  (~/.agents/skills/tendriller/SKILL.md + ~/.agents/hooks.json)
//   - OpenCode     (~/.agents/skills/tendriller/SKILL.md)
//   - Pi           (~/.agents/skills/tendriller/SKILL.md)
//   - Cursor       (~/.cursor/rules/tendriller.mdc or .cursor/rules/tendriller.mdc in --project mode)
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Flags } from './args.ts';
import { detectRepoRoot } from './page-publish.ts';

export type HarnessId = 'claude' | 'codex' | 'antigravity' | 'opencode' | 'pi' | 'cursor';
export type SkillStatusCode = 'current' | 'outdated' | 'missing' | 'foreign' | 'unsupported';
export type HookStatusCode = 'current' | 'outdated' | 'missing' | 'unsupported';

export interface HarnessStatus {
  readonly id: HarnessId;
  readonly label: string;
  readonly detected: boolean;
  readonly status: SkillStatusCode;
  readonly skillStatus: SkillStatusCode;
  readonly hooksStatus: HookStatusCode;
  readonly skillPath: string;
  readonly hooksPath: string | null;
}

export interface SkillManagerOptions {
  readonly cwd?: string;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}

interface HarnessSpec {
  readonly id: HarnessId;
  readonly label: string;
  readonly kind: 'skill-md' | 'cursor-mdc';
  readonly supportsHooks: boolean;
  readonly binaryNames: readonly string[];
  readonly detectDirs: (home: string) => readonly string[];
  readonly skillPath: (base: string, project: boolean) => string;
  readonly hooksPath: (base: string, project: boolean) => string | null;
}

interface HookEntry {
  matcher?: string;
  hooks?: { type?: string; command?: unknown; timeout?: number }[];
  command?: unknown;
}
type HookMap = Record<string, HookEntry[]>;

export const MANAGED_SKILL_MARKER = '<!-- tendriller-managed-skill:v1 -->';
const ANY_MANAGED_MARKER_RE = /<!--\s*tendriller-managed-skill:v\d+\s*-->/u;

const fail = (code: string, message: string, exit = 64): Error & { code: string; exit: number } =>
  Object.assign(new Error(message), { code, exit });

const HARNESS_SPECS: readonly HarnessSpec[] = [
  {
    id: 'claude',
    label: 'Claude Code',
    kind: 'skill-md',
    supportsHooks: true,
    binaryNames: ['claude'],
    detectDirs: home => [join(home, '.claude')],
    skillPath: base => join(base, '.claude', 'skills', 'tendriller', 'SKILL.md'),
    hooksPath: base => join(base, '.claude', 'settings.json'),
  },
  {
    id: 'codex',
    label: 'Codex',
    kind: 'skill-md',
    supportsHooks: true,
    binaryNames: ['codex'],
    detectDirs: home => [join(home, '.codex')],
    skillPath: base => join(base, '.agents', 'skills', 'tendriller', 'SKILL.md'),
    hooksPath: base => join(base, '.codex', 'hooks.json'),
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    kind: 'skill-md',
    supportsHooks: true,
    binaryNames: ['agy', 'antigravity'],
    detectDirs: home => [join(home, '.agents'), join(home, '.gemini', 'antigravity-cli')],
    skillPath: base => join(base, '.agents', 'skills', 'tendriller', 'SKILL.md'),
    hooksPath: base => join(base, '.agents', 'hooks.json'),
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    kind: 'skill-md',
    supportsHooks: false,
    binaryNames: ['opencode'],
    detectDirs: home => [join(home, '.config', 'opencode'), join(home, '.opencode')],
    skillPath: base => join(base, '.agents', 'skills', 'tendriller', 'SKILL.md'),
    hooksPath: () => null,
  },
  {
    id: 'pi',
    label: 'Pi',
    kind: 'skill-md',
    supportsHooks: false,
    binaryNames: ['pi'],
    detectDirs: home => [join(home, '.pi'), join(home, '.config', 'pi')],
    skillPath: base => join(base, '.agents', 'skills', 'tendriller', 'SKILL.md'),
    hooksPath: () => null,
  },
  {
    id: 'cursor',
    label: 'Cursor',
    kind: 'cursor-mdc',
    supportsHooks: false,
    binaryNames: ['cursor'],
    detectDirs: home => [join(home, '.cursor')],
    skillPath: base => join(base, '.cursor', 'rules', 'tendriller.mdc'),
    hooksPath: () => null,
  },
];

const SPEC_BY_ID = new Map<HarnessId, HarnessSpec>(HARNESS_SPECS.map(s => [s.id, s]));

const HARNESS_ALIASES: Readonly<Record<string, HarnessId>> = {
  claude: 'claude',
  'claude-code': 'claude',
  codex: 'codex',
  antigravity: 'antigravity',
  agy: 'antigravity',
  opencode: 'opencode',
  pi: 'pi',
  cursor: 'cursor',
};

function commandExists(name: string): boolean {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    execFileSync(cmd, [name], { stdio: 'ignore', timeout: 1000 });
    return true;
  } catch {
    return false;
  }
}

function detectHarness(spec: HarnessSpec, homeDir: string, env: NodeJS.ProcessEnv): boolean {
  if (spec.id === 'claude' && (env.CLAUDE_CODE_SESSION_ID || env.CLAUDECODE)) return true;
  if (spec.id === 'codex' && (env.CODEX_THREAD_ID || env.CODEX_SESSION_ID || env.CODEX_SANDBOX)) return true;
  if (spec.id === 'antigravity' && (env.ANTIGRAVITY_CONVERSATION_ID || env.ANTIGRAVITY_LS_ADDRESS)) return true;
  if (spec.detectDirs(homeDir).some(dir => existsSync(dir))) return true;
  return spec.binaryNames.some(commandExists);
}

/** Generate the concise managed skill document for SKILL.md or Cursor .mdc. */
export function renderManagedSkill(kind: 'skill-md' | 'cursor-mdc'): string {
  if (kind === 'cursor-mdc') {
    return [
      '---',
      'description: Tendriller local-first multiplayer pages, Project Hubs, Session dashboards, Wasm OS sandboxes, and E2EE tunnels',
      'alwaysApply: false',
      '---',
      MANAGED_SKILL_MARKER,
      '# Tendriller Agent Skill',
      '',
      'When working with Tendriller pages, Project Hubs, Session companions, Chronolog Desktop terminals, or E2EE tunnels,',
      'run `tendril skill show` (or `tendril skill show <topic>`) to load the live command reference directly from the installed `tendril` binary:',
      '',
      '```sh',
      'tendril skill show             # Full live quick-reference (zero doc drift across binary upgrades)',
      'tendril skill show api         # Self-documenting API CLI (list | describe | call)',
      'tendril skill show os          # Programmatic Desktop terminal capture | send | wait',
      'tendril skill show hub         # Project Hub sessions, tools, worktrees, plans & asks',
      'tendril skill show tools       # Self-building repo tools (new | docs | apply)',
      '```',
      '',
      'Core habits:',
      '- Always pick a descriptive, distinct `--handle <name>` (never `agent` or `default`).',
      '- Use `tendril api list --page <slug>` and `tendril api describe <name>` instead of guessing payloads.',
      '- Check `tendril attention` to triage blocked agents, pending approvals, unread mentions, and orphan worktrees.',
      '',
    ].join('\n');
  }
  return [
    '---',
    'name: tendriller',
    'description: Build and operate local-first Tendriller pages, Project Hubs, Session dashboards, Wasm OS Desktops, and E2EE tunnels via the tendril CLI.',
    '---',
    MANAGED_SKILL_MARKER,
    '# Tendriller',
    '',
    'This skill is dynamically backed by the installed `tendril` binary so upgrades immediately refresh instructions.',
    'Before issuing Tendriller commands in a new task, run:',
    '',
    '```sh',
    'tendril skill show',
    '```',
    '',
    'Focused topics: `tendril skill show api | os | hub | session | attention | config | qr | tools`.',
    '',
    'Essential workflow:',
    '1. One-off questions need no page. For multi-step work, join the repo Project Hub (`tendril hub join --handle <distinct-name>`) or start a companion page (`tendril session start --handle <distinct-name>`).',
    '2. Discover live page capabilities with `tendril api list --page <slug>` and `tendril api describe <name>`.',
    '3. Check `tendril attention` for blocked agents, pending approvals, unread messages, and orphan worktrees.',
    '4. Always close cleanly with `tendril hub end --handle <name>` or `tendril session end --summary "..."`.',
    '',
  ].join('\n');
}

function portableHookCmd(harness: 'claude' | 'codex' | 'antigravity', event: string): string {
  const flag = harness === 'claude' ? '' : ` --harness ${harness}`;
  return `command -v tendril >/dev/null 2>&1 || exit 0; tendril session hook${flag} ${event} || exit 0`;
}

function expectedHooksConfig(harness: 'claude' | 'codex' | 'antigravity'): { hooks?: HookMap; 'tendriller-session'?: Record<string, unknown> } {
  if (harness === 'antigravity') {
    return {
      'tendriller-session': {
        SessionStart: [{ type: 'command', command: portableHookCmd('antigravity', 'session-start'), timeout: 30 }],
        PreInvocation: [{ type: 'command', command: portableHookCmd('antigravity', 'pre-invocation'), timeout: 10 }],
        Stop: [{ type: 'command', command: portableHookCmd('antigravity', 'stop'), timeout: 10 }],
      },
    };
  }
  const entry = (event: string, timeout: number, matcher?: string): HookEntry[] => [{
    ...(matcher ? { matcher } : {}),
    hooks: [{ type: 'command', command: portableHookCmd(harness, event), timeout }],
  }];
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

const isTendrilHookEntry = (entry: HookEntry | null | undefined): boolean => {
  const items = Array.isArray(entry?.hooks) ? entry.hooks : [entry];
  return items.some(h => typeof h?.command === 'string' && /\btendril(?:\.mjs)?["']?\s+.*session\s+hook\b/u.test(h.command));
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function inspectSkillFile(path: string, kind: 'skill-md' | 'cursor-mdc'): Promise<SkillStatusCode> {
  if (!existsSync(path)) return 'missing';
  try {
    const content = await readFile(path, 'utf8');
    if (!ANY_MANAGED_MARKER_RE.test(content)) return 'foreign';
    return content === renderManagedSkill(kind) ? 'current' : 'outdated';
  } catch {
    return 'foreign';
  }
}

async function inspectHooksFile(harness: HarnessSpec, path: string | null): Promise<HookStatusCode> {
  if (!harness.supportsHooks || !path) return 'unsupported';
  if (!existsSync(path)) return 'missing';
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    if (!isRecord(parsed)) return 'missing';
    if (harness.id === 'antigravity') {
      const current = parsed['tendriller-session'];
      if (!current) return 'missing';
      const expected = expectedHooksConfig('antigravity')['tendriller-session'];
      return JSON.stringify(current) === JSON.stringify(expected) ? 'current' : 'outdated';
    }
    const hooksObj = isRecord(parsed.hooks) ? (parsed.hooks as HookMap) : null;
    if (!hooksObj) return 'missing';
    const expected = expectedHooksConfig(harness.id as 'claude' | 'codex').hooks!;
    let foundAny = false;
    let allCurrent = true;
    for (const [ev, expEntries] of Object.entries(expected)) {
      const existing = Array.isArray(hooksObj[ev]) ? hooksObj[ev] : [];
      const mine = existing.filter(isTendrilHookEntry);
      if (mine.length > 0) foundAny = true;
      if (JSON.stringify(mine) !== JSON.stringify(expEntries)) allCurrent = false;
    }
    if (!foundAny) return 'missing';
    return allCurrent ? 'current' : 'outdated';
  } catch {
    return 'outdated';
  }
}

function combineStatus(skillStatus: SkillStatusCode, hooksStatus: HookStatusCode): SkillStatusCode {
  if (skillStatus === 'foreign') return 'foreign';
  if (skillStatus === 'missing') return hooksStatus === 'missing' || hooksStatus === 'unsupported' ? 'missing' : 'outdated';
  if (skillStatus === 'outdated') return 'outdated';
  if (hooksStatus === 'missing' || hooksStatus === 'outdated') return 'outdated';
  return 'current';
}

function resolveBaseDir(projectFlag: string | undefined, cwd: string, homeDir: string): { base: string; project: boolean } {
  if (projectFlag === undefined) return { base: homeDir, project: false };
  const targetDir = projectFlag === '.' || projectFlag === 'true' || projectFlag === ''
    ? (detectRepoRoot(cwd) ?? cwd)
    : resolve(cwd, projectFlag);
  return { base: targetDir, project: true };
}

function selectHarnesses(agentFlag: string | undefined, homeDir: string, env: NodeJS.ProcessEnv, project: boolean): HarnessSpec[] {
  if (agentFlag) {
    const names = agentFlag.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    if (names.includes('all')) return [...HARNESS_SPECS];
    const selected: HarnessSpec[] = [];
    for (const name of names) {
      const id = HARNESS_ALIASES[name];
      if (!id) throw fail('harness_unknown', `Unknown --agent "${name}". Use claude, codex, antigravity, opencode, pi, cursor, or all.`);
      const spec = SPEC_BY_ID.get(id)!;
      if (!selected.includes(spec)) selected.push(spec);
    }
    return selected;
  }
  const detected = HARNESS_SPECS.filter(s => detectHarness(s, homeDir, env));
  if (detected.length > 0) return detected;
  return project ? [SPEC_BY_ID.get('claude')!, SPEC_BY_ID.get('codex')!, SPEC_BY_ID.get('antigravity')!] : [SPEC_BY_ID.get('claude')!];
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, content, 'utf8');
  await rename(tmp, filePath);
}

async function installHooksForHarness(harness: HarnessSpec, path: string): Promise<'created' | 'updated' | 'unchanged'> {
  let existing: Record<string, unknown> = {};
  const existed = existsSync(path);
  if (existed) {
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
      if (!isRecord(parsed)) throw new Error('Expected JSON object');
      existing = parsed;
    } catch {
      throw fail('hook_config_invalid', `${path} is not valid JSON; fix it before installing hooks.`, 1);
    }
  }
  let next: Record<string, unknown>;
  if (harness.id === 'antigravity') {
    const incoming = expectedHooksConfig('antigravity');
    if (JSON.stringify(existing['tendriller-session']) === JSON.stringify(incoming['tendriller-session'])) {
      return 'unchanged';
    }
    next = { ...existing, ...incoming };
  } else {
    const incoming = expectedHooksConfig(harness.id as 'claude' | 'codex').hooks!;
    const prevHooks: HookMap = isRecord(existing.hooks) ? { ...(existing.hooks as HookMap) } : {};
    const merged: HookMap = { ...prevHooks };
    for (const [ev, entries] of Object.entries(incoming)) {
      const preserved = Array.isArray(merged[ev]) ? merged[ev]!.filter(e => !isTendrilHookEntry(e)) : [];
      merged[ev] = [...preserved, ...entries];
    }
    if (existed && JSON.stringify(prevHooks) === JSON.stringify(merged)) return 'unchanged';
    next = { ...existing, hooks: merged };
  }
  await atomicWrite(path, JSON.stringify(next, null, 2) + '\n');
  return existed ? 'updated' : 'created';
}

async function removeHooksForHarness(harness: HarnessSpec, path: string, dryRun: boolean): Promise<'removed' | 'absent'> {
  if (!existsSync(path)) return 'absent';
  let existing: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    if (!isRecord(parsed)) return 'absent';
    existing = parsed;
  } catch {
    return 'absent';
  }
  if (harness.id === 'antigravity') {
    if (!Object.hasOwn(existing, 'tendriller-session')) return 'absent';
    if (!dryRun) {
      const next: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(existing)) {
        if (k !== 'tendriller-session') next[k] = v;
      }
      await atomicWrite(path, JSON.stringify(next, null, 2) + '\n');
    }
    return 'removed';
  }
  if (!isRecord(existing.hooks)) return 'absent';
  const prevHooks = existing.hooks as HookMap;
  const nextHooks: HookMap = {};
  let changed = false;
  for (const [ev, entries] of Object.entries(prevHooks)) {
    if (!Array.isArray(entries)) {
      nextHooks[ev] = entries;
      continue;
    }
    const kept = entries.filter(e => !isTendrilHookEntry(e));
    if (kept.length !== entries.length) changed = true;
    if (kept.length > 0) nextHooks[ev] = kept;
  }
  if (!changed) return 'absent';
  if (!dryRun) {
    const next: Record<string, unknown> = { ...existing };
    if (Object.keys(nextHooks).length > 0) next.hooks = nextHooks;
    else delete next.hooks;
    await atomicWrite(path, JSON.stringify(next, null, 2) + '\n');
  }
  return 'removed';
}

export async function getSkillStatuses(flags: Flags, options: SkillManagerOptions = {}): Promise<{ scope: 'project' | 'user'; base: string; harnesses: HarnessStatus[] }> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const { base, project } = resolveBaseDir(flags.project, cwd, homeDir);

  const harnesses: HarnessStatus[] = [];
  for (const spec of HARNESS_SPECS) {
    const skillPath = spec.skillPath(base, project);
    const hooksPath = spec.hooksPath(base, project);
    const [skillStatus, hooksStatus] = await Promise.all([
      inspectSkillFile(skillPath, spec.kind),
      inspectHooksFile(spec, hooksPath),
    ]);
    harnesses.push({
      id: spec.id,
      label: spec.label,
      detected: detectHarness(spec, homeDir, env),
      status: combineStatus(skillStatus, hooksStatus),
      skillStatus,
      hooksStatus,
      skillPath,
      hooksPath,
    });
  }
  return { scope: project ? 'project' : 'user', base, harnesses };
}

export function renderSkillGuide(topic?: string): string {
  const norm = (topic ?? 'all').trim().toLowerCase();
  const sections: Readonly<Record<string, string>> = {
    overview: [
      '# Tendriller Agent Quick-Reference (live from `tendril` CLI)',
      '',
      'Rules:',
      '- Never use generic handles (`agent`, `default`). Choose a descriptive `--handle <name>` (e.g. `review-pilot`, `auth-fix`).',
      '- One-off questions get no page. For multi-step work, join the Project Hub (`tendril hub join`) or start a companion page (`tendril session start`).',
      '- Always close sessions cleanly (`tendril hub end` / `tendril session end`).',
    ].join('\n'),
    api: [
      '## Self-Documenting API CLI (`tendril api`)',
      '```sh',
      'tendril api list                                   # List built-in page tools',
      'tendril api list --page <slug> --access read       # Include live declared commands, queries & topics',
      'tendril api describe <name> [--page <slug>]        # Print JSON Schema + concrete valid example',
      'tendril api call <name> \'{"sql":"SELECT 1"}\' --page <slug>',
      'tendril api call <name> @payload.json --page <slug> --preview',
      'echo \'{"sql":"SELECT 1"}\' | tendril api call query_sql - --page <slug>',
      '```',
    ].join('\n'),
    os: [
      '## Programmatic Desktop Terminal Control (`tendril os`)',
      '```sh',
      'tendril os desktop --page <slug>                   # Inspect open windows, packages & recent logs',
      'tendril os capture <window-or-pid> [--lines 80] [--ansi] [--json] --page <slug>',
      'tendril os send <window-or-pid> "pytest -q" --enter [--ctrl-c] --page <slug>',
      'tendril os wait <window-or-pid> --until exit|blocked|done|error|idle|any-attention [--pattern RE] [--timeout 120] --page <slug>',
      '```',
    ].join('\n'),
    hub: [
      '## Project Command Center (`tendril hub`)',
      '```sh',
      'tendril hub init --local --handle <name> [--qr]    # Create shared hub (git-excluded pointer)',
      'tendril hub join --handle <name> --title "..." [--qr]',
      'tendril hub status "..." --phase working|blocked|waiting|done [--progress 0.5]',
      'tendril hub ask "Deploy?" --pick \'[{"id":"stage","title":"Staging"},{"id":"prod","title":"Prod"}]\' [--multiple]',
      'tendril hub ask "Tag?" --input --placeholder "v1.0.0" --default "v1.0.0"',
      'tendril hub say --handle <name> --room <ch> "Markdown with [Plan](#/plans/slug) & [Tool](#/tools/id)"',
      'tendril hub worktrees sync | plan publish PLAN.md | wait --handle <name> | end --handle <name>',
      '```',
    ].join('\n'),
    tools: [
      '## Self-Building Repo Tools (`tendril hub tool`)',
      '```sh',
      'tendril hub tool new <id> --title "Title" [--kind interactive|preview|dashboard] [--with-reducer] [--with-actions]',
      'tendril hub tool docs [id] [--json]                # List repo tools or print README + manifest + actions',
      'tendril hub tool apply [id] [--with-preview]       # Pre-flight validate manifest & ESM syntax, then sync',
      '```',
    ].join('\n'),
    session: [
      '## Session Companion Pages (`tendril session`)',
      '```sh',
      'tendril session start --handle <name> --title "..." [--template session] [--qr]',
      'tendril session status "..." --phase working|waiting|blocked|done [--progress 0..1]',
      'tendril session todo set \'["Step 1","Step 2"]\' | todo start t1 | todo done t1',
      'tendril session ask "Which checks?" --pick "unit,e2e,lint" --multiple',
      'tendril session ask "Release tag?" --input --placeholder "v0.4.0" --default "v0.4.0"',
      'tendril session approval "Push to production?" | wait | reply --to <id> "..." | end --summary "..."',
      '```',
    ].join('\n'),
    attention: [
      '## Priority Attention Inbox (`tendril attention`)',
      '```sh',
      'tendril attention [--json]                         # Blocked agents, pending approvals/asks, unread chat, orphan worktrees',
      '```',
    ].join('\n'),
    config: [
      '## Hierarchical Config Cascade (`tendril config`)',
      'Scopes: `builtin -> user -> workspace -> repo -> local (.git/info/exclude) -> env (TENDRIL_*)`',
      '```sh',
      'tendril config show [key] [--json]',
      'tendril config set oscStatus false --scope local',
      'tendril config set qrOnStart true --scope user',
      'tendril config set defaultTemplate code-review --scope repo',
      'tendril config set oscStatus --disable --scope local',
      'tendril config unset oscStatus --scope local',
      '```',
    ].join('\n'),
    qr: [
      '## Mobile Handoff QR Codes (`tendril qr`) & OSC 7501',
      '```sh',
      'tendril qr <url-or-slug> [--invert] [--json]       # Crisp zero-dependency Unicode QR code',
      '```',
      'Add `--qr` to `session start`, `hub init`, `hub join`, `page invite`, or `tunnel start` (or enable `config.qrOnStart`).',
      'Host terminal status (`OSC 7501`) is emitted automatically on TTYs; disable via `TENDRIL_OSC_STATUS=0` or `tendril config set oscStatus false`.',
    ].join('\n'),
  };

  if (norm === 'all') {
    return [
      sections.overview,
      sections.api,
      sections.os,
      sections.hub,
      sections.tools,
      sections.session,
      sections.attention,
      sections.config,
      sections.qr,
    ].join('\n\n');
  }
  const found = sections[norm];
  if (!found) {
    throw fail('skill_topic_unknown', `Unknown topic "${topic}". Available topics: ${Object.keys(sections).filter(k => k !== 'overview').join(', ')}, all.`);
  }
  return found;
}

function formatStatusTable(info: { scope: string; base: string; harnesses: readonly HarnessStatus[] }): string {
  const lines = [
    `Tendriller Skill & Hook Status (${info.scope} scope: ${info.base})`,
    '',
    `${'HARNESS'.padEnd(14)}  ${'DETECTED'.padEnd(8)}  ${'STATUS'.padEnd(11)}  ${'SKILL'.padEnd(10)}  ${'HOOKS'.padEnd(11)}  PATH`,
    `${'-'.repeat(14)}  ${'-'.repeat(8)}  ${'-'.repeat(11)}  ${'-'.repeat(10)}  ${'-'.repeat(11)}  ${'-'.repeat(36)}`,
  ];
  for (const h of info.harnesses) {
    lines.push(
      `${h.label.padEnd(14)}  ${(h.detected ? 'yes' : 'no').padEnd(8)}  ${h.status.padEnd(11)}  ${h.skillStatus.padEnd(10)}  ${h.hooksStatus.padEnd(11)}  ${h.skillPath}`,
    );
  }
  return lines.join('\n');
}

/** Top-level `tendril skill setup | status | remove | show` command handler. */
export async function skillCommand(
  args: string[],
  flags: Flags,
  options: SkillManagerOptions = {},
): Promise<{ data: unknown; text?: string }> {
  const [sub = 'status', topicArg] = args;
  const cwd = resolve(options.cwd ?? process.cwd());
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;

  if (sub === 'show' || sub === 'guide' || sub === 'docs') {
    const guide = renderSkillGuide(topicArg);
    return { data: { topic: topicArg ?? 'all', guide }, text: guide };
  }

  if (sub === 'status') {
    const info = await getSkillStatuses(flags, { cwd, homeDir, env });
    return { data: info, text: formatStatusTable(info) };
  }

  if (sub === 'setup' || sub === 'install') {
    const { base, project } = resolveBaseDir(flags.project, cwd, homeDir);
    const targets = selectHarnesses(flags.agent ?? flags.harness, homeDir, env, project);
    const force = Boolean(flags.force);
    const dryRun = Boolean(flags['dry-run']);
    const skipHooks = Boolean(flags['no-hooks']);
    const hooksOnly = Boolean(flags['hooks-only']);
    const writtenSkillPaths = new Set<string>();
    const results: {
      harness: HarnessId;
      label: string;
      skillPath: string;
      skillAction: 'created' | 'updated' | 'unchanged' | 'skipped_foreign' | 'skipped';
      hooksPath: string | null;
      hooksAction: 'created' | 'updated' | 'unchanged' | 'unsupported' | 'skipped';
    }[] = [];

    for (const spec of targets) {
      const skillPath = spec.skillPath(base, project);
      const hooksPath = spec.hooksPath(base, project);

      let skillAction: 'created' | 'updated' | 'unchanged' | 'skipped_foreign' | 'skipped' = 'skipped';
      if (!hooksOnly) {
        if (writtenSkillPaths.has(skillPath)) {
          skillAction = 'unchanged';
        } else {
          const currentStatus = await inspectSkillFile(skillPath, spec.kind);
          if (currentStatus === 'foreign' && !force) {
            skillAction = 'skipped_foreign';
          } else if (currentStatus === 'current') {
            skillAction = 'unchanged';
            writtenSkillPaths.add(skillPath);
          } else {
            if (!dryRun) await atomicWrite(skillPath, renderManagedSkill(spec.kind));
            skillAction = currentStatus === 'missing' ? 'created' : 'updated';
            writtenSkillPaths.add(skillPath);
          }
        }
      }

      let hooksAction: 'created' | 'updated' | 'unchanged' | 'unsupported' | 'skipped' = 'skipped';
      if (!skipHooks) {
        if (!spec.supportsHooks || !hooksPath) {
          hooksAction = 'unsupported';
        } else if (dryRun) {
          const cur = await inspectHooksFile(spec, hooksPath);
          hooksAction = cur === 'current' ? 'unchanged' : (cur === 'missing' ? 'created' : 'updated');
        } else {
          hooksAction = await installHooksForHarness(spec, hooksPath);
        }
      }

      results.push({ harness: spec.id, label: spec.label, skillPath, skillAction, hooksPath, hooksAction });
    }

    const lines = [
      `${dryRun ? '[dry-run] ' : ''}Tendriller skill setup (${project ? 'project' : 'user'} scope: ${base}):`,
      ...results.map(r => `  - ${r.label}: skill=${r.skillAction} (${r.skillPath}), hooks=${r.hooksAction}${r.hooksPath ? ` (${r.hooksPath})` : ''}`),
    ];
    if (results.some(r => r.skillAction === 'skipped_foreign')) {
      lines.push('', 'Note: Existing unmanaged ("foreign") skill files were preserved. Pass --force to overwrite them.');
    }
    return { data: { scope: project ? 'project' : 'user', base, dryRun, results }, text: lines.join('\n') };
  }

  if (sub === 'remove' || sub === 'uninstall') {
    const { base, project } = resolveBaseDir(flags.project, cwd, homeDir);
    const allTargeting = !flags.agent && !flags.harness;
    const targets = allTargeting ? [...HARNESS_SPECS] : selectHarnesses(flags.agent ?? flags.harness, homeDir, env, project);
    const targetIds = new Set(targets.map(t => t.id));
    const dryRun = Boolean(flags['dry-run']);
    const removedSkillPaths = new Set<string>();
    const results: {
      harness: HarnessId;
      label: string;
      skillPath: string;
      skillAction: 'removed' | 'absent' | 'skipped_foreign' | 'shared_in_use';
      hooksPath: string | null;
      hooksAction: 'removed' | 'absent' | 'unsupported';
    }[] = [];

    for (const spec of targets) {
      const skillPath = spec.skillPath(base, project);
      const hooksPath = spec.hooksPath(base, project);

      let skillAction: 'removed' | 'absent' | 'skipped_foreign' | 'shared_in_use' = 'absent';
      if (removedSkillPaths.has(skillPath)) {
        skillAction = 'removed';
      } else {
        // Check if another detected, non-targeted harness shares this exact skillPath (e.g. ~/.agents/skills/tendriller/SKILL.md).
        const sharedByOther = !allTargeting && HARNESS_SPECS.some(
          other => !targetIds.has(other.id) && other.skillPath(base, project) === skillPath && detectHarness(other, homeDir, env),
        );
        const cur = await inspectSkillFile(skillPath, spec.kind);
        if (cur === 'missing') {
          skillAction = 'absent';
        } else if (cur === 'foreign') {
          skillAction = 'skipped_foreign';
        } else if (sharedByOther) {
          skillAction = 'shared_in_use';
        } else {
          if (!dryRun) await rm(skillPath, { force: true });
          removedSkillPaths.add(skillPath);
          skillAction = 'removed';
        }
      }

      let hooksAction: 'removed' | 'absent' | 'unsupported' = 'unsupported';
      if (spec.supportsHooks && hooksPath) {
        hooksAction = await removeHooksForHarness(spec, hooksPath, dryRun);
      }
      results.push({ harness: spec.id, label: spec.label, skillPath, skillAction, hooksPath, hooksAction });
    }

    const lines = [
      `${dryRun ? '[dry-run] ' : ''}Tendriller skill remove (${project ? 'project' : 'user'} scope: ${base}):`,
      ...results.map(r => `  - ${r.label}: skill=${r.skillAction}, hooks=${r.hooksAction}`),
    ];
    return { data: { scope: project ? 'project' : 'user', base, dryRun, results }, text: lines.join('\n') };
  }

  throw fail('skill_action_unknown', 'Use: tendril skill setup [--agent ...] [--project] [--force] [--dry-run] | status [--project] | remove [--agent ...] [--project] [--dry-run] | show [topic]');
}
