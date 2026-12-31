// Hierarchical configuration cascade (`tendril config show | set | unset`)
// Inspired by Pi Roam's Places & Things cascade:
//   builtin -> user (~/.config/tendriller/config.json)
//           -> workspace (<ws>/.tendriller/config.json)
//           -> repo (<repo>/.tendriller/config.json)
//           -> local (<repo>/.tendriller/config.local.json, auto git-excluded)
//           -> env (TENDRIL_*)
//
// Explicit `null` (or `--disable`) at any layer disables the setting at that scope
// with full provenance in `tendril config show`.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Flags } from './args.ts';
import { detectRepoRoot } from './page-publish.ts';
import { findSessionWorkspace, findWorkspace } from './workspace.ts';

export type ConfigScope = 'builtin' | 'user' | 'workspace' | 'repo' | 'local' | 'env';
export type WritableConfigScope = 'user' | 'workspace' | 'repo' | 'local';

export type ConfigKeyType = 'boolean' | 'string' | 'number' | 'string[]';

export interface ConfigKeySpec<T = unknown> {
  readonly key: ConfigKey;
  readonly type: ConfigKeyType;
  readonly defaultValue: T;
  readonly envVar: string;
  readonly description: string;
  readonly enumValues?: readonly string[];
  readonly min?: number;
  readonly max?: number;
}

export interface EffectiveConfig {
  oscStatus: boolean | null;
  qrOnStart: boolean | null;
  defaultTemplate: string | null;
  defaultHarness: string | null;
  defaultAccess: string | null;
  idleGraceSeconds: number | null;
  autoJoinHub: boolean | null;
  resumeTrustedPrograms: string[] | null;
}

export type ConfigKey = keyof EffectiveConfig;

export interface ConfigLayerValue {
  readonly scope: ConfigScope;
  readonly path: string | null;
  readonly raw: unknown;
}

export interface ConfigEntry<T = unknown> {
  readonly key: string;
  readonly value: T | null;
  readonly source: ConfigScope;
  readonly overriddenFrom: ConfigScope | null;
  readonly disabled: boolean;
  readonly description: string;
  readonly envVar: string;
  readonly layers: readonly ConfigLayerValue[];
}

export interface ConfigCascadeSnapshot {
  readonly entries: readonly ConfigEntry[];
  readonly effective: EffectiveConfig & Record<string, unknown>;
  readonly files: Readonly<Record<WritableConfigScope, { readonly path: string | null; readonly exists: boolean }>>;
}

export interface ConfigResolveOptions {
  cwd?: string;
  workspaceDir?: string | null;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

const fail = (code: string, message: string, exit = 64): Error & { code: string; exit: number } =>
  Object.assign(new Error(message), { code, exit });

export const CONFIG_SPECS: readonly ConfigKeySpec[] = Object.freeze([
  {
    key: 'oscStatus',
    type: 'boolean',
    defaultValue: true,
    envVar: 'TENDRIL_OSC_STATUS',
    description: 'Emit OSC 7501 Program Status sequences to host TTY terminals (Rex, Ghostty, Chronolog Desktop).',
  },
  {
    key: 'qrOnStart',
    type: 'boolean',
    defaultValue: false,
    envVar: 'TENDRIL_QR_ON_START',
    description: 'Automatically render a terminal QR code on session start, hub init/join, page invite, and tunnel start.',
  },
  {
    key: 'defaultTemplate',
    type: 'string',
    defaultValue: 'session',
    envVar: 'TENDRIL_DEFAULT_TEMPLATE',
    description: 'Default companion page template for `tendril session start`.',
  },
  {
    key: 'defaultHarness',
    type: 'string',
    defaultValue: 'auto',
    envVar: 'TENDRIL_DEFAULT_HARNESS',
    description: 'Default coding agent harness (`auto`, `claude`, `codex`, `antigravity`, `opencode`, `pi`, `cursor`).',
    enumValues: ['auto', 'claude', 'codex', 'antigravity', 'opencode', 'pi', 'cursor'],
  },
  {
    key: 'defaultAccess',
    type: 'string',
    defaultValue: 'private',
    envVar: 'TENDRIL_DEFAULT_ACCESS',
    description: 'Default access mode for new pages (`private`, `read`, `write`, `write-anonymous`).',
    enumValues: ['private', 'read', 'write', 'write-anonymous'],
  },
  {
    key: 'idleGraceSeconds',
    type: 'number',
    defaultValue: 120,
    envVar: 'TENDRIL_IDLE_GRACE_SECONDS',
    description: 'Seconds the on-demand agent daemon waits before exiting after all session leases clear.',
    min: 0,
    max: 86_400,
  },
  {
    key: 'autoJoinHub',
    type: 'boolean',
    defaultValue: false,
    envVar: 'TENDRIL_AUTO_JOIN_HUB',
    description: 'Prefer joining a configured repo Project Hub automatically when starting work.',
  },
  {
    key: 'resumeTrustedPrograms',
    type: 'string[]',
    defaultValue: [] as string[],
    envVar: 'TENDRIL_RESUME_TRUSTED_PROGRAMS',
    description: 'Program names trusted for opt-in OSC 7577 resume prompts.',
  },
]);

const SPEC_BY_KEY = new Map<string, ConfigKeySpec>(CONFIG_SPECS.map(spec => [spec.key, spec]));
const WRITABLE_SCOPES = new Set<WritableConfigScope>(['user', 'workspace', 'repo', 'local']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function findGitRootSync(cwd: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out) return out;
  } catch { /* not a git repo */ }
  return detectRepoRoot(cwd);
}

export function userConfigPath(env: NodeJS.ProcessEnv = process.env, homeDir = homedir()): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const base = xdg ? resolve(xdg) : join(homeDir, '.config');
  return join(base, 'tendriller', 'config.json');
}

export function configPaths(options: ConfigResolveOptions = {}): Readonly<Record<WritableConfigScope, string | null>> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const wsRoot = options.workspaceDir !== undefined
    ? (options.workspaceDir ? resolve(options.workspaceDir) : null)
    : (env.TENDRIL_WORKSPACE ? resolve(env.TENDRIL_WORKSPACE) : (findWorkspace({ cwd }) ?? findSessionWorkspace({ cwd, env })));
  const repoRoot = findGitRootSync(cwd);
  return {
    user: userConfigPath(env, homeDir),
    workspace: wsRoot ? join(wsRoot, '.tendriller', 'config.json') : null,
    repo: repoRoot ? join(repoRoot, '.tendriller', 'config.json') : null,
    local: repoRoot ? join(repoRoot, '.tendriller', 'config.local.json') : null,
  };
}

function readJsonLayerSync(path: string | null): Record<string, unknown> {
  if (!path || !existsSync(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return isRecord(raw) ? raw : {};
  } catch {
    return {};
  }
}

function parseBoolString(raw: string): boolean | null {
  const lower = raw.trim().toLowerCase();
  if (lower === '1' || lower === 'true' || lower === 'yes' || lower === 'on') return true;
  if (lower === '0' || lower === 'false' || lower === 'no' || lower === 'off') return false;
  return null;
}

export function coerceConfigValue(key: string, raw: unknown, { allowNull = true }: { allowNull?: boolean } = {}): unknown {
  if (raw === null || (typeof raw === 'string' && raw.trim().toLowerCase() === 'null')) {
    if (allowNull) return null;
    throw fail('config_value_invalid', `Config key "${key}" cannot be null.`);
  }
  const spec = SPEC_BY_KEY.get(key);
  if (!spec) {
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed === 'true') return true;
      if (trimmed === 'false') return false;
      if (/^-?\d+(?:\.\d+)?$/u.test(trimmed)) {
        const n = Number(trimmed);
        if (Number.isFinite(n)) return n;
      }
      if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
        try { return JSON.parse(trimmed) as unknown; } catch { /* treat as plain string */ }
      }
    }
    return raw;
  }
  if (spec.type === 'boolean') {
    if (typeof raw === 'boolean') return raw;
    if (typeof raw === 'string') {
      const parsed = parseBoolString(raw);
      if (parsed !== null) return parsed;
    }
    throw fail('config_value_invalid', `${key} must be a boolean (true or false).`);
  }
  if (spec.type === 'number') {
    const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isFinite(n)) throw fail('config_value_invalid', `${key} must be a finite number.`);
    if (spec.min !== undefined && n < spec.min) throw fail('config_value_invalid', `${key} must be >= ${spec.min}.`);
    if (spec.max !== undefined && n > spec.max) throw fail('config_value_invalid', `${key} must be <= ${spec.max}.`);
    return n;
  }
  if (spec.type === 'string') {
    const s = String(raw).trim();
    if (!s) throw fail('config_value_invalid', `${key} must be a non-empty string (use --disable or null to disable).`);
    if (spec.enumValues && !spec.enumValues.includes(s)) {
      throw fail('config_value_invalid', `${key} must be one of: ${spec.enumValues.join(', ')}.`);
    }
    return s;
  }
  if (spec.type === 'string[]') {
    if (Array.isArray(raw)) {
      return raw.map(item => String(item).trim()).filter(Boolean);
    }
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) return [];
      if (trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (Array.isArray(parsed)) return parsed.map(item => String(item).trim()).filter(Boolean);
        } catch {
          throw fail('config_value_invalid', `${key} must be a JSON array of strings or comma-separated list.`);
        }
      }
      return trimmed.split(',').map(item => item.trim()).filter(Boolean);
    }
    throw fail('config_value_invalid', `${key} must be an array of strings or comma-separated list.`);
  }
  return raw;
}

function readEnvOverride(spec: ConfigKeySpec, env: NodeJS.ProcessEnv): { present: boolean; value: unknown } {
  const raw = env[spec.envVar];
  if (raw === undefined || raw === '') return { present: false, value: undefined };
  try {
    return { present: true, value: coerceConfigValue(spec.key, raw) };
  } catch {
    return { present: false, value: undefined };
  }
}

/** Resolve all built-in + custom keys across the full cascade with provenance. */
export function resolveConfigCascade(options: ConfigResolveOptions = {}): ConfigCascadeSnapshot {
  const env = options.env ?? process.env;
  const paths = configPaths(options);
  const layers: { scope: WritableConfigScope; path: string | null; data: Record<string, unknown> }[] = [
    { scope: 'user', path: paths.user, data: readJsonLayerSync(paths.user) },
    { scope: 'workspace', path: paths.workspace, data: readJsonLayerSync(paths.workspace) },
    { scope: 'repo', path: paths.repo, data: readJsonLayerSync(paths.repo) },
    { scope: 'local', path: paths.local, data: readJsonLayerSync(paths.local) },
  ];

  const keyOrder: string[] = CONFIG_SPECS.map(s => s.key);
  for (const layer of layers) {
    for (const k of Object.keys(layer.data).sort()) {
      if (!keyOrder.includes(k)) keyOrder.push(k);
    }
  }

  const entries: ConfigEntry[] = [];
  const effective: Record<string, unknown> = {};

  for (const key of keyOrder) {
    const spec = SPEC_BY_KEY.get(key);
    const seenLayers: ConfigLayerValue[] = [];
    let currentValue: unknown = spec ? spec.defaultValue : null;
    let currentSource: ConfigScope = 'builtin';
    let overriddenFrom: ConfigScope | null = null;

    if (spec) {
      seenLayers.push({ scope: 'builtin', path: null, raw: spec.defaultValue });
    }

    for (const layer of layers) {
      if (!Object.hasOwn(layer.data, key)) continue;
      const raw = layer.data[key];
      let coerced: unknown;
      try {
        coerced = coerceConfigValue(key, raw);
      } catch {
        continue;
      }
      seenLayers.push({ scope: layer.scope, path: layer.path, raw: coerced });
      if (seenLayers.length > 1) overriddenFrom = currentSource;
      currentValue = coerced;
      currentSource = layer.scope;
    }

    if (spec) {
      const envHit = readEnvOverride(spec, env);
      if (envHit.present) {
        seenLayers.push({ scope: 'env', path: spec.envVar, raw: envHit.value });
        overriddenFrom = currentSource;
        currentValue = envHit.value;
        currentSource = 'env';
      }
    }

    const disabled = currentValue === null;
    effective[key] = currentValue;
    entries.push({
      key,
      value: currentValue,
      source: currentSource,
      overriddenFrom,
      disabled,
      description: spec?.description ?? 'Custom configuration key.',
      envVar: spec?.envVar ?? `TENDRIL_${key.replace(/[A-Z]/gu, m => `_${m}`).toUpperCase()}`,
      layers: seenLayers,
    });
  }

  return {
    entries,
    effective: effective as EffectiveConfig & Record<string, unknown>,
    files: {
      user: { path: paths.user, exists: Boolean(paths.user && existsSync(paths.user)) },
      workspace: { path: paths.workspace, exists: Boolean(paths.workspace && existsSync(paths.workspace)) },
      repo: { path: paths.repo, exists: Boolean(paths.repo && existsSync(paths.repo)) },
      local: { path: paths.local, exists: Boolean(paths.local && existsSync(paths.local)) },
    },
  };
}

/** Fast synchronous read of the effective config values for CLI subsystems (OSC 7501, QR, defaults). */
export function readEffectiveConfigSync(options: ConfigResolveOptions = {}): EffectiveConfig {
  return resolveConfigCascade(options).effective;
}

async function ensureLocalConfigGitExclude(repoDir: string): Promise<boolean> {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: repoDir,
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!commonDir) return false;
    const excludePath = join(resolve(repoDir, commonDir), 'info', 'exclude');
    await mkdir(dirname(excludePath), { recursive: true });
    const existing = existsSync(excludePath) ? await readFile(excludePath, 'utf8') : '';
    const lines = new Set(existing.split(/\r?\n/u).map(l => l.trim()));
    const patterns = ['.tendriller/config.local.json', '.tendriller/config.local.json.*.tmp'];
    const missing = patterns.filter(p => !lines.has(p));
    if (missing.length) {
      const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
      await appendFile(excludePath, `${prefix}${missing.join('\n')}\n`, 'utf8');
    }
    return true;
  } catch {
    return false;
  }
}

function resolveScopeTarget(scopeArg: string | undefined, options: ConfigResolveOptions): { scope: WritableConfigScope; path: string; repoDir: string | null } {
  const scope = (scopeArg ?? 'user').trim().toLowerCase() as WritableConfigScope;
  if (!WRITABLE_SCOPES.has(scope)) {
    throw fail('config_scope_invalid', `Unknown --scope "${scopeArg}". Use user, workspace, repo, or local.`);
  }
  const paths = configPaths(options);
  const path = paths[scope];
  if (!path) {
    if (scope === 'workspace') throw fail('config_scope_unavailable', 'No Tendriller workspace found for --scope workspace. Pass --workspace DIR or use --scope user|repo|local.');
    throw fail('config_scope_unavailable', `No repository root found for --scope ${scope}. Run inside a Git repository or use --scope user.`);
  }
  const repoDir = scope === 'local' || scope === 'repo' ? dirname(dirname(path)) : null;
  return { scope, path, repoDir };
}

async function writeConfigLayer(path: string, data: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  await rename(tmp, path);
}

export async function setConfigValue(
  key: string,
  rawValue: unknown,
  { scope: scopeArg, disable = false, ...options }: ConfigResolveOptions & { scope?: string; disable?: boolean } = {},
) {
  const cleanKey = key.trim();
  if (!/^[A-Za-z][A-Za-z0-9._-]{0,63}$/u.test(cleanKey)) {
    throw fail('config_key_invalid', `Invalid config key "${key}".`);
  }
  const value = disable ? null : coerceConfigValue(cleanKey, rawValue);
  const target = resolveScopeTarget(scopeArg, options);
  let gitExcluded: boolean | undefined;
  if (target.scope === 'local' && target.repoDir) {
    gitExcluded = await ensureLocalConfigGitExclude(target.repoDir);
  }
  let existing: Record<string, unknown> = {};
  if (existsSync(target.path)) {
    try {
      const parsed = JSON.parse(await readFile(target.path, 'utf8')) as unknown;
      if (isRecord(parsed)) existing = parsed;
    } catch {
      throw fail('config_file_invalid', `${target.path} is not valid JSON.`);
    }
  }
  const next = { ...existing, [cleanKey]: value };
  await writeConfigLayer(target.path, next);
  const updated = resolveConfigCascade(options).entries.find(e => e.key === cleanKey) ?? null;
  return {
    ok: true,
    action: disable || value === null ? 'disabled' : 'set',
    key: cleanKey,
    value,
    scope: target.scope,
    path: target.path,
    ...(gitExcluded !== undefined ? { gitExcluded } : {}),
    effective: updated,
  };
}

export async function unsetConfigValue(
  key: string,
  { scope: scopeArg, ...options }: ConfigResolveOptions & { scope?: string } = {},
) {
  const cleanKey = key.trim();
  const target = resolveScopeTarget(scopeArg, options);
  if (!existsSync(target.path)) {
    return {
      ok: true,
      action: 'unchanged',
      key: cleanKey,
      scope: target.scope,
      path: target.path,
      effective: resolveConfigCascade(options).entries.find(e => e.key === cleanKey) ?? null,
    };
  }
  let existing: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await readFile(target.path, 'utf8')) as unknown;
    if (!isRecord(parsed)) throw new Error('Expected JSON object');
    existing = parsed;
  } catch {
    throw fail('config_file_invalid', `${target.path} is not valid JSON.`);
  }
  const existed = Object.hasOwn(existing, cleanKey);
  if (existed) {
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(existing)) {
      if (k !== cleanKey) next[k] = v;
    }
    await writeConfigLayer(target.path, next);
  }
  return {
    ok: true,
    action: existed ? 'unset' : 'unchanged',
    key: cleanKey,
    scope: target.scope,
    path: target.path,
    effective: resolveConfigCascade(options).entries.find(e => e.key === cleanKey) ?? null,
  };
}

export function formatConfigShowText(snapshot: ConfigCascadeSnapshot, filterKey?: string): string {
  const entries = filterKey ? snapshot.entries.filter(e => e.key === filterKey) : snapshot.entries;
  if (filterKey && entries.length === 0) {
    return `Unknown config key "${filterKey}". Run \`tendril config show\` to see all keys.`;
  }
  const keyWidth = Math.max(12, ...entries.map(e => e.key.length));
  const valWidth = Math.max(10, ...entries.map(e => (e.disabled ? '(disabled)' : JSON.stringify(e.value)).length));
  const lines: string[] = [
    `${'KEY'.padEnd(keyWidth)}  ${'VALUE'.padEnd(valWidth)}  PROVENANCE`,
    `${'-'.repeat(keyWidth)}  ${'-'.repeat(valWidth)}  ${'-'.repeat(28)}`,
  ];
  for (const entry of entries) {
    const valStr = entry.disabled ? '(disabled)' : JSON.stringify(entry.value);
    const prov = entry.overriddenFrom
      ? `${entry.source} (overrides ${entry.overriddenFrom})`
      : entry.source;
    lines.push(`${entry.key.padEnd(keyWidth)}  ${valStr.padEnd(valWidth)}  ${prov}`);
  }
  if (!filterKey) {
    lines.push('', 'Cascade layers (lowest -> highest):');
    for (const scope of ['user', 'workspace', 'repo', 'local'] as const) {
      const info = snapshot.files[scope];
      const marker = info.exists ? 'active' : 'absent';
      lines.push(`  ${scope.padEnd(10)} ${info.path ?? '(none)'}  [${marker}]`);
    }
    lines.push(`  ${'env'.padEnd(10)} TENDRIL_* environment variables`);
  }
  return lines.join('\n');
}

/** Top-level `tendril config show | set | unset` command handler. */
export async function configCommand(
  args: string[],
  flags: Flags,
  options: ConfigResolveOptions = {},
): Promise<{ data: unknown; text?: string }> {
  const [sub = 'show', key, ...rest] = args;
  if (sub === 'show' || sub === 'list' || sub === 'get') {
    const snapshot = resolveConfigCascade(options);
    if (key) {
      const entry = snapshot.entries.find(e => e.key === key);
      if (!entry) throw fail('config_key_unknown', `Unknown config key "${key}".`);
      return { data: entry, text: formatConfigShowText(snapshot, key) };
    }
    return { data: snapshot, text: formatConfigShowText(snapshot) };
  }
  if (sub === 'set') {
    if (!key) throw fail('config_key_required', 'Use: tendril config set <key> <value> [--scope user|workspace|repo|local] [--disable]');
    const disable = Boolean(flags.disable);
    const rawValue = disable ? null : (rest.length > 0 ? rest.join(' ') : flags.value);
    if (!disable && rawValue === undefined) {
      throw fail('config_value_required', `Supply a value for "${key}", or pass --disable to disable it at this scope.`);
    }
    const result = await setConfigValue(key, rawValue, { ...options, scope: flags.scope, disable });
    const summary = result.action === 'disabled'
      ? `Disabled ${result.key} in ${result.scope} (${result.path})`
      : `Set ${result.key} = ${JSON.stringify(result.value)} in ${result.scope} (${result.path})`;
    return { data: result, text: summary };
  }
  if (sub === 'unset' || sub === 'delete' || sub === 'remove') {
    if (!key) throw fail('config_key_required', 'Use: tendril config unset <key> [--scope user|workspace|repo|local]');
    const result = await unsetConfigValue(key, { ...options, scope: flags.scope });
    const summary = result.action === 'unset'
      ? `Unset ${result.key} in ${result.scope} (${result.path})`
      : `${result.key} was not set in ${result.scope} (${result.path})`;
    return { data: result, text: summary };
  }
  throw fail('config_action_unknown', 'Use: tendril config show [key] | set <key> <value> [--scope ...] [--disable] | unset <key> [--scope ...]');
}
