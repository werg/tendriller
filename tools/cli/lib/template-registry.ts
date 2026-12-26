// Page templates and template instances: volume production of pages from templates kept in
// the workspace repository.
//
//   templates/<name>/template.json   manifest: name, version, title, icon, params, page defaults,
//                                    optional `extends` (a manifest-only variant of another template)
//   templates/<name>/*.ts|*.mjs, index.html  page source (agent, setup, build, publish, ...)
//   pages/<slug>/instance.json       which template (name, version, digest) and params this page uses;
//                                    the page has no copied source, only its build output (dist/)
//
// An instance is built from its template's source on every build, so changing a template and
// running `tendril page sync-template` updates every page made from it (UI and topic programs).
// `tendril page eject` copies the source into pages/<slug>/ when one page must diverge.
import { parseJson, parseJsonObject } from '../../../contract/json.ts';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PublicBranding } from '@tendriller/core/sandbox-build';
import type { OpenLogPageOptions } from '@tendriller/core/log-page';
import { resolveEntryFile } from './page-config.ts';

export const TEMPLATE_FILE = 'template.json';
export const INSTANCE_FILE = 'instance.json';
export const PAGE_MANIFEST_FILE = 'tendril.json';
export const TEMPLATE_FORMAT = 'tendriller-template/v1';
export const INSTANCE_FORMAT = 'tendriller-page-instance/v1';
export const PAGE_MANIFEST_FORMAT = 'tendriller-page/v1';

/** One template param as `template.json` declares it. */
export interface ParamSpec {
  type: 'string' | 'number' | 'boolean' | 'list';
  default?: unknown;
  description?: string;
  required?: boolean;
  enum?: unknown[];
  maxLength?: number;
}

/** Resolved param values, by name. */
export type TemplateParams = Record<string, unknown>;

export interface PageDefaults {
  name?: string;
  icon?: string;
  themeColor?: string;
}

export type TemplateAccess = 'private' | 'read' | 'write' | 'write-anonymous';

export interface TemplatePreset {
  title?: string;
  description?: string;
  icon?: string;
  choose?: string[];
  page?: PageDefaults;
  params?: Record<string, unknown>;
  access?: TemplateAccess;
}

/** A validated `template.json`. */
export interface TemplateManifest {
  format: string;
  name: string;
  version: string;
  title: string;
  description: string;
  icon?: string;
  extends?: string;
  session?: boolean;
  choose?: string[];
  tags?: unknown;
  params?: Record<string, ParamSpec>;
  access?: TemplateAccess;
  page?: PageDefaults;
  presets?: Record<string, TemplatePreset>;
  groups?: unknown;
  upstream?: unknown;
}

/** A template resolved through `extends`: its manifest merged over its bases'. */
export interface ResolvedManifest extends TemplateManifest {
  params: Record<string, ParamSpec>;
  page: PageDefaults;
}

export type TemplateScope = 'repo' | 'workspace' | 'builtin';

export interface TemplateRoot {
  scope: TemplateScope;
  dir: string;
  repoRoot: string | null;
}

export type Template = Readonly<{
  name: string;
  version: string;
  scope: TemplateScope;
  repoRoot: string | null;
  chain: readonly string[];
  manifest: ResolvedManifest;
  directory: string;
  codeDirectory: string;
  codeName: string;
  digest: string;
}>;

/** The agent session a companion page belongs to. */
export interface InstanceSession {
  id: string;
  host?: string;
  cwd?: string;
  repo?: string;
  title?: string;
  startedAt?: string;
}

/** `pages/<slug>/instance.json` (and `origin.json`, a copy's record of its template). */
export interface PageInstance {
  format: string;
  template: string;
  templateVersion: string;
  templateDigest: string;
  runtime?: string;
  templateRepo?: string;
  params?: TemplateParams;
  session?: InstanceSession;
  createdAt?: string;
  syncedAt?: string;
  copiedAt?: string;
}

/** How a page's release is published (`"publication"` in `tendril.json`). */
export interface PublicationOptions {
  mode?: string;
  group?: string;
  branchGroups?: Record<string, string>;
  sharedDependencies?: unknown[];
  encryptedBlobs?: Record<string, string>;
  encryptedAssets?: string[];
  genericWorker?: boolean;
  publicAssets?: string[];
  publicBranding?: boolean | PublicBranding;
}

/** A page's `tendril.json`. */
export interface PageManifest {
  format?: string;
  name?: string;
  title?: string;
  entry?: string;
  html?: string;
  modules?: string[];
  copy?: string[];
  access?: TemplateAccess;
  worker?: string | { derive?: OpenLogPageOptions['derive']; [key: string]: unknown };
  publication?: string | PublicationOptions;
  sharedRuntime?: boolean;
  compactPage?: boolean;
  compactWorker?: boolean;
  publicLogOnly?: boolean;
  sandbox?: false | Record<string, unknown>;
  starter?: unknown;
  upstreamUrl?: string;
  upstream?: unknown;
  configuration?: Record<string, unknown>;
  groups?: unknown;
  observations?: unknown;
  sources?: unknown;
  verified?: unknown;
}

/** Where a page's source is and what it was made from. */
export interface PageSource {
  kind: 'instance' | 'declarative' | 'source';
  directory: string;
  output: string;
  instance: PageInstance | null;
  template: Template | null;
  manifest: PageManifest | null;
  params?: TemplateParams;
  origin?: { name: string; version: string };
}

export interface TemplateSummary {
  name: string;
  version: string;
  scope: TemplateScope;
  repo?: string;
  title: string;
  description: string;
  icon?: string;
  session: boolean;
  choose?: string[];
  presets?: Record<string, Pick<TemplatePreset, 'title' | 'description' | 'icon' | 'choose'>>;
  extends?: string;
  params: Record<string, { type: ParamSpec['type']; default?: unknown; description?: string; required?: true }>;
}

const NAME = /^[a-z][a-z0-9-]{0,47}$/u;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const PARAM = /^[a-z][A-Za-z0-9_]{0,47}$/u;
const PARAM_TYPES = new Set<string>(['string', 'number', 'boolean', 'list']);
const hasTemplateCode = (dir: string): boolean =>
  (existsSync(join(dir, PAGE_MANIFEST_FILE)) && (
    resolveEntryFile(dir, 'domain') !== null
    || resolveEntryFile(dir, 'setup') !== null
    || resolveEntryFile(dir, 'page') !== null
    || existsSync(join(dir, 'verified', 'app.release'))
  ))
  || (
    resolveEntryFile(dir, 'agent') !== null
    && resolveEntryFile(dir, 'build') !== null
    && (resolveEntryFile(dir, 'setup') !== null || resolveEntryFile(dir, 'domain') !== null)
  );
const SKIP = new Set(['dist', 'node_modules', '.DS_Store']);
export const failure = (code: string, message: string, exit = 64): Error & { code: string; exit: number } =>
  Object.assign(Error(message), { code, exit });
const sha256 = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Parsed JSON, whose shape each caller checks or knows. */
export async function readJson(path: string, optional = false): Promise<unknown> {
  try { return parseJson(await readFile(path, 'utf8')); }
  catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw failure('template_state_invalid', `${path} is not valid JSON.`, 1);
    throw error;
  }
}

export async function writeJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  await rename(temporary, path);
}

// A template or preset may name the access a new page starts with; `--access` still wins
const PAGE_ACCESS = ['private', 'read', 'write', 'write-anonymous'];

/** Validate one manifest as written (before `extends` is resolved). */
export function validateManifest(input: unknown, name: string): TemplateManifest {
  const where = `templates/${name}/${TEMPLATE_FILE}`;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw failure('template_invalid', `${where} must be a JSON object.`);
  const value = input as Record<string, unknown>;
  if (value.format !== TEMPLATE_FORMAT) throw failure('template_invalid', `${where} needs "format": "${TEMPLATE_FORMAT}".`);
  if (value.name !== name) throw failure('template_invalid', `${where} names "${value.name}"; it must match its folder (${name}).`);
  if (typeof value.version !== 'string' || !VERSION.test(value.version)) throw failure('template_invalid', `${where} needs a semantic "version" (for example 1.0.0).`);
  for (const key of ['title', 'description'] as const) {
    if (typeof value[key] !== 'string' || !(value[key] as string).trim() || (value[key] as string).length > 400) {
      throw failure('template_invalid', `${where} needs a short "${key}".`);
    }
  }
  if (value.extends !== undefined && (typeof value.extends !== 'string' || !NAME.test(value.extends) || value.extends === name)) {
    throw failure('template_invalid', `${where} "extends" must name another template.`);
  }
  if (value.session !== undefined && typeof value.session !== 'boolean') {
    throw failure('template_invalid', `${where} "session" is true or false.`);
  }
  if (value.choose !== undefined && (!Array.isArray(value.choose) || value.choose.some((item: unknown) => typeof item !== 'string' || item.length > 200))) {
    throw failure('template_invalid', `${where} "choose" lists short phrases describing when to pick it.`);
  }
  const params = value.params ?? {};
  if (typeof params !== 'object' || Array.isArray(params)) throw failure('template_invalid', `${where} "params" is an object.`);
  for (const [key, spec] of Object.entries(params) as [string, ParamSpec][]) {
    if (!PARAM.test(key) || !spec || typeof spec !== 'object' || !PARAM_TYPES.has(spec.type)) {
      throw failure('template_invalid', `${where} param ${key} needs a type: ${[...PARAM_TYPES].join(', ')}.`);
    }
    if (spec.default !== undefined) coerceParam(key, spec, spec.default, where);
  }
  if (value.access !== undefined && !PAGE_ACCESS.includes(value.access as string)) {
    throw failure('template_invalid', `${where} "access" is one of ${PAGE_ACCESS.join(', ')}.`);
  }
  const page = value.page ?? {};
  if (typeof page !== 'object' || Array.isArray(page) || Object.keys(page).some(key => !['name', 'icon', 'themeColor'].includes(key))) {
    throw failure('template_invalid', `${where} "page" takes name, icon and themeColor.`);
  }
  if (value.presets !== undefined) {
    if (!value.presets || typeof value.presets !== 'object' || Array.isArray(value.presets)) {
      throw failure('template_invalid', `${where} "presets" must be an object.`);
    }
    for (const [presetKey, preset] of Object.entries(value.presets) as [string, Partial<Record<'page' | 'params' | 'access', unknown>>][]) {
      if (!NAME.test(presetKey) || !preset || typeof preset !== 'object' || Array.isArray(preset)) {
        throw failure('template_invalid', `${where} preset "${presetKey}" must be a valid object.`);
      }
      if (preset.page !== undefined && (!preset.page || typeof preset.page !== 'object' || Array.isArray(preset.page) || Object.keys(preset.page).some(key => !['name', 'icon', 'themeColor'].includes(key)))) {
        throw failure('template_invalid', `${where} preset "${presetKey}" page takes name, icon and themeColor.`);
      }
      if (preset.params !== undefined && (!preset.params || typeof preset.params !== 'object' || Array.isArray(preset.params))) {
        throw failure('template_invalid', `${where} preset "${presetKey}" params must be an object.`);
      }
      if (preset.access !== undefined && !PAGE_ACCESS.includes(preset.access as string)) {
        throw failure('template_invalid', `${where} preset "${presetKey}" access is one of ${PAGE_ACCESS.join(', ')}.`);
      }
    }
  }
  const manifest: TemplateManifest = {
    format: TEMPLATE_FORMAT,
    name,
    version: value.version,
    title: value.title as string,
    description: value.description as string,
    ...(typeof value.icon === 'string' ? { icon: value.icon } : {}),
    ...(typeof value.extends === 'string' ? { extends: value.extends } : {}),
    ...(typeof value.session === 'boolean' ? { session: value.session } : {}),
    ...(Array.isArray(value.choose) ? { choose: value.choose as string[] } : {}),
    ...(value.tags !== undefined ? { tags: value.tags } : {}),
    ...(value.params !== undefined ? { params: params as Record<string, ParamSpec> } : {}),
    ...(value.access !== undefined ? { access: value.access as TemplateAccess } : {}),
    ...(value.page !== undefined ? { page: page as PageDefaults } : {}),
    ...(value.presets !== undefined ? { presets: value.presets as Record<string, TemplatePreset> } : {}),
    ...(value.groups !== undefined ? { groups: value.groups } : {}),
    ...(value.upstream !== undefined ? { upstream: value.upstream } : {}),
  };
  return manifest;
}

function coerceParam(key: string, spec: ParamSpec, raw: unknown, where = 'param'): unknown {
  const bad = () => failure('template_param_invalid', `${where}: ${key} must be a ${spec.type}${spec.enum ? ` (${spec.enum.join(', ')})` : ''}.`);
  let value: unknown = raw;
  if (spec.type === 'string') {
    if (typeof value !== 'string') throw bad();
    if (value.length > (spec.maxLength ?? 2000)) throw failure('template_param_invalid', `${where}: ${key} is longer than ${spec.maxLength ?? 2000} characters.`);
    if (spec.enum && !spec.enum.includes(value)) throw bad();
  } else if (spec.type === 'number') {
    value = typeof value === 'string' && value.trim() ? Number(value) : value;
    if (typeof value !== 'number' || !Number.isFinite(value)) throw bad();
  } else if (spec.type === 'boolean') {
    if (typeof value === 'string') value = /^(1|true|yes|on)$/iu.test(value) ? true : /^(0|false|no|off)$/iu.test(value) ? false : value;
    if (typeof value !== 'boolean') throw bad();
  } else {
    value = typeof value === 'string' ? value.split(',').map(item => item.trim()).filter(Boolean) : value;
    if (!Array.isArray(value) || value.length > 64 || value.some(item => typeof item !== 'string' || item.length > 200)) throw bad();
    const allowed = spec.enum;
    if (allowed && value.some(item => !allowed.includes(item))) throw bad();
  }
  return value;
}

export const REPO_TEMPLATES_SUBDIR = join('.tendriller', 'templates');
const templatesDir = (root: string): string => join(root, 'templates');
const repoTemplatesDir = (repoRoot: string): string => join(repoRoot, REPO_TEMPLATES_SUBDIR);

/** Walk upward from `cwd` to locate the enclosing Git repository root (or `.tendriller/templates` root), or null. */
export function detectRepoRoot(cwd: string = process.cwd()): string | null {
  let current = resolve(cwd);
  for (;;) {
    if (existsSync(join(current, '.git')) || existsSync(join(current, REPO_TEMPLATES_SUBDIR))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

const SCOPE_RANK: Readonly<Record<TemplateScope, number>> = Object.freeze({ repo: 0, workspace: 1, builtin: 2 });

/**
 * Built-in starter templates shipped inside `@tendriller/kit/templates/`.
 * Enables standalone SEA binaries and workspaces without a copied `templates/` folder
 * to discover, instantiate, extend, and build the core templates offline.
 */
export function builtinTemplatesDir(workspaceRoot: string): string | null {
  if (process.env.TENDRIL_SEA_RUNTIME_DIR) {
    const seaTemplates = join(process.env.TENDRIL_SEA_RUNTIME_DIR, 'node_modules', '@tendriller', 'kit', 'templates');
    if (existsSync(seaTemplates)) return seaTemplates;
  }
  for (let dir = resolve(workspaceRoot); ; dir = dirname(dir)) {
    const local = join(dir, 'node_modules', '@tendriller', 'kit', 'templates');
    if (existsSync(local)) return local;
    if (dirname(dir) === dir) break;
  }
  try {
    const pkg = createRequire(import.meta.url).resolve('@tendriller/kit/package.json');
    const dir = join(dirname(pkg), 'templates');
    if (existsSync(dir)) return dir;
  } catch { /* @tendriller/kit not installed alongside CLI */ }
  return null;
}

interface TemplateSearchOptions {
  repoRoot?: string | null;
  builtinOnly?: boolean;
}

function templateSearchRoots(workspaceRoot: string, { repoRoot, builtinOnly = false }: TemplateSearchOptions = {}): TemplateRoot[] {
  const roots: TemplateRoot[] = [];
  const resolvedWs = resolve(workspaceRoot);
  if (builtinOnly) {
    const dir = builtinTemplatesDir(resolvedWs);
    return dir ? [{ scope: 'builtin', dir, repoRoot: null }] : [];
  }
  if (repoRoot) {
    const resolvedRepo = resolve(repoRoot);
    roots.push({ scope: 'repo', dir: repoTemplatesDir(resolvedRepo), repoRoot: resolvedRepo });
  }
  const wsDir = templatesDir(resolvedWs);
  roots.push({ scope: 'workspace', dir: wsDir, repoRoot: null });
  const builtinDir = builtinTemplatesDir(resolvedWs);
  if (builtinDir && resolve(builtinDir) !== resolve(wsDir)) {
    roots.push({ scope: 'builtin', dir: builtinDir, repoRoot: null });
  }
  return roots;
}

// A process may have stopped between the two directory renames of a template update.
export function installedTemplateDir(root: string, name: string): string {
  const current = join(root, name);
  const previous = join(root, '.install', name, 'previous');
  return !existsSync(current) && existsSync(previous) ? previous : current;
}

export async function installedTemplateNames(root: string): Promise<string[]> {
  async function names(dir: string): Promise<string[]> {
    const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    return entries.filter(item => item.isDirectory() && !item.name.startsWith('.')).map(item => item.name);
  }
  return [...new Set([...(await names(root)), ...(await names(join(root, '.install')))])].sort();
}

function findTemplateLocation(
  workspaceRoot: string,
  name: string,
  { repoRoot, builtinOnly }: TemplateSearchOptions = {},
): (TemplateRoot & { directory: string }) | null {
  for (const source of templateSearchRoots(workspaceRoot, { repoRoot, builtinOnly })) {
    const dir = installedTemplateDir(source.dir, name);
    if (existsSync(join(dir, TEMPLATE_FILE))) {
      return { ...source, directory: dir };
    }
  }
  return null;
}

/**
 * The manifests across repo (`.tendriller/templates/`), workspace (`templates/`), and built-in (`@tendriller/kit/templates/`), resolved through `extends`.
 */
export async function listTemplates(workspaceRoot: string, { repoRoot, builtinOnly }: TemplateSearchOptions = {}): Promise<TemplateSummary[]> {
  const seen = new Set<string>();
  const out: TemplateSummary[] = [];
  for (const source of templateSearchRoots(workspaceRoot, { repoRoot, builtinOnly })) {
    for (const name of await installedTemplateNames(source.dir)) {
      if (seen.has(name)) continue;
      if (!existsSync(join(installedTemplateDir(source.dir, name), TEMPLATE_FILE))) continue;
      seen.add(name);
      const template = await loadTemplate(workspaceRoot, name, { repoRoot, builtinOnly });
      out.push(summary(template));
    }
  }
  out.sort((a, b) => {
    const diff = (SCOPE_RANK[a.scope] ?? 9) - (SCOPE_RANK[b.scope] ?? 9);
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name);
  });
  return out;
}

const summary = (template: Template): TemplateSummary => ({
  name: template.name,
  version: template.version,
  scope: template.scope ?? 'workspace',
  ...(template.repoRoot ? { repo: template.repoRoot } : {}),
  title: template.manifest.title,
  description: template.manifest.description,
  ...(template.manifest.icon ? { icon: template.manifest.icon } : {}),
  session: template.manifest.session === true,
  ...(template.manifest.choose ? { choose: template.manifest.choose } : {}),
  ...(template.manifest.presets && Object.keys(template.manifest.presets).length ? {
    presets: Object.fromEntries(Object.entries(template.manifest.presets).map(([k, v]) => [k, {
      ...(v.title ? { title: v.title } : {}),
      ...(v.description ? { description: v.description } : {}),
      ...(v.icon ? { icon: v.icon } : {}),
      ...(v.choose ? { choose: v.choose } : {}),
    }])),
  } : {}),
  ...(template.chain.length > 1 ? { extends: template.chain[1] } : {}),
  params: Object.fromEntries(Object.entries(template.manifest.params).map(([key, spec]) => [key, {
    type: spec.type,
    ...(spec.default === undefined ? {} : { default: spec.default }),
    ...(spec.description ? { description: spec.description } : {}),
    ...(spec.required ? { required: true as const } : {}),
  }])),
});

function presetOverlayManifest(baseName: string, baseManifest: ResolvedManifest, presetKey: string, aliasName: string): TemplateManifest | null {
  const preset = baseManifest.presets?.[presetKey];
  if (!preset) return null;
  const params: Record<string, ParamSpec> = {};
  for (const [key, val] of Object.entries(preset.params ?? {})) {
    const baseSpec = baseManifest.params?.[key];
    params[key] = baseSpec
      ? { ...baseSpec, default: val }
      : { type: (Array.isArray(val) ? 'list' : typeof val) as ParamSpec['type'], default: val };
  }
  return {
    format: TEMPLATE_FORMAT,
    name: aliasName,
    version: baseManifest.version,
    title: preset.title ?? baseManifest.title,
    description: preset.description ?? baseManifest.description,
    ...(preset.icon ? { icon: preset.icon } : {}),
    ...(preset.choose ? { choose: preset.choose } : {}),
    extends: baseName,
    params,
    ...(preset.page ? { page: preset.page } : {}),
    ...(preset.access ? { access: preset.access } : {}),
  };
}

async function resolveVirtualPreset(
  workspaceRoot: string,
  name: string,
  { repoRoot, builtinOnly, resolving }: TemplateSearchOptions & { resolving: Set<string> },
): Promise<{ loc: TemplateRoot & { directory: string }; baseName: string; presetKey: string; overlay: TemplateManifest } | null> {
  const idx = name.indexOf('-');
  if (idx <= 0 || idx === name.length - 1) return null;
  for (let pos = idx; pos > 0 && pos < name.length - 1; pos = name.indexOf('-', pos + 1)) {
    const baseName = name.slice(0, pos);
    const presetKey = name.slice(pos + 1);
    const loc = findTemplateLocation(workspaceRoot, baseName, { repoRoot, builtinOnly });
    if (!loc) continue;
    const { manifest: baseManifest } = await loadTemplate(workspaceRoot, baseName, { repoRoot, builtinOnly, resolving });
    if (!baseManifest?.presets?.[presetKey]) continue;
    const overlay = presetOverlayManifest(baseName, baseManifest, presetKey, name);
    if (overlay) return { loc, baseName, presetKey, overlay };
  }
  return null;
}

/**
 * One template resolved through its `extends` chain across repo `.tendriller/templates/`
 * (higher precedence) and workspace `templates/`. Supports inline `presets` (`--preset <name>`
 * as well as `<base>-<preset>` aliases such as `session-review`).
 */
export async function loadTemplate(
  workspaceRoot: string,
  name: string | undefined,
  { repoRoot, preset, builtinOnly, resolving = new Set<string>() }: TemplateSearchOptions & { preset?: string | null; resolving?: Set<string> } = {},
): Promise<Template> {
  if (typeof name !== 'string' || !NAME.test(name)) {
    throw failure('template_unknown', 'Name a template with lowercase letters, digits and dashes; see tendril template list.');
  }
  if (preset !== undefined && preset !== null && preset !== '') {
    const presetKey = String(preset).trim().toLowerCase();
    if (!NAME.test(presetKey)) throw failure('template_preset_unknown', `Invalid preset "${preset}".`);
    const base = await loadTemplate(workspaceRoot, name, { repoRoot, builtinOnly });
    if (!base.manifest.presets?.[presetKey]) {
      const known = Object.keys(base.manifest.presets ?? {});
      throw failure('template_preset_unknown', `Template ${name} has no preset "${presetKey}".${known.length ? ` Available presets: ${known.join(', ')}.` : ''}`);
    }
    return loadTemplate(workspaceRoot, `${name}-${presetKey}`, { repoRoot, builtinOnly });
  }
  if (resolving.has(name)) throw failure('template_invalid', `Circular template preset inheritance through ${name}.`);
  const ancestors = new Set(resolving).add(name);
  const chain: string[] = [];
  const chainDirs: (string | null)[] = [];
  const manifests: TemplateManifest[] = [];
  let primaryScope: TemplateScope = 'workspace';
  let usedRepoRoot: string | null = null;
  for (let current: string | undefined = name; current;) {
    if (chain.includes(current)) throw failure('template_invalid', `templates/${name} extends itself through ${chain.join(' -> ')}.`);
    if (chain.length >= 4) throw failure('template_invalid', `templates/${name} extends more than four levels.`);
    const loc = findTemplateLocation(workspaceRoot, current, { repoRoot, builtinOnly });
    if (!loc) {
      const virtual = await resolveVirtualPreset(workspaceRoot, current, { repoRoot, builtinOnly, resolving: ancestors });
      if (virtual) {
        if (chain.length === 0) primaryScope = virtual.loc.scope;
        if (virtual.loc.repoRoot) usedRepoRoot = virtual.loc.repoRoot;
        chain.push(current); chainDirs.push(null); manifests.push(virtual.overlay);
        current = virtual.baseName;
        continue;
      }
      throw failure('template_unknown', chain.length ? `templates/${chain.at(-1)} extends ${current}, which has no ${TEMPLATE_FILE}.` : `No template ${name} (templates/${name}/${TEMPLATE_FILE}); see tendril template list.`);
    }
    const parsed = await readJson(join(loc.directory, TEMPLATE_FILE), true);
    if (!parsed) throw failure('template_unknown', `No template ${current} (${join(loc.directory, TEMPLATE_FILE)}).`);
    const manifest = validateManifest(parsed, current);
    if (chain.length === 0) primaryScope = loc.scope;
    if (loc.repoRoot) usedRepoRoot = loc.repoRoot;
    chain.push(current); chainDirs.push(loc.directory); manifests.push(manifest);
    current = manifest.extends;
  }
  const codeIndex = chainDirs.findIndex(dir => dir !== null && hasTemplateCode(dir));
  if (codeIndex < 0) {
    throw failure('template_invalid', `No template in ${chain.join(' -> ')} has page source (tendril.json + domain.ts/domain.mjs, or agent + build + setup/domain).`);
  }
  const merged: ResolvedManifest = { ...manifests.at(-1)!, params: {}, page: {} };
  for (const manifest of [...manifests].reverse()) {
    Object.assign(merged, Object.fromEntries(Object.entries(manifest).filter(([key]) => !['params', 'page', 'extends', 'name', 'version'].includes(key))));
    for (const [key, spec] of Object.entries(manifest.params ?? {})) merged.params[key] = { ...merged.params[key], ...spec };
    Object.assign(merged.page, manifest.page ?? {});
  }
  const headManifest = manifests[0];
  if (!headManifest) {
    throw failure('template_invalid', `No template manifest found for ${name}.`);
  }
  merged.name = name; merged.version = headManifest.version;
  const primaryDir = chainDirs.find((dir): dir is string => dir !== null)!;
  const codeName = chain[codeIndex];
  if (!codeName) {
    throw failure('template_invalid', `No template code found in ${chain.join(' -> ')}.`);
  }
  return Object.freeze({
    name,
    version: headManifest.version,
    scope: primaryScope,
    repoRoot: usedRepoRoot,
    chain: Object.freeze(chain),
    manifest: merged,
    directory: primaryDir,
    codeDirectory: chainDirs[codeIndex]!,
    codeName,
    digest: await templateDigest(workspaceRoot, chain, { chainDirs }),
  });
}

/** SHA-256 over the relative path and bytes of every file in every template of `chain`. */
export async function templateDigest(
  root: string,
  chain: readonly string[],
  { chainDirs }: { chainDirs?: (string | null)[] } = {},
): Promise<string> {
  const hash = createHash('sha256');
  for (let i = 0; i < chain.length; i++) {
    const name = chain[i];
    if (!name) continue;
    const base = chainDirs ? chainDirs[i] : join(templatesDir(root), name);
    if (!base) { hash.update(`${name}\0virtual-preset\n`); continue; }
    for (const path of await filesUnder(base)) hash.update(`${name}/${path}\0${sha256(await readFile(join(base, path)))}\n`);
  }
  return hash.digest('hex');
}

async function filesUnder(base: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of (await readdir(join(base, prefix), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (SKIP.has(entry.name)) continue;
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...await filesUnder(base, path));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

/** Defaults, then `raw` (strings from --param k=v or JSON values); unknown and missing required params fail. */
export function resolveParams(template: Template, raw: Record<string, unknown> = {}): TemplateParams {
  const specs = template.manifest.params;
  const unknown = Object.keys(raw).filter(key => !Object.hasOwn(specs, key));
  if (unknown.length) throw failure('template_param_unknown', `Template ${template.name} has no param ${unknown.join(', ')}. It takes: ${Object.keys(specs).join(', ') || 'none'}.`);
  const params: TemplateParams = {};
  for (const [key, spec] of Object.entries(specs)) {
    if (Object.hasOwn(raw, key)) params[key] = coerceParam(key, spec, raw[key]);
    else if (spec.default !== undefined) params[key] = structuredClone(spec.default);
    else if (spec.required) throw failure('template_param_missing', `Template ${template.name} needs --param ${key}=… (${spec.description ?? spec.type}).`);
  }
  return params;
}

/** `--param k=v` (repeatable) and `--params JSON` as one raw object. */
export function rawParams(flags: { params?: string; param?: string | string[] }): Record<string, unknown> {
  const raw: Record<string, unknown> = {};
  if (flags.params !== undefined) {
    let parsed: unknown;
    try { parsed = parseJson(flags.params); } catch { throw failure('template_param_invalid', '--params takes a JSON object.'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw failure('template_param_invalid', '--params takes a JSON object.');
    Object.assign(raw, parsed);
  }
  for (const item of [flags.param ?? []].flat()) {
    const at = String(item).indexOf('=');
    if (at < 1) throw failure('template_param_invalid', `--param takes key=value, got ${JSON.stringify(String(item).slice(0, 80))}.`);
    raw[String(item).slice(0, at)] = String(item).slice(at + 1);
  }
  return raw;
}

/** Replace `{{param}}` in a page-name pattern (plain text). */
export const fillPattern = (pattern: unknown, params: TemplateParams): string =>
  String(pattern).replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/gu, (_match, key: string) => {
    const value = params[key];
    return value === undefined ? '' : Array.isArray(value) ? value.join(', ') : String(value);
  }).trim();

export const slugify = (text: string): string =>
  String(text).normalize('NFKD').replace(/[̀-ͯ]/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '');

/**
 * A session page's slug and title come from the session: the title param (or the repository
 * name and date), and a short digest of the session id so two sessions never share a slug.
 */
export function sessionIdentity({ id, title, repo, startedAt = new Date() }: { id: string; title?: string | null; repo?: string | null; startedAt?: Date }): { slug: string; title: string } {
  if (typeof id !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/u.test(id)) throw failure('session_id_invalid', 'A session id is 1-200 characters of letters, digits and . _ : -.');
  const day = startedAt.toISOString().slice(0, 10);
  const name = title?.trim() || `${repo ? basename(repo) : 'Session'} · ${day}`;
  const suffix = sha256(id).slice(0, 6);
  const stem = slugify(title?.trim() || (repo ? basename(repo) : 'session')).slice(0, 48 - 9) || 'session';
  return { slug: `${stem.replace(/-+$/u, '')}-${suffix}`.replace(/^-/u, 's-'), title: name.slice(0, 200) };
}

export const instancePath = (root: string, slug: string): string => join(root, 'pages', slug, INSTANCE_FILE);
export const readInstance = (root: string, slug: string): Promise<PageInstance | null> =>
  readJson(instancePath(root, slug), true) as Promise<PageInstance | null>;

/** The runtime a page built in this workspace now would load; undefined in one without a kit. */
export async function workspaceRuntime(root: string): Promise<string | undefined> {
  try {
    const comp = parseJsonObject(await readFile(join(root, 'composition.json'), 'utf8'), 'composition.json');
    return typeof comp.runtime === 'string' ? comp.runtime : undefined;
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

/** Whether publishing an instance again would change it: its template or the runtime under it moved on. */
export const instanceOutdated = (
  instance: Pick<PageInstance, 'templateDigest' | 'runtime'>,
  template: Pick<Template, 'digest'>,
  runtime: string | undefined,
): boolean => template.digest !== instance.templateDigest || (runtime !== undefined && runtime !== instance.runtime);

/** Every instance in the workspace (pages/<slug>/instance.json). */
export async function listInstances(root: string): Promise<(PageInstance & { slug: string })[]> {
  const entries = await readdir(join(root, 'pages'), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const out: (PageInstance & { slug: string })[] = [];
  for (const entry of entries.filter(item => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const instance = await readInstance(root, entry.name);
    if (instance?.format === INSTANCE_FORMAT) out.push({ slug: entry.name, ...instance });
  }
  return out;
}

/** The instance bound to an agent session id, or null. */
export async function findSessionInstance(root: string, sessionId: string): Promise<(PageInstance & { slug: string }) | null> {
  return (await listInstances(root)).find(instance => instance.session?.id === sessionId) ?? null;
}

export const readPageManifest = (root: string, slug: string): Promise<PageManifest | null> =>
  readJson(join(root, 'pages', slug, PAGE_MANIFEST_FILE), true) as Promise<PageManifest | null>;

/**
 * Where a page's Node modules (agent, setup, build, publish) and source live:
 * its template's code folder for an instance, otherwise pages/<slug>/ itself (supporting
 * declarative `tendril.json` pages with zero build/publish/agent shim files).
 */
export async function pageSource(root: string, slug: string): Promise<PageSource> {
  const instance = await readInstance(root, slug);
  if (instance?.format === INSTANCE_FORMAT) {
    const templateRepo = instance.templateRepo ?? instance.session?.repo ?? undefined;
    const template = await loadTemplate(root, instance.template, { repoRoot: templateRepo });
    return instanceSource(template, instance, join(root, 'pages', slug, 'dist'));
  }
  const directory = join(root, 'pages', slug);
  const manifest = await readJson(join(directory, PAGE_MANIFEST_FILE), true) as PageManifest | null;
  // A copied (or ejected) source page keeps building with the params it was created with.
  const origin = await readJson(join(directory, 'origin.json'), true) as PageInstance | null;
  return {
    kind: manifest?.format === PAGE_MANIFEST_FORMAT ? 'declarative' : 'source',
    directory,
    output: join(directory, 'dist'),
    instance: null,
    template: null,
    manifest: manifest?.format === PAGE_MANIFEST_FORMAT ? manifest : null,
    ...(origin?.format === INSTANCE_FORMAT ? { params: origin.params ?? {}, origin: { name: origin.template, version: origin.templateVersion } } : {}),
  };
}

/** True when pages/<slug>/ can run in `tendril agent run` (source, declarative tendril.json, or instance). */
export function hasPageModule(root: string, slug: string): boolean {
  return resolveEntryFile(join(root, 'pages', slug), 'agent') !== null
    || existsSync(join(root, 'pages', slug, PAGE_MANIFEST_FILE))
    || existsSync(instancePath(root, slug));
}

/**
 * Where a kit module resolves: the workspace's own install first, then the standalone binary's, then
 * the kit installed beside this CLI (the global agent store of a machine that only connected has none).
 */
export function resolveKit(root: string, subpath: string): string {
  const spec = `@tendriller/kit/${subpath}`;
  const sea = process.env.TENDRIL_SEA_RUNTIME_DIR;
  let missing: unknown;
  for (const from of [join(root, 'package.json'), ...(sea ? [join(sea, 'package.json')] : []), import.meta.url]) {
    try { return createRequire(from).resolve(spec); } catch (error) { missing ??= error; }
  }
  throw missing;
}

/**
 * Import a shared kit module, checking `<workspace>/shared/<base>.ts` first, then `.mjs`,
 * then falling back to the installed `@tendriller/kit/<base>` package.
 */
export async function importSharedKitModule<T = Record<string, unknown>>(root: string, subpath: string): Promise<T> {
  const base = subpath.replace(/\.(?:m?js|ts)$/u, '');
  const localFile = resolveEntryFile(join(root, 'shared'), base);
  if (localFile) return import(pathToFileURL(join(root, 'shared', localFile)).href) as Promise<T>;
  return import(pathToFileURL(resolveKit(root, base)).href) as Promise<T>;
}

export async function instanceSource(template: Template, instance: PageInstance, output: string): Promise<PageSource> {
  const directory = template.codeDirectory;
  const manifest = await readJson(join(directory, PAGE_MANIFEST_FILE), true) as PageManifest | null;
  return {
    kind: 'instance',
    directory,
    output,
    instance,
    template,
    params: instance.params ?? {},
    manifest: manifest?.format === PAGE_MANIFEST_FORMAT ? manifest : null,
  };
}

export interface ScaffoldTemplateOptions {
  from?: string;
  extendsName?: string;
  title?: string;
  description?: string;
  repoRoot?: string | null;
}

/**
 * Scaffold a template: a manifest-only variant (`extendsName`) or a copy of another template's source (`from`), in workspace `templates/` or repo `.tendriller/templates/`.
 */
export async function scaffoldTemplate(
  root: string,
  name: string,
  { from, extendsName, title, description, repoRoot }: ScaffoldTemplateOptions = {},
): Promise<TemplateSummary & { directory: string; next: string }> {
  if (!NAME.test(name ?? '')) throw failure('template_name_invalid', 'Name the template with lowercase letters, digits and dashes (max 48).');
  const resolvedRepo = repoRoot ? resolve(repoRoot) : null;
  const inRepo = Boolean(resolvedRepo && resolvedRepo !== resolve(root));
  const targetParent = inRepo ? repoTemplatesDir(resolvedRepo!) : templatesDir(root);
  const directory = join(targetParent, name);
  const displayRel = inRepo ? join(REPO_TEMPLATES_SUBDIR, name) : join('templates', name);
  if (existsSync(directory)) throw failure('template_exists', `${displayRel} already exists.`);
  if (!!from === !!extendsName) throw failure('template_base_required', 'Use --extends BASE for a variant that reuses BASE\'s source, or --from BASE to copy BASE\'s source into a new template.');
  const base = await loadTemplate(root, (from ?? extendsName)!, { repoRoot: resolvedRepo });
  await mkdir(directory, { recursive: true });
  if (from) {
    for (const entry of await readdir(base.codeDirectory)) {
      if (!SKIP.has(entry) && entry !== TEMPLATE_FILE) {
        await cp(join(base.codeDirectory, entry), join(directory, entry), { recursive: true, errorOnExist: true, force: false });
      }
    }
  }
  const manifest = {
    format: TEMPLATE_FORMAT, name, version: '0.1.0',
    title: title ?? `${base.manifest.title} (${name})`, description: description ?? `Adapted from ${base.name}. Describe when to choose it.`,
    ...(extendsName ? { extends: extendsName } : {}),
    ...(base.manifest.session ? { session: true } : {}),
    choose: base.manifest.choose ?? [],
    params: from ? base.manifest.params : {},
    page: from ? base.manifest.page : {},
  };
  await writeJson(join(directory, TEMPLATE_FILE), manifest);
  const template = await loadTemplate(root, name, { repoRoot: resolvedRepo });
  return {
    ...summary(template),
    directory: displayRel,
    next: from
      ? `Customize ${displayRel}/ (index.html, page.ts/page.mjs, domain.ts/domain.mjs, template.json choose hints), verify the rendered UI at desktop & phone widths, then run tendril session start --handle <name> --template ${name} (or tendril page new <slug> --handle <name> --template ${name}).`
      : `Edit ${displayRel}/${TEMPLATE_FILE} (params defaults, choose hints, page icon/themeColor), then run tendril session start --handle <name> --template ${name}.`,
  };
}

export interface CopyTemplateOptions {
  params?: Record<string, unknown>;
  resolved?: TemplateParams;
  session?: InstanceSession;
  repoRoot?: string | null;
}

/**
 * Copy a template's source into pages/<slug>/ as a source page (the npm kit's `setup.mjs new`, or an
 * ejected instance) and record where it came from in pages/<slug>/origin.json; its build
 * keeps those params. The folder must be empty apart from an instance.json being ejected.
 */
export async function copyTemplateToPage(
  root: string,
  slug: string,
  name: string,
  { params: raw = {}, resolved, session, repoRoot }: CopyTemplateOptions = {},
): Promise<{ template: Template; params: TemplateParams; origin: PageInstance }> {
  const template = await loadTemplate(root, name, { repoRoot });
  const params = resolved ?? resolveParams(template, raw);
  const folder = join(root, 'pages', slug);
  await mkdir(folder, { recursive: true });
  for (const entry of await readdir(template.codeDirectory)) {
    if (!SKIP.has(entry) && entry !== TEMPLATE_FILE) {
      await cp(join(template.codeDirectory, entry), join(folder, entry), { recursive: true, errorOnExist: true, force: false });
    }
  }
  const origin: PageInstance = {
    format: INSTANCE_FORMAT,
    template: template.name,
    templateVersion: template.version,
    templateDigest: template.digest,
    ...(template.repoRoot ? { templateRepo: template.repoRoot } : {}),
    params,
    copiedAt: new Date().toISOString(),
    ...(session ? { session } : {}),
  };
  await writeJson(join(folder, 'origin.json'), origin);
  return { template, params, origin };
}

/** Copy an instance's template source into pages/<slug>/ so this one page can diverge. */
export async function ejectInstance(root: string, slug: string): Promise<{
  slug: string;
  ejected: true;
  from: { template: string; version: string };
  params: TemplateParams | undefined;
  next: string;
}> {
  const source = await pageSource(root, slug);
  if (source.kind !== 'instance') throw failure('page_instance_unknown', `pages/${slug} is not a template instance.`);
  const { origin } = await copyTemplateToPage(root, slug, source.template!.name, {
    resolved: source.instance?.params ?? {},
    session: source.instance?.session,
    repoRoot: source.instance?.templateRepo ?? source.instance?.session?.repo,
  });
  await rm(instancePath(root, slug));
  return {
    slug,
    ejected: true,
    from: { template: origin.template, version: origin.templateVersion },
    params: origin.params,
    next: `pages/${slug}/ now holds its own source and no longer follows ${origin.template}; its build keeps the params in origin.json.`,
  };
}

/** Template, version and instances for one template. */
export async function describeTemplate(
  root: string,
  name: string,
  { repoRoot }: { repoRoot?: string | null } = {},
) {
  const template = await loadTemplate(root, name, { repoRoot });
  const runtime = await workspaceRuntime(root);
  const instances = (await listInstances(root))
    .filter(item => item.template === name)
    .map(item => ({
      slug: item.slug,
      version: item.templateVersion,
      current: !instanceOutdated(item, template, runtime),
      ...(item.session ? { session: item.session.id } : {}),
    }));
  return {
    ...summary(template),
    digest: template.digest,
    source: relative(root, template.codeDirectory),
    chain: template.chain,
    page: template.manifest.page,
    instances,
  };
}
