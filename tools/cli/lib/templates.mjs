// Page templates and template instances: volume production of pages from templates kept in
// the workspace repository.
//
//   templates/<name>/template.json   manifest: name, version, title, icon, params, page defaults,
//                                    optional `extends` (a manifest-only variant of another template)
//   templates/<name>/*.mjs, index.html  page source (agent.mjs, setup.mjs, build.mjs, publish.mjs, ...)
//   pages/<slug>/instance.json       which template (name, version, digest) and params this page uses;
//                                    the page has no copied source, only its build output (dist/)
//
// An instance is built from its template's source on every build, so changing a template and
// running `tendril page sync-template` updates every page made from it (UI and topic programs).
// `tendril page eject` copies the source into pages/<slug>/ when one page must diverge.
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertPageDomain } from './page-domain.mjs';
import { reportProgress } from './progress.mjs';
import { traceSpan } from './trace.mjs';
import { bareUrlForPage, isPublicAccess, publicUrlGuidance } from './page-urls.mjs';
import { checkReducerModule, liveReducerState, logBindings, logTopics, publishReducers } from './reducer-publish.mjs';
import { readConversationReport, readPreparedConversationDeclaration, recordConversationDeclaration } from './conversation-delivery.mjs';

export const TEMPLATE_FILE = 'template.json';
export const INSTANCE_FILE = 'instance.json';
export const PAGE_MANIFEST_FILE = 'tendril.json';
export const TEMPLATE_FORMAT = 'tendriller-template/v1';
export const INSTANCE_FORMAT = 'tendriller-page-instance/v1';
export const PAGE_MANIFEST_FORMAT = 'tendriller-page/v1';
const NAME = /^[a-z][a-z0-9-]{0,47}$/u;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const PARAM = /^[a-z][A-Za-z0-9_]{0,47}$/u;
const PARAM_TYPES = new Set(['string', 'number', 'boolean', 'list']);
const CODE_FILES = Object.freeze(['agent.mjs', 'build.mjs']);
const hasTemplateCode = dir =>
  (existsSync(join(dir, PAGE_MANIFEST_FILE)) && existsSync(join(dir, 'domain.mjs')))
  || (CODE_FILES.every(file => existsSync(join(dir, file))) && (existsSync(join(dir, 'setup.mjs')) || existsSync(join(dir, 'domain.mjs'))));
const SKIP = new Set(['dist', 'node_modules', '.DS_Store']);
const failure = (code, message, exit = 64) => Object.assign(Error(message), { code, exit });
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function readJson(path, optional = false) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw failure('template_state_invalid', `${path} is not valid JSON.`, 1);
    throw error;
  }
}
async function writeJson(path, value) {
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  await rename(temporary, path);
}

// A template or preset may name the access a new page starts with; `--access` still wins
const PAGE_ACCESS = ['private', 'read', 'write', 'write-anonymous'];

/** Validate one manifest as written (before `extends` is resolved). */
export function validateManifest(value, name) {
  const where = `templates/${name}/${TEMPLATE_FILE}`;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw failure('template_invalid', `${where} must be a JSON object.`);
  if (value.format !== TEMPLATE_FORMAT) throw failure('template_invalid', `${where} needs "format": "${TEMPLATE_FORMAT}".`);
  if (value.name !== name) throw failure('template_invalid', `${where} names "${value.name}"; it must match its folder (${name}).`);
  if (typeof value.version !== 'string' || !VERSION.test(value.version)) throw failure('template_invalid', `${where} needs a semantic "version" (for example 1.0.0).`);
  for (const key of ['title', 'description']) if (typeof value[key] !== 'string' || !value[key].trim() || value[key].length > 400) throw failure('template_invalid', `${where} needs a short "${key}".`);
  if (value.extends !== undefined && (typeof value.extends !== 'string' || !NAME.test(value.extends) || value.extends === name)) throw failure('template_invalid', `${where} "extends" must name another template.`);
  if (value.session !== undefined && typeof value.session !== 'boolean') throw failure('template_invalid', `${where} "session" is true or false.`);
  if (value.choose !== undefined && (!Array.isArray(value.choose) || value.choose.some(item => typeof item !== 'string' || item.length > 200))) throw failure('template_invalid', `${where} "choose" lists short phrases describing when to pick it.`);
  const params = value.params ?? {};
  if (typeof params !== 'object' || Array.isArray(params)) throw failure('template_invalid', `${where} "params" is an object.`);
  for (const [key, spec] of Object.entries(params)) {
    if (!PARAM.test(key) || !spec || typeof spec !== 'object' || !PARAM_TYPES.has(spec.type)) throw failure('template_invalid', `${where} param ${key} needs a type: ${[...PARAM_TYPES].join(', ')}.`);
    if (spec.default !== undefined) coerceParam(key, spec, spec.default, where);
  }
  if (value.access !== undefined && !PAGE_ACCESS.includes(value.access)) throw failure('template_invalid', `${where} "access" is one of ${PAGE_ACCESS.join(', ')}.`);
  const page = value.page ?? {};
  if (typeof page !== 'object' || Array.isArray(page) || Object.keys(page).some(key => !['name', 'icon', 'themeColor'].includes(key))) throw failure('template_invalid', `${where} "page" takes name, icon and themeColor.`);
  if (value.presets !== undefined) {
    if (!value.presets || typeof value.presets !== 'object' || Array.isArray(value.presets)) throw failure('template_invalid', `${where} "presets" must be an object.`);
    for (const [presetKey, preset] of Object.entries(value.presets)) {
      if (!NAME.test(presetKey) || !preset || typeof preset !== 'object' || Array.isArray(preset)) throw failure('template_invalid', `${where} preset "${presetKey}" must be a valid object.`);
      if (preset.page !== undefined && (!preset.page || typeof preset.page !== 'object' || Array.isArray(preset.page) || Object.keys(preset.page).some(key => !['name', 'icon', 'themeColor'].includes(key)))) {
        throw failure('template_invalid', `${where} preset "${presetKey}" page takes name, icon and themeColor.`);
      }
      if (preset.params !== undefined && (!preset.params || typeof preset.params !== 'object' || Array.isArray(preset.params))) {
        throw failure('template_invalid', `${where} preset "${presetKey}" params must be an object.`);
      }
      if (preset.access !== undefined && !PAGE_ACCESS.includes(preset.access)) {
        throw failure('template_invalid', `${where} preset "${presetKey}" access is one of ${PAGE_ACCESS.join(', ')}.`);
      }
    }
  }
  return value;
}

function coerceParam(key, spec, raw, where = 'param') {
  const bad = () => failure('template_param_invalid', `${where}: ${key} must be a ${spec.type}${spec.enum ? ` (${spec.enum.join(', ')})` : ''}.`);
  let value = raw;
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
    if (spec.enum && value.some(item => !spec.enum.includes(item))) throw bad();
  }
  return value;
}

export const REPO_TEMPLATES_SUBDIR = join('.tendriller', 'templates');
const templatesDir = root => join(root, 'templates');
const repoTemplatesDir = repoRoot => join(repoRoot, REPO_TEMPLATES_SUBDIR);

/** Walk upward from `cwd` to locate the enclosing Git repository root (or `.tendriller/templates` root), or null. */
export function detectRepoRoot(cwd = process.cwd()) {
  let current = resolve(cwd);
  for (;;) {
    if (existsSync(join(current, '.git')) || existsSync(join(current, REPO_TEMPLATES_SUBDIR))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

const SCOPE_RANK = Object.freeze({ repo: 0, workspace: 1, builtin: 2 });

/**
 * Built-in starter templates shipped inside `@tendriller/kit/templates/`.
 * Enables standalone SEA binaries and workspaces without a copied `templates/` folder
 * to discover, instantiate, extend, and build the core templates offline.
 */
export function builtinTemplatesDir(workspaceRoot) {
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

function templateSearchRoots(workspaceRoot, { repoRoot, builtinOnly = false } = {}) {
  const roots = [];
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
export function installedTemplateDir(root, name) {
  const current = join(root, name);
  const previous = join(root, '.install', name, 'previous');
  return !existsSync(current) && existsSync(previous) ? previous : current;
}

export async function installedTemplateNames(root) {
  async function names(dir) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    return entries.filter(item => item.isDirectory() && !item.name.startsWith('.')).map(item => item.name);
  }
  return [...new Set([...(await names(root)), ...(await names(join(root, '.install')))])].sort();
}

function findTemplateLocation(workspaceRoot, name, { repoRoot, builtinOnly } = {}) {
  for (const source of templateSearchRoots(workspaceRoot, { repoRoot, builtinOnly })) {
    const dir = installedTemplateDir(source.dir, name);
    if (existsSync(join(dir, TEMPLATE_FILE))) {
      return { ...source, directory: dir };
    }
  }
  return null;
}

/** The manifests across repo (`.tendriller/templates/`), workspace (`templates/`), and built-in (`@tendriller/kit/templates/`), resolved through `extends`. */
export async function listTemplates(workspaceRoot, { repoRoot, builtinOnly } = {}) {
  const seen = new Set();
  const out = [];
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

const summary = template => ({
  name: template.name, version: template.version, scope: template.scope ?? 'workspace',
  ...(template.repoRoot ? { repo: template.repoRoot } : {}),
  title: template.manifest.title, description: template.manifest.description,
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
  params: Object.fromEntries(Object.entries(template.manifest.params).map(([key, spec]) => [key, { type: spec.type, ...(spec.default === undefined ? {} : { default: spec.default }), ...(spec.description ? { description: spec.description } : {}), ...(spec.required ? { required: true } : {}) }])),
});

function presetOverlayManifest(baseName, baseManifest, presetKey, aliasName) {
  const preset = baseManifest.presets?.[presetKey];
  if (!preset) return null;
  const params = {};
  for (const [key, val] of Object.entries(preset.params ?? {})) {
    const baseSpec = baseManifest.params?.[key];
    params[key] = baseSpec ? { ...baseSpec, default: val } : { type: Array.isArray(val) ? 'list' : typeof val, default: val };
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

async function resolveVirtualPreset(workspaceRoot, name, { repoRoot, builtinOnly, resolving }) {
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
export async function loadTemplate(workspaceRoot, name, { repoRoot, preset, builtinOnly, resolving = new Set() } = {}) {
  if (typeof name !== 'string' || !NAME.test(name)) throw failure('template_unknown', 'Name a template with lowercase letters, digits and dashes; see tendril template list.');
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
  const chain = [], chainDirs = [], manifests = [];
  let primaryScope = 'workspace', usedRepoRoot = null;
  for (let current = name; current;) {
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
    const manifest = await readJson(join(loc.directory, TEMPLATE_FILE), true);
    if (!manifest) throw failure('template_unknown', `No template ${current} (${join(loc.directory, TEMPLATE_FILE)}).`);
    validateManifest(manifest, current);
    if (chain.length === 0) primaryScope = loc.scope;
    if (loc.repoRoot) usedRepoRoot = loc.repoRoot;
    chain.push(current); chainDirs.push(loc.directory); manifests.push(manifest);
    current = manifest.extends;
  }
  const codeIndex = chainDirs.findIndex(dir => dir && hasTemplateCode(dir));
  if (codeIndex < 0) throw failure('template_invalid', `No template in ${chain.join(' -> ')} has page source (tendril.json + domain.mjs, or agent.mjs + build.mjs + setup.mjs/domain.mjs).`);
  const merged = { ...manifests.at(-1) };
  merged.params = {};
  merged.page = {};
  for (const manifest of [...manifests].reverse()) {
    Object.assign(merged, Object.fromEntries(Object.entries(manifest).filter(([key]) => !['params', 'page', 'extends', 'name', 'version'].includes(key))));
    for (const [key, spec] of Object.entries(manifest.params ?? {})) merged.params[key] = { ...merged.params[key], ...spec };
    Object.assign(merged.page, manifest.page ?? {});
  }
  merged.name = name; merged.version = manifests[0].version;
  const primaryDir = chainDirs.find(Boolean);
  return Object.freeze({ name, version: manifests[0].version, scope: primaryScope, repoRoot: usedRepoRoot, chain: Object.freeze(chain), manifest: merged,
    directory: primaryDir, codeDirectory: chainDirs[codeIndex], codeName: chain[codeIndex],
    digest: await templateDigest(workspaceRoot, chain, { chainDirs }) });
}

/** SHA-256 over the relative path and bytes of every file in every template of `chain`. */
export async function templateDigest(root, chain, { chainDirs } = {}) {
  const hash = createHash('sha256');
  for (let i = 0; i < chain.length; i++) {
    const name = chain[i];
    const base = chainDirs ? chainDirs[i] : join(templatesDir(root), name);
    if (!base) { hash.update(`${name}\0virtual-preset\n`); continue; }
    for (const path of await filesUnder(base)) hash.update(`${name}/${path}\0${sha256(await readFile(join(base, path)))}\n`);
  }
  return hash.digest('hex');
}
async function filesUnder(base, prefix = '') {
  const out = [];
  for (const entry of (await readdir(join(base, prefix), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (SKIP.has(entry.name)) continue;
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...await filesUnder(base, path));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

/** Defaults, then `raw` (strings from --param k=v or JSON values); unknown and missing required params fail. */
export function resolveParams(template, raw = {}) {
  const specs = template.manifest.params;
  const unknown = Object.keys(raw).filter(key => !Object.hasOwn(specs, key));
  if (unknown.length) throw failure('template_param_unknown', `Template ${template.name} has no param ${unknown.join(', ')}. It takes: ${Object.keys(specs).join(', ') || 'none'}.`);
  const params = {};
  for (const [key, spec] of Object.entries(specs)) {
    if (Object.hasOwn(raw, key)) params[key] = coerceParam(key, spec, raw[key]);
    else if (spec.default !== undefined) params[key] = structuredClone(spec.default);
    else if (spec.required) throw failure('template_param_missing', `Template ${template.name} needs --param ${key}=… (${spec.description ?? spec.type}).`);
  }
  return params;
}

/** `--param k=v` (repeatable) and `--params JSON` as one raw object. */
export function rawParams(flags) {
  const raw = {};
  if (flags.params !== undefined) {
    let parsed;
    try { parsed = JSON.parse(flags.params); } catch { throw failure('template_param_invalid', '--params takes a JSON object.'); }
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
export const fillPattern = (pattern, params) => String(pattern).replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/gu, (match, key) => {
  const value = params[key];
  return value === undefined ? '' : Array.isArray(value) ? value.join(', ') : String(value);
}).trim();

export const slugify = text => String(text).normalize('NFKD').replace(/[̀-ͯ]/gu, '').toLowerCase()
  .replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '');

/**
 * A session page's slug and title come from the session: the title param (or the repository
 * name and date), and a short digest of the session id so two sessions never share a slug.
 */
export function sessionIdentity({ id, title, repo, startedAt = new Date() }) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/u.test(id)) throw failure('session_id_invalid', 'A session id is 1-200 characters of letters, digits and . _ : -.');
  const day = startedAt.toISOString().slice(0, 10);
  const name = title?.trim() || `${repo ? basename(repo) : 'Session'} · ${day}`;
  const suffix = sha256(id).slice(0, 6);
  const stem = slugify(title?.trim() || (repo ? basename(repo) : 'session')).slice(0, 48 - 9) || 'session';
  return { slug: `${stem.replace(/-+$/u, '')}-${suffix}`.replace(/^-/u, 's-'), title: name.slice(0, 200) };
}

export const instancePath = (root, slug) => join(root, 'pages', slug, INSTANCE_FILE);
export const readInstance = (root, slug) => readJson(instancePath(root, slug), true);

/** Every instance in the workspace (pages/<slug>/instance.json). */
export async function listInstances(root) {
  const entries = await readdir(join(root, 'pages'), { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const out = [];
  for (const entry of entries.filter(item => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const instance = await readInstance(root, entry.name);
    if (instance?.format === INSTANCE_FORMAT) out.push({ slug: entry.name, ...instance });
  }
  return out;
}

/** The instance bound to an agent session id, or null. */
export async function findSessionInstance(root, sessionId) {
  return (await listInstances(root)).find(instance => instance.session?.id === sessionId) ?? null;
}

export const readPageManifest = (root, slug) => readJson(join(root, 'pages', slug, PAGE_MANIFEST_FILE), true);

/**
 * Where a page's Node modules (agent.mjs, setup.mjs, build.mjs, publish.mjs) and source live:
 * its template's code folder for an instance, otherwise pages/<slug>/ itself (supporting
 * declarative `tendril.json` pages with zero build/publish/agent shim files).
 */
export async function pageSource(root, slug) {
  const instance = await readInstance(root, slug);
  if (instance?.format === INSTANCE_FORMAT) {
    const templateRepo = instance.templateRepo ?? instance.session?.repo ?? undefined;
    const template = await loadTemplate(root, instance.template, { repoRoot: templateRepo });
    return instanceSource(template, instance, join(root, 'pages', slug, 'dist'));
  }
  const directory = join(root, 'pages', slug);
  const manifest = await readJson(join(directory, PAGE_MANIFEST_FILE), true);
  // A copied (or ejected) source page keeps building with the params it was created with.
  const origin = await readJson(join(directory, 'origin.json'), true);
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
export function hasPageModule(root, slug) {
  return existsSync(join(root, 'pages', slug, 'agent.mjs'))
    || existsSync(join(root, 'pages', slug, PAGE_MANIFEST_FILE))
    || existsSync(instancePath(root, slug));
}

async function importEsbuild(root) {
  const require = createRequire(join(root, 'package.json'));
  try {
    return await import(pathToFileURL(require.resolve('esbuild')).href);
  } catch {
    // Fall back to the pinned esbuild-wasm already shipped with @tendriller/tools so custom
    // build.mjs pages do not require installing a separate native esbuild binary.
    const { loadPageBuilder } = await import('./page-derivation.mjs');
    return (await loadPageBuilder()).esbuild;
  }
}

export async function importSharedKitModule(root, subpath) {
  const local = join(root, 'shared', subpath);
  if (existsSync(local)) return import(pathToFileURL(local).href);
  const spec = `@tendriller/kit/${subpath.replace(/\.mjs$/u, '')}`;
  try {
    const require = createRequire(join(root, 'package.json'));
    return await import(pathToFileURL(require.resolve(spec)).href);
  } catch (error) {
    if (process.env.TENDRIL_SEA_RUNTIME_DIR) {
      const seaRequire = createRequire(join(process.env.TENDRIL_SEA_RUNTIME_DIR, 'package.json'));
      return import(pathToFileURL(seaRequire.resolve(spec)).href);
    }
    throw error;
  }
}

// A template instance stores only its inputs. Its build declaration lives with
// the template code, including when a Git commit supplies the instance.
async function instanceSource(template, instance, output) {
  const directory = template.codeDirectory;
  const manifest = await readJson(join(directory, PAGE_MANIFEST_FILE), true);
  return { kind: 'instance', directory, output, instance, template,
    manifest: manifest?.format === PAGE_MANIFEST_FORMAT ? manifest : null };
}

async function pageSourceForDir(root, slug, dir) {
  const defaultDir = join(root, 'pages', slug);
  if (resolve(dir) === resolve(defaultDir)) return pageSource(root, slug);
  const instance = await readJson(join(dir, INSTANCE_FILE), true);
  if (instance?.format === INSTANCE_FORMAT) {
    const template = await loadTemplate(root, instance.template);
    return instanceSource(template, instance, join(defaultDir, 'dist'));
  }
  const manifest = await readJson(join(dir, PAGE_MANIFEST_FILE), true);
  const origin = await readJson(join(dir, 'origin.json'), true);
  return {
    kind: manifest?.format === PAGE_MANIFEST_FORMAT ? 'declarative' : 'source',
    directory: dir,
    output: join(defaultDir, 'dist'),
    instance: null,
    template: null,
    manifest: manifest?.format === PAGE_MANIFEST_FORMAT ? manifest : null,
    ...(origin?.format === INSTANCE_FORMAT ? { params: origin.params ?? {}, origin: { name: origin.template, version: origin.templateVersion } } : {}),
  };
}

/**
 * How pages/<slug> builds. `bundle`: the one pinned page build (page-derivation.mjs) for a
 * declarative tendril.json page or a build.mjs exporting `pageBuild = defineStandardBuild(...)`;
 * `copy`: no build step (the page's files, with index.html at the root); `external`: a custom
 * build.mjs `buildPage` (trust-only when published). `pageDir` is the folder the commit holds.
 */
async function pageBuildPlan(workspace, slug, context, pageDir = join(workspace.root, 'pages', slug)) {
  const source = await pageSourceForDir(workspace.root, slug, pageDir);
  const buildScript = join(source.directory, 'build.mjs');
  let declaration = null;
  if (existsSync(buildScript)) {
    const module = await import(pathToFileURL(buildScript).href);
    declaration = module.pageBuild ?? null;
    if (declaration?.format !== 'tendriller-standard-build/v1') {
      if (typeof module.buildPage !== 'function') throw failure('page_build_missing', `${buildScript} exports neither pageBuild (defineStandardBuild) nor buildPage.`);
      return { mode: 'external', reason: 'custom_build', source, publication: pagePublication(source.manifest?.publication), buildPage: module.buildPage };
    }
  } else if (!source.manifest) {
    if (existsSync(join(pageDir, 'index.html'))) return { mode: 'copy', label: slug, params: { root: 'page' }, source, pageDir };
    throw failure('page_build_missing', `pages/${slug} needs tendril.json, build.mjs, or an index.html.`);
  }
  const rawParams = (source.instance ? source.instance.params : source.params) ?? {};
  const manifestUpstream = source.manifest?.upstream ?? source.template?.manifest?.upstream ?? null;
  const params = manifestUpstream && !rawParams.upstream ? { ...rawParams, upstream: manifestUpstream } : rawParams;
  const template = source.instance ? { name: source.template.name, version: source.template.version } : source.origin;
  const { pageConfiguration } = await import('./page-derivation.mjs');
  const configuration = await pageConfiguration(context, {
    configuration: {
      ...(source.manifest?.starter ? { starter: source.manifest.starter } : {}),
      ...(source.manifest?.upstreamUrl ? { upstreamUrl: source.manifest.upstreamUrl } : {}),
      ...(declaration?.configuration ? declaration.configuration(context) : {}),
    },
    template, params,
  });
  const shared = join(workspace.root, 'shared');
  // The kit `@tendriller/kit/*` imports resolve to: the workspace's shared/ folder, else an installed
  // @tendriller/kit, else none (a page without kit imports).
  let sharedDir = existsSync(shared) ? shared : null;
  if (!sharedDir) { try { sharedDir = dirname(createRequire(join(workspace.root, 'package.json')).resolve('@tendriller/kit/page-build')); } catch { /* no kit installed */ } }
  if (!sharedDir && process.env.TENDRIL_SEA_RUNTIME_DIR) {
    const seaKit = join(process.env.TENDRIL_SEA_RUNTIME_DIR, 'node_modules', '@tendriller', 'kit');
    if (existsSync(seaKit)) sharedDir = seaKit;
  }
  const workerEntry = existsSync(join(source.directory, 'worker.mjs')) ? 'worker.mjs' : null;
  // Standalone modules: every *.mjs / *.js directly in each declared folder, in name order.
  const modules = [];
  for (const folder of declaration?.modules ?? []) {
    const entries = await readdir(join(source.directory, folder), { withFileTypes: true }).catch(() => []);
    modules.push(...entries.filter(item => item.isFile() && /\.(?:mjs|js)$/u.test(item.name)).map(item => `${folder}/${item.name}`).sort());
  }
  const copy = (declaration?.copy ?? []).filter(file => existsSync(join(source.directory, file)));
  const manifestPublication = source.manifest?.publication;
  const publication = {
    ...pagePublication(declaration?.publication),
    ...(manifestPublication == null ? {} : pagePublication(manifestPublication)),
  };
  return {
    mode: 'bundle', source, pageDir, label: declaration?.label ?? source.manifest?.title ?? source.manifest?.name ?? slug,
    publication,
    params: { entry: 'page.mjs', workerEntry, ...(declaration?.sharedRuntime ? { sharedRuntime: true, runtimeGroups: 1 } : declaration?.compactWorker ? { compactWorker: true } : { runtimeGroups: 1 }), ...(declaration?.compactPage && { compactPage:true }), configuration, html: { params, pageName: context.page.name ?? '' }, ...(modules.length ? { modules } : {}), ...(copy.length ? { copy } : {}) },
    collect: { workspaceRoot: workspace.root, pageDir, rootDir: source.directory, entry: 'page.mjs', workerEntry, sharedDir },
  };
}

function pagePublication(value) {
  if (typeof value === 'string') return { mode: value };
  if (value == null) return { mode: 'auto' };
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw failure('publication_mode_invalid', 'Publication must be a mode or a publication options object.');
  }
  return value;
}

async function buildExternalPage(workspace, page, plan) {
  const { build } = await importEsbuild(workspace.root);
  const { directory, output, instance, template, params, origin } = plan.source;
  const options = { bundle: build, root: pathToFileURL(directory + '/'), output: pathToFileURL(output + '/') };
  if (instance) Object.assign(options, { params: instance.params ?? {}, template: { name: template.name, version: template.version, digest: template.digest } });
  else if (params) Object.assign(options, { params, template: origin });
  return String(await plan.buildPage(page, options));
}

/**
 * Build pages/<slug> into its dist/. A standard or static page runs the one pinned page build
 * over the files a commit of the page folder would hold, so dist/ is byte-identical to what
 * `tendril source publish` derives; a custom build.mjs runs as written.
 */
export async function buildWorkspacePage(workspace, slug, { context, plan: suppliedPlan, branch, group, mode, sandbox, signal } = {}) {
  const page = context ?? await workspace.pageContext(slug, { signal });
  let plan;
  try { plan = suppliedPlan ?? await traceSpan('build:plan', () => pageBuildPlan(workspace, slug, page)); }
  catch (cause) {
    // Fails closed like the build itself: an unprepared page leaves no publishable dist/.
    await rm((await pageSource(workspace.root, slug)).output, { recursive: true, force: true });
    throw Object.assign(new Error(`pages/${slug} build failed; no publishable dist/ remains. ${cause.message}`, { cause }), { code: cause.code ?? 'page_build_failed' });
  }
  if (plan.mode === 'external') {
    const built = await buildExternalPage(workspace, page, plan);
    return { built, source: plan.source, context: page, build: { mode: 'external', verifiable: false, reason: plan.reason } };
  }
  const target = publicationTarget(plan, { branch, group, mode });
  const { usePortableBuild, buildPortablePage } = await import('./sandbox-build.mjs');
  if (sandbox !== false && !target.encrypted && usePortableBuild(plan)) {
    try {
      const build = await traceSpan('build:portable', () => buildPortablePage({ workspaceRoot: workspace.root, plan, context: page, signal }));
      return { built: plan.source.output, source: plan.source, context: page, build };
    } catch (err) {
      if (sandbox === true || !['sandbox_runtime_missing', 'sandbox_wasm_artifacts_missing'].includes(err?.code)) throw err;
    }
  }
  if (sandbox && !target.encrypted) {
    const { buildDirectoryWithSandboxWasm } = await import('./sandbox-directory-build.mjs');
    const res = await buildDirectoryWithSandboxWasm({
      pageDir: plan.pageDir,
      output: plan.source.output,
      workspaceRoot: workspace.root,
      configuration: plan.params?.configuration ?? null,
    });
    return {
      built: plan.source.output,
      source: plan.source,
      context: page,
      build: {
        mode: 'sandbox-wasm',
        verifiable: true,
        protocol: res.protocol,
        engine: res.engine,
        treeRoot: res.treeRoot,
        totalBytes: res.totalBytes,
        startup: res.startup,
        lint: res.lint,
      },
    };
  }
  if (target.encrypted) {
    const { buildTwoLayerPrivatePage, writePageOutput, pageStartupReport } = await import('./page-derivation.mjs');
    const built = await buildTwoLayerPrivatePage({
      workspaceRoot: workspace.root,
      pageDir: plan.pageDir,
      rootDir: plan.collect?.rootDir ?? plan.pageDir,
      entry: plan.params.entry ?? 'page.mjs',
      modules: plan.params.modules ?? [],
      copy: plan.params.copy ?? [],
      pageName: plan.params.html?.pageName ?? '',
      sharedDir: plan.collect?.sharedDir ?? null,
      configuration: plan.params.configuration,
      params: plan.params.html?.params ?? {},
      publication: plan.publication ?? {},
      paranoid: false,
    });
    await writePageOutput(plan.source.output, built.publicFiles);
    return {
      built: plan.source.output,
      source: plan.source,
      context: page,
      build: { mode: plan.mode, encrypted: true, engine: built.receipt.engine, authority: built.receipt.authority, verifiable: false, startup: pageStartupReport(built.publicFiles), encryptedFileCount: built.encryptedFiles.length },
    };
  }
  const { buildPageDirectory, pageStartupReport } = await import('./page-derivation.mjs');
  const { engine, files } = await traceSpan('build:directory', () => buildPageDirectory({ ...(plan.collect ?? { workspaceRoot: workspace.root, pageDir: plan.pageDir }), output: plan.source.output, mode: plan.mode, params: plan.params, label: plan.label }));
  return { built: plan.source.output, source: plan.source, context: page, build: { mode: plan.mode, verifiable: true, engine, startup: pageStartupReport(files) } };
}

/**
 * Initialize a page's host definition and Chronolog genesis data. Uses `setup.mjs` when present
 * for custom initialization, or falls back directly to `domain.mjs` + `@tendriller/kit` helpers
 * so declarative pages need no boilerplate `setup.mjs` shim.
 */
export async function initializeWorkspacePage(workspace, slug, { context, source, genesis = {}, signal, resume = false, publication } = {}) {
  const resolved = source ?? await pageSource(workspace.root, slug);
  try {
    return await initializePageSource(workspace, slug, { context, resolved, genesis, signal, publication });
  } catch (error) {
    if (!['APPLICATION_SCHEMA_INVALID', 'APPLICATION_SCHEMA_UNSUPPORTED'].includes(error?.code ?? error?.message)) throw error;
    const { pageSchemaError } = await import('./schema-diagnostic.mjs');
    throw await pageSchemaError(error, { directory: resolved.directory, slug, resume });
  }
}

async function initializePageSource(workspace, slug, { context, resolved, genesis, signal, publication }) {
  const page = context ?? await workspace.pageContext(slug, { signal });
  // Who anchors the page's log is fixed by its genesis: set it on the host before the log exists
  // (docs/TIME_AND_FINALITY.md; the host refuses a change once the log exists)
  if (genesis?.finality !== undefined) {
    await page.host.request('/log/finality', { method: 'PUT', body: { finality: genesis.finality }, ...(signal ? { signal } : {}) });
  }
  // The domain says only what a page log reads; anything else fails here by name
  const domainScript = join(resolved.directory, 'domain.mjs');
  const domain = existsSync(domainScript) ? assertPageDomain(await import(pathToFileURL(domainScript).href), { slug }) : null;
  const declared = await import('./page-groups.mjs').then(m => m.pageGroupDeclarations(workspace.root, slug));
  const groupsConfig = Object.keys(declared.groups).length ? { declarations: declared.groups, bindings: declared.bindings, imports: declared.imports } : null;
  const setupScript = join(resolved.directory, 'setup.mjs');
  if (existsSync(setupScript)) {
    const setup = await import(pathToFileURL(setupScript).href);
    return traceSpan('init:template-setup', () => setup.initializePage(page, groupsConfig ? { ...genesis, groups: groupsConfig } : genesis, publication));
  }
  if (!domain) {
    throw failure('page_init_missing', `pages/${slug} needs setup.mjs or domain.mjs to initialize.`);
  }
  const [{ prepareHost }, { initializePageData }] = await Promise.all([
    importSharedKitModule(workspace.root, 'helpers/prepare-host.mjs'),
    importSharedKitModule(workspace.root, 'helpers/page-data.mjs'),
  ]);
  const { browserFirst = false, ownerGrant, access, paranoid } = genesis;
  const prepared = await prepareHost(page, { definition: domain.definition });
  const initialized = await initializePageData(page, {
    imports: domain.imports,
    topics: domain.topics,
    ...(groupsConfig ? { groups: groupsConfig } : {}),
    browserFirst,
    ownerGrant,
    ...(access === undefined ? {} : { access }),
    paranoid,
  });
  const manifestPath = join(resolved.directory, 'tendril.json');
  if (initialized.dataInitialized && existsSync(manifestPath)) {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (manifest?.sandbox && typeof manifest.sandbox === 'object' && !Array.isArray(manifest.sandbox)) {
      const [{ openNativePage }, { provisionDeclarativeSandbox }] = await Promise.all([
        importSharedKitModule(workspace.root, 'native-page.mjs'),
        importSharedKitModule(workspace.root, 'helpers/wasm-os-setup.mjs'),
      ]);
      const owner = await openNativePage(page, {
        definition: domain.definition,
        imports: domain.imports,
        topics: domain.topics,
        derive: 'submitters',
      });
      try {
        // The host's shared copy of the OS image, as the Desktop's and Commons' setups name it
        await provisionDeclarativeSandbox(owner.app, manifest.sandbox, { callerDir: resolved.directory, host: page.host ?? null });
      } finally {
        await owner.close();
      }
    }
  }
  return { ...prepared, ...initialized };
}

/**
 * Attach to the running agent program when it holds this page open, or fall back to a transient
 * native page-log session when no supervisor is running (`OWNER_UNREACHABLE`) or the page is not
 * opened by the supervisor (`SUPERVISOR_PAGE_UNAVAILABLE`, e.g., agent-less / publish-only pages
 * living in a shared workspace alongside active agent pages).
 */
export async function attachOrOpenPageSession(workspace, slug, page, options = {}) {
  const { attachPage } = await import('./agent.mjs');
  const waitMs = typeof options.waitMs === 'number' && options.waitMs >= 0 ? options.waitMs : 60_000;
  const pollMs = typeof options.pollMs === 'number' && options.pollMs > 0 ? options.pollMs : 500;
  const deadline = Date.now() + waitMs;
  let noted = false;
  while (true) {
    try {
      return await (options.attachPage ?? attachPage)(workspace, slug, options);
    } catch (error) {
      if (error?.code !== 'OWNER_UNREACHABLE' && error?.code !== 'SUPERVISOR_PAGE_UNAVAILABLE') throw error;
      try {
        const openNative = options.openNativePage ?? (await importSharedKitModule(workspace.root, 'native-page.mjs')).openNativePage;
        const opened = await openNative(page, {});
        return { session: opened.session, detach: () => opened.close() };
      } catch (openErr) {
        if (openErr?.code !== 'BYTES_STORE_IN_USE' || Date.now() >= deadline) throw openErr;
        if (!noted) {
          noted = true;
          const note = `Waiting for agent service to finish opening "${slug}" (up to ${Math.max(1, Math.round(waitMs / 1000))}s)…\n`;
          if (typeof options.onWait === 'function') options.onWait(note);
          else process.stderr.write(note);
        }
        // Supervisor holds log.sqlite while finishing page startup; wait briefly and retry attachPage.
        await new Promise(resolve => setTimeout(resolve, pollMs));
        options.signal?.throwIfAborted();
      }
    }
  }
}

/** Best-effort auto-checkpoint of domains past `minDelta` settled entries since their last checkpoint. */
async function checkpointSessionIfDue(session, { domain = null, minDelta = 64 } = {}) {
  if (typeof session?.extensions?.call !== 'function') return [];
  if (minDelta > 0) {
    const status = await session.extensions.call('log.checkpointStatus', []).catch(() => null);
    if (!Array.isArray(status)) return [];
    const due = status.filter(s => (!domain || s.domain === domain) && ((s.tip ?? 0) - (s.checkpointed ?? 0)) >= minDelta);
    if (due.length === 0) return [];
    const out = [];
    for (const item of due) {
      const published = await session.extensions.call('log.checkpoint', [item.domain]).catch(() => []);
      if (Array.isArray(published)) out.push(...published);
    }
    return out;
  }
  return await session.extensions.call('log.checkpoint', domain ? [domain] : []);
}

/** Publish fresh domain checkpoint(s) for a workspace page so cold opens stay fast. */
export async function checkpointWorkspacePage(workspace, slug, { context, domain = null, minDelta = 0, attach = null, signal } = {}) {
  const page = context ?? await workspace.pageContext(slug, { signal });
  const owned = typeof attach === 'function'
    ? await attach(slug, page)
    : await attachOrOpenPageSession(workspace, slug, page, { signal });
  try {
    const checkpoints = await checkpointSessionIfDue(owned.session, { domain, minDelta });
    return { slug, id: page.id, checkpoints };
  } finally {
    await owned.detach();
  }
}

/**
 * Sign and upload the built pages/<slug>/dist/ as the page's next `release`. A
 * release built from the page's source passes its `derivation` (and the live `session` that
 * carries the derivation node to peers and the host mirror).
 */
export async function publishWorkspacePage(workspace, slug, { context, plan, source, session, derivation, branch, runtime, publicationMode, group, signal } = {}) {
  const resolved = source ?? await pageSource(workspace.root, slug);
  const page = context ?? await workspace.pageContext(slug, { signal });
  const target = publicationTarget(plan ?? await pageBuildPlan(workspace, slug, page), { branch, group, mode: publicationMode });
  if (target.encrypted) {
    return buildAndPublishWorkspacePage(workspace, slug, {
      context: page,
      branch,
      group,
      mode: publicationMode,
      ...(session ? { attach: async () => ({ session, detach: async () => {} }) } : {}),
      ...(derivation ? { derivation } : {}),
      signal,
    });
  }
  const publishScript = join(resolved.directory, 'publish.mjs');
  const options = {
    root: pathToFileURL(resolved.output + '/'),
    ...(session ? { session } : {}),
    ...(derivation ? { derivation, runtime } : {}),
    ...(branch ? { branch } : {}),
  };
  const { publishPage } = existsSync(publishScript)
    ? await import(pathToFileURL(publishScript).href)
    : await importSharedKitModule(workspace.root, 'publish.mjs');
  // A page with a log takes its release as a fact on the log: through the running agent program
  // when there is one, else through a transient native log session opened here.
  const hasLog = !session && typeof page.host?.request === 'function' && typeof (await traceSpan('publish:log-probe', () => page.host.request('/log/page', { signal })))?.logId === 'string';
  const published = !hasLog ? await traceSpan('publish:page', () => publishPage(page, options)) : await (async () => {
    const owned = await traceSpan('session:attach', () => attachOrOpenPageSession(workspace, slug, page, { signal }));
    try {
      const res = await traceSpan('publish:page', () => publishPage(page, { ...options, session: owned.session }));
      await traceSpan('checkpoint', () => checkpointSessionIfDue(owned.session, { minDelta: 64 })).catch(() => {});
      return res;
    }
    finally { await traceSpan('session:detach', () => owned.detach()); }
  })();
  if (derivation && published?.derivation !== derivation) {
    throw failure('publish_provenance_unsupported', `pages/${slug}'s publish.mjs predates source provenance; run tendril workspace upgrade and publish again.`);
  }
  return published;
}

/** Exported read-only view of a page's build plan (`mode`, `publication`, etc.). */
export async function inspectPageBuildPlan(workspace, slug, { context, signal } = {}) {
  const page = context ?? await workspace.pageContext(slug, { signal });
  return pageBuildPlan(workspace, slug, page);
}

/** Whether the page log is private, paranoid, and already has a public boot shell (`privatePub.meta`). */
async function readSessionPrivacyMeta(session) {
  if (typeof session?.extensions?.call === 'function') {
    try {
      const meta = await session.extensions.call('privatePub.meta', []);
      if (meta && typeof meta === 'object') {
        if (typeof meta.privateLog === 'boolean') {
          return {
            privateLog: meta.privateLog,
            paranoid: Boolean(meta.paranoid),
            hasPublicShell: typeof meta.hasPublicShell === 'boolean' ? meta.hasPublicShell : null,
          };
        }
      }
    } catch { /* fall back */ }
  }
  return { privateLog: null, paranoid: false, hasPublicShell: null };
}

// A connected auto build must know its log visibility before writing public files.
function needsPrivateRelease(plan, target, privacy) {
  if (target.encrypted) return true;
  if (plan.mode !== 'bundle' || target.mode !== 'auto') return false;
  if (privacy.privateLog === null)
    throw failure('publication_privacy_unknown', 'Could not determine whether the connected log is private.');
  return privacy.privateLog;
}

/** Resolve a group id or declared group label (`default`, 64-hex id, or label from `groups.status`), failing closed on unknown labels. */
export async function resolvePublicationGroup(session, rawGroup) {
  if (!rawGroup || rawGroup === 'default' || /^[0-9a-f]{64}$/u.test(rawGroup)) return rawGroup || 'default';
  let entries = [];
  if (typeof session?.extensions?.call === 'function') {
    entries = (await session.extensions.call('groups.status', []).catch(() => [])) ?? [];
  } else if (typeof session?.groups?.list === 'function') {
    const ids = await Promise.resolve(session.groups.list()).catch(() => []);
    entries = await Promise.all((ids ?? []).map(async id => ({
      id,
      label: (await Promise.resolve(session.groups.policy?.(id)).catch(() => null))?.label ?? null,
    })));
  }
  const match = entries.find(item => item?.label === rawGroup && /^[0-9a-f]{64}$/u.test(item?.id ?? ''));
  if (match) return match.id;
  throw failure('group_unknown', `Key group "${rawGroup}" is not a known declared group on this page (expected "default", a 64-hex group id, or a declared group label).`);
}

function publicationTarget(plan, { branch = 'main', group, mode } = {}) {
  if (typeof branch !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/u.test(branch)) {
    throw failure('publication_branch_invalid', 'Use a publication branch of 1–48 lowercase letters, digits, underscores or dashes, starting with a letter or digit.');
  }
  const declaredMode = (mode === 'auto' ? undefined : mode) ?? plan.publication?.mode ?? 'auto';
  const rawGroup = group ?? plan.publication?.branchGroups?.[branch] ?? plan.publication?.group ?? 'default';
  if (!['auto', 'public', 'encrypted'].includes(declaredMode)) {
    throw failure('publication_mode_invalid', 'Publication mode must be auto, public, or encrypted.');
  }
  if (typeof rawGroup !== 'string' || !rawGroup) {
    throw failure('group_unknown', 'Publication group must name a key group.');
  }
  if (declaredMode === 'public' && rawGroup !== 'default') {
    throw failure('publication_mode_conflict', 'A restricted publication group requires encrypted publication.');
  }
  const encrypted = declaredMode === 'encrypted' || rawGroup !== 'default';
  if (encrypted && plan.mode !== 'bundle') {
    throw failure('encrypted_publication_unsupported', 'Encrypted publication requires a standard bundled build.');
  }
  return { branch, group: rawGroup, mode: declaredMode, encrypted };
}

/** Build and publish a workspace page directly as a two-layer encrypted release. */
export async function publishEncryptedWorkspacePage(workspace, slug, { context, plan, session, branch, group, derivation, skipPublicShell = false, signal } = {}) {
  if (!session) throw failure('encrypted_publish_session_required', `Publishing ${slug} as an encrypted two-layer release requires an open Chronolog session.`);
  const page = context ?? await workspace.pageContext(slug, { signal });
  const selected = plan ?? await pageBuildPlan(workspace, slug, page);
  const target = publicationTarget(selected, { branch, group, mode: 'encrypted' });
  const privacy = await readSessionPrivacyMeta(session);
  return publishEncryptedPlan(workspace, page, selected, { session, target, privacy, skipPublicShell, derivation });
}

async function publishEncryptedPlan(workspace, page, plan, { session, target, privacy, skipPublicShell, derivation }) {
  if (!session || !privacy.privateLog) {
    throw failure('encrypted_publication_unsupported', 'Encrypted publication requires a connected session on a private log.');
  }
  const { buildTwoLayerPrivatePage, writePageOutput } = await import('./page-derivation.mjs');
  const { publishEncryptedPage } = await importSharedKitModule(workspace.root, 'publish.mjs');
  const { branch } = target;
  const group = await resolvePublicationGroup(session, target.group);
  const { paranoid } = privacy;
  const built = await buildTwoLayerPrivatePage({
    workspaceRoot: workspace.root,
    pageDir: plan.pageDir,
    rootDir: plan.collect?.rootDir ?? plan.pageDir,
    entry: plan.params.entry ?? 'page.mjs',
    modules: plan.params.modules ?? [],
    copy: plan.params.copy ?? [],
    pageName: plan.params.html?.pageName ?? '',
    sharedDir: plan.collect?.sharedDir ?? null,
    configuration: plan.params.configuration,
    params: plan.params.html?.params ?? {},
    publication: plan.publication ?? {},
    sourceDerivation: derivation,
    paranoid,
  });
  const hasPublicShell = privacy.hasPublicShell ?? Boolean((await session.releases?.().catch(() => null))?.main?.files?.['shell.mjs']);
  // Confidential branch names stay in the encrypted log. The public shell is always on main.
  const publishPublicShell = !skipPublicShell && (branch === 'main' || !hasPublicShell);
  if (publishPublicShell) await writePageOutput(plan.source.output, built.publicFiles);
  const published = await publishEncryptedPage(page, {
    session,
    publicRoot: publishPublicShell ? pathToFileURL(plan.source.output + '/') : null,
    encryptedFiles: built.encryptedFiles,
    externalBlobs: built.externalBlobs,
    entry: built.entry,
    css: built.css,
    params: built.encryptedParams,
    group,
    branch,
    derivation,
    runtime: 'tendriller-private-page-build/v1',
  });
  if (!paranoid) await checkpointSessionIfDue(session).catch(() => {});
  return { ...published, build: { mode: 'encrypted-two-layer', engine: built.receipt.engine, authority: built.receipt.authority, group, branch, paranoid, publicShellUpdated: publishPublicShell } };
}

/** A throwaway CAS: a page log's release names no derivation, so its build inputs are kept nowhere. */
async function scratchCas() {
  const { ContentAddressedStore, MemoryBytesStore } = await import('@chronolog/peer-session/log-service');
  return new ContentAddressedStore({ store: new MemoryBytesStore() });
}

/**
 * Build pages/<slug> from the commit just pushed (`commitFiles`: its regular files) and publish it
 * naming that build's derivation. On private pages (`privateLog !== false`), bundle builds default
 * to two-layer encrypted publication (generic public shell + preloaded shared deps in the page's
 * public `release`, bespoke app & assets as a key group's private release in its encrypted
 * `tendriller.releases` topic, the ciphertext kept as private content on the log).
 * Pass `publicationMode: 'public'` (or `publication: 'public'` in `defineStandardBuild`) to publish
 * a classic single-layer public `release` instead.
 */
export async function publishFromSource(workspace, slug, { session, repo, pageDir, commitSha, commitFiles, branch, group, publicationMode, skipPublicShell = false, signal } = {}) {
  const context = await workspace.pageContext(slug, { signal });
  const plan = await pageBuildPlan(workspace, slug, context, pageDir);
  const target = publicationTarget(plan, { branch, group, mode: publicationMode });
  if (plan.mode !== 'external') {
    const privacy = await readSessionPrivacyMeta(session);
    if (target.encrypted || (session && needsPrivateRelease(plan, target, privacy))) {
      if (!session || !privacy.privateLog) {
        throw failure('encrypted_publication_unsupported', 'Encrypted publication requires a connected session on a private log.');
      }
      const { derivation } = await repo.derivation({ ref: commitSha });
      return publishEncryptedPlan(workspace, context, plan, { session, target, privacy, skipPublicShell, derivation });
    }
    const { usePortableBuild, buildPortablePage } = await import('./sandbox-build.mjs');
    if (privacy.privateLog === false && usePortableBuild(plan)) {
      const build = await buildPortablePage({ workspaceRoot: workspace.root, plan, context, commitFiles, signal });
      const { derivation } = await repo.derivation({ ref: commitSha });
      const published = await publishWorkspacePage(workspace, slug, { context, plan, source: plan.source, session, derivation,
        branch, runtime: build.protocol, publicationMode, group, signal });
      if (published.treeRoot !== build.treeRoot) throw failure('publish_tree_mismatch', 'Published tree differs from the Oxc build.');
      return { ...published, build };
    }
    const { pinnedPageBuild, writePageOutput, PAGE_BUILD_PROTOCOL } = await import('./page-derivation.mjs');
    // On a page log a release names no derivation: the build is recorded in a scratch store only
    const buildCas = session?.cas ?? await repo.buildCas() ?? await scratchCas();
    const build = await pinnedPageBuild({ cas: buildCas, commitFiles, mode: plan.mode, collect: plan.collect ?? { workspaceRoot: workspace.root, pageDir: plan.pageDir }, params: plan.params });
    const { derivation } = await repo.derivation({ ref: commitSha, fn: build.fn, params: build.params, inputs: build.inputs });
    await writePageOutput(plan.source.output, build.files);
    const published = await publishWorkspacePage(workspace, slug, { context, plan, source: plan.source, session, derivation, branch, runtime: PAGE_BUILD_PROTOCOL, publicationMode, group, signal });
    if (published.treeRoot !== build.treeRoot) {
      throw failure('publish_tree_mismatch', `The published tree ${published.treeRoot} is not the pinned build's ${build.treeRoot}.`);
    }
    return { ...published, build: { mode: plan.mode, verifiable: true, fn: build.fn } };
  }
  const { derivation } = await repo.derivation({ ref: commitSha });
  await buildExternalPage(workspace, context, plan);
  const published = await publishWorkspacePage(workspace, slug, { context, plan, source: plan.source, session, derivation, branch, runtime: `tendril-cli/node-${process.versions.node}`, publicationMode, group, signal });
  return { ...published, build: { mode: 'external', verifiable: false, reason: plan.reason } };
}

/**
 * Build and publish an already-pushed commit from the page's self-hosted `source` repository
 * without synthesizing a new commit. Materializes the commit's files into a scratch directory under
 * `<workspace>/.tendriller/` (same depth as `pages/<slug>/`) so relative `../../shared/` imports
 * and workspace `node_modules/` resolve identically.
 */
export async function publishFromCommit(workspace, slug, { session, repo, branch, ref, commitSha, group, publicationMode, skipPublicShell, signal } = {}) {
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const summary = await repo.summary();
  const targetBranch = branch ?? (ref && ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref && !/^[0-9a-f]{40}$/u.test(ref) && !ref.startsWith('refs/') ? ref : summary.defaultBranch || 'main');
  const targetRef = commitSha ?? ref ?? `refs/heads/${targetBranch}`;
  const { commit, files } = await repo.readAllFiles(targetRef);
  const scratchBase = join(workspace.root, '.tendriller');
  await mkdir(scratchBase, { recursive: true });
  const scratch = await mkdtemp(join(scratchBase, `commit-${slug}-`));
  try {
    const commitFiles = new Map();
    for (const [path, { bytes }] of files) {
      const full = join(scratch, path);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, bytes);
      commitFiles.set(path, bytes);
    }
    const published = await publishFromSource(workspace, slug, { session, repo, pageDir: scratch, commitSha: commit.sha, commitFiles, branch: targetBranch, group, publicationMode, skipPublicShell, signal });
    return { slug, branch: targetBranch, commitSha: commit.sha, treeSha: commit.treeSha, treeHash: commit.treeHash, ...published };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

const timed = async (timings, label, run) => {
  const started = performance.now();
  reportProgress({ step: label });
  try { return await traceSpan(label, run); } finally { timings[label] = Math.round(performance.now() - started); }
};

export async function buildAndPublishWorkspacePage(workspace, slug, {
  context, branch, group, mode, bootstrap = false, derivation, skipPublicShell = false, sandbox, attach, signal, timings = {},
} = {}) {
  const page = context ?? await workspace.pageContext(slug, { signal });
  const plan = await pageBuildPlan(workspace, slug, page);
  return publishBuildPlan(workspace, slug, page, plan, { branch, group, mode, bootstrap, derivation, skipPublicShell, sandbox, attach, signal, timings });
}

function usesAutomaticPrivateRelease(plan, target) {
  // The generic encrypted shell cannot replace a custom Worker with app-specific extensions.
  return plan.mode === 'bundle' && target.mode === 'auto' &&
    (!plan.params.workerEntry || plan.publication.genericWorker === true);
}

async function publishBuildPlan(workspace, slug, page, plan, {
  branch, group, mode, bootstrap = false, derivation, skipPublicShell, sandbox, attach, signal, timings, built: preparedBuild,
}) {
  const target = publicationTarget(plan, { branch, group, mode });
  const probeLogId = async () => (typeof page.host?.request === 'function'
    ? (await traceSpan('publish:log-probe', () => page.host.request('/log/page', { signal })))?.logId ?? null
    : null);
  const publishStandard = async (session, overrides = {}) => {
    const outBranch = overrides.branch ?? branch;
    const outGroup = overrides.group ?? group;
    const outMode = overrides.mode ?? mode;
    if (preparedBuild && !overrides.forceRebuild) {
      const { writePageOutput } = await import('./page-derivation.mjs');
      await writePageOutput(plan.source.output, preparedBuild.files);
      if (session && preparedBuild.publish) {
        return timed(timings, 'publish', () => traceSpan('publish:page', () => preparedBuild.publish(session, outBranch)));
      }
    } else {
      await timed(timings, 'build', () => buildWorkspacePage(workspace, slug, {
        context: page, plan, branch: outBranch ?? target.branch, group: outGroup ?? target.group, mode: 'public', sandbox, signal,
      }));
    }
    return timed(timings, 'publish', () => publishWorkspacePage(workspace, slug, {
      context: page, plan, source: plan.source, session, branch: outBranch, group: outGroup, publicationMode: outMode, signal,
    }));
  };
  if (bootstrap) {
    if (!attach && await probeLogId()) {
      throw failure('bootstrap_not_needed', `pages/${slug} already has a page log. Run \`tendril page publish ${slug}\` without \`--bootstrap\` to publish its configured release.`);
    }
    const published = await publishStandard(undefined, { group: 'default', mode: 'public', forceRebuild: true });
    return {
      ...published,
      bootstrap: true,
      next: `Open ${page.page_url || slug} in the owner’s browser to create the page log and keys, then run \`tendril page publish ${slug}\` to switch to the encrypted release.`,
    };
  }
  const automatic = usesAutomaticPrivateRelease(plan, target);
  const standard = !target.encrypted && !automatic;
  if (!target.encrypted) {
    if (standard && !attach) return publishStandard();
    // A browser-first page has no log yet. Publish its initial bootstrap as before.
    if (!attach && !await probeLogId()) return publishStandard();
  } else if (!attach && typeof page.host?.request === 'function') {
    // An encrypted two-layer release cannot be sealed until the page log exists. Fail cleanly
    // with actionable guidance rather than crashing inside session attachment.
    if (!await probeLogId()) {
      throw failure(
        'browser_first_awaiting_owner',
        `pages/${slug} has no log yet (browser-first), so an encrypted release cannot be sealed yet. Run \`tendril page publish ${slug} --bootstrap\` to serve the initial owner-setup UI, open the page in the owner’s browser, then run \`tendril page publish ${slug}\` to publish the encrypted release.`,
        { awaitingOwnerInit: true },
      );
    }
  }
  const { withSession } = await import('./session.mjs');
  const attachOwner = attach ?? ((ref, options) => traceSpan('session:attach', () => attachOrOpenPageSession(workspace, ref, page, options)));
  return withSession(options => attachOwner(slug, options), async ({ session }) => {
    const privacy = standard ? null : await readSessionPrivacyMeta(session);
    if (standard || !needsPrivateRelease(plan, target, privacy)) {
      const result = await publishStandard(session);
      await traceSpan('checkpoint', () => checkpointSessionIfDue(session)).catch(() => {});
      return result;
    }
    if (sandbox === true && privacy.privateLog)
      throw failure('encrypted_sandbox_unsupported', 'The sandbox directory builder cannot produce an encrypted release. Omit --sandbox to use the private bundle builder.');
    return timed(timings, 'publish', () => publishEncryptedPlan(workspace, page, plan, {
      session, target, privacy, skipPublicShell, derivation,
    }));
  }, { signal });
}

/** Initialize and publish with the same owner when the template exposes its setup session. */
export async function initializeAndPublishWorkspacePage(workspace, slug, { context, genesis = {}, signal, resume = false, publish = true, timings = {} } = {}) {
  const page = context ?? await workspace.pageContext(slug, { signal });
  let preparation, published;
  const publication = publish ? {
    prepare() {
      preparation ??= (async () => {
        const plan = await pageBuildPlan(workspace, slug, page);
        const target = publicationTarget(plan, {});
        const { usePortableBuild } = await import('./sandbox-build.mjs');
        if (plan.mode !== 'bundle' || target.encrypted || usesAutomaticPrivateRelease(plan, target) || usePortableBuild(plan))
          return { plan };
        // Keep the built files in memory until setup has succeeded.
        const { buildPageFiles } = await import('./page-derivation.mjs');
        const built = await timed(timings, 'build', () => traceSpan('build:directory', () => buildPageFiles({
          ...plan.collect, mode: plan.mode, params: plan.params,
        })));
        // A custom publisher owns its disk inputs. Only the standard kit can
        // hash the in-memory outputs here and publish after setup succeeds.
        if (!existsSync(join(plan.source.directory, 'publish.mjs'))) {
          const kit = await importSharedKitModule(workspace.root, 'publish.mjs');
          if (kit.preparePagePublisher) return { plan, built: { ...built, publish: await kit.preparePagePublisher(page, built.files) } };
        }
        return { plan, built };
      })();
      void preparation.catch(() => {});
    },
    async publish(session) {
      await publishPrepared(async () => ({ session, detach: async () => {} }));
    },
  } : undefined;
  async function publishPrepared(attach, { bootstrap = false } = {}) {
    if (!preparation) {
      published = await buildAndPublishWorkspacePage(workspace, slug, { context: page, attach, bootstrap, signal, timings });
      return;
    }
    const { plan, built } = await preparation;
    published = await publishBuildPlan(workspace, slug, page, plan, { attach, bootstrap, signal, timings, built });
  }
  try {
    const initialized = await timed(timings, 'init', () => initializeWorkspacePage(workspace, slug, { context: page, genesis, signal, resume, publication }));
    if (publish && published === undefined) {
      await publishPrepared(undefined, { bootstrap: Boolean(genesis?.browserFirst && !initialized?.dataInitialized) });
    }
    return { initialized, published };
  } finally {
    await preparation?.catch(() => {});
  }
}

/**
 * Create a page from a template in one call: host page, instance record, genesis (this
 * agent creates the page keys), build and signed publication. Retrying the same call resumes
 * the same page (page creation keeps its intent; init, build and publish are idempotent).
 * A session page (`session`) gets its slug and title from the session and is reused when the
 * same session asks again.
 */
export async function createPageFromTemplate(workspace, { template: name, preset, slug, params: raw = {}, session, name: pageName, icon, themeColor, subdomain, agentHandle: pageAgentHandle, agentBio: pageAgentBio, publishOnly = false, repoRoot: givenRepoRoot, genesis = {}, publish = true, signal } = {}) {
  if (name === 'home') throw Object.assign(new Error('Home requires an account reservation. Run `tendril home init` for the owner setup link.'), {code:'home_setup_required', exit:64});
  const timings = {}, started = performance.now();
  const effectiveRepo = givenRepoRoot ?? session?.repo ?? detectRepoRoot();
  const template = await loadTemplate(workspace.root, name, { repoRoot: effectiveRepo, preset });
  if (genesis.access === undefined && !genesis.browserFirst && template.manifest.access) genesis = { ...genesis, access: template.manifest.access };
  if (session) {
    const existing = await findSessionInstance(workspace.root, session.id);
    if (existing) {
      const page = await workspace.page(existing.slug).catch(() => null);
      if (page && (!slug || slug === existing.slug)) {
        const bareUrl = bareUrlForPage(page);
        return { slug: existing.slug, id: page.id, page_url: page.page_url, ...(page.open_url ? { open_url: page.open_url } : {}), ...(bareUrl ? { bare_url: bareUrl } : {}), template: existing.template, session: existing.session, resumed: true };
      }
    }
  }
  let params = resolveParams(template, raw);
  let sessionRecord;
  if (session) {
    // The session names its page; a template's default title does not.
    const identity = sessionIdentity({ id: session.id, title: typeof raw.title === 'string' && raw.title ? raw.title : session.title, repo: session.repo ?? session.cwd });
    slug ??= identity.slug;
    if (Object.hasOwn(template.manifest.params, 'title') && !raw.title) params = { ...params, title: identity.title };
    sessionRecord = { id: session.id, ...(session.host ? { host: session.host } : {}), ...(session.cwd ? { cwd: session.cwd } : {}), ...(session.repo ? { repo: session.repo } : {}), startedAt: (session.startedAt ?? new Date()).toISOString() };
  }
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/u.test(slug)) throw failure('invalid_slug', 'Use a page slug of lowercase letters, digits and dashes (max 48), or pass --agent-session.');
  const folder = join(workspace.root, 'pages', slug);
  const prior = await readInstance(workspace.root, slug);
  if (prior && prior.template !== template.name) throw failure('page_instance_mismatch', `pages/${slug} is an instance of ${prior.template}, not ${template.name}.`);
  if (!prior) {
    const present = await readdir(folder).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    if (present.length) throw failure('page_folder_not_empty', `pages/${slug}/ already holds page source; choose another slug or continue that page.`);
  }
  const title = pageName ?? (template.manifest.page.name ? fillPattern(template.manifest.page.name, params) : '') ?? '';
  const hasAgentModule = existsSync(join(template.codeDirectory, 'agent.mjs'));
  const grantRole = (publishOnly || !hasAgentModule) ? 'operator' : undefined;
  const page = await timed(timings, 'create', () => workspace.createPage(slug, {
    name: (title || template.manifest.title).slice(0, 200),
    ...(grantRole ? { role: grantRole } : {}),
    ...(subdomain ? { subdomain } : {}),
    ...((icon ?? template.manifest.page.icon ?? template.manifest.icon) ? { icon: icon ?? template.manifest.page.icon ?? template.manifest.icon } : {}),
    ...((themeColor ?? template.manifest.page.themeColor) ? { theme_color: themeColor ?? template.manifest.page.themeColor } : {}),
    ...(pageAgentHandle !== undefined ? { agent_handle: pageAgentHandle } : {}),
    ...(pageAgentBio !== undefined ? { agent_bio: pageAgentBio } : {}),
  }, { signal }));
  const instance = prior ?? {
    format: INSTANCE_FORMAT, template: template.name, templateVersion: template.version, templateDigest: template.digest,
    ...(template.repoRoot ? { templateRepo: template.repoRoot } : {}),
    params, ...(sessionRecord ? { session: sessionRecord } : {}), createdAt: new Date().toISOString(),
  };
  await mkdir(folder, { recursive: true });
  if (!prior) await writeJson(instancePath(workspace.root, slug), instance);
  const bareUrl = bareUrlForPage(page);
  const result = { slug, id: page.id, page_url: page.page_url, ...(page.open_url ? { open_url: page.open_url } : {}), ...(bareUrl ? { bare_url: bareUrl } : {}), template: template.name, templateVersion: instance.templateVersion, params: instance.params, ...(instance.session ? { session: instance.session } : {}) };
  const context = await workspace.pageContext(slug, { signal });
  const { initialized, published } = await initializeAndPublishWorkspacePage(workspace, slug, { context, genesis, signal, resume: true, publish, timings });
  const effectiveAccess = initialized?.access ?? genesis?.access;
  const publicAccess = isPublicAccess(effectiveAccess);
  const accessField = publicAccess ? { access: effectiveAccess } : {};
  // --no-publish stops before build and publish only: `tendril page publish` needs the initialized page.
  if (!publish) return { ...result, ...accessField, creator: initialized.creator, timings: { ...timings, total: Math.round(performance.now() - started) }, next: `tendril page publish ${slug}` };
  timings.total = Math.round(performance.now() - started);
  // One-step publication must explain receiver status just like page publish.
  // Read the schema retained by initialization rather than evaluating source again.
  const declared = await readPreparedConversationDeclaration(workspace.paths?.pages, { id: page.id, initialized: true });
  await recordConversationDeclaration(workspace.root, slug, { pageId: page.id, declared }).catch(() => {});
  const conversationDelivery = await readConversationReport(workspace.root, slug, { pageId: page.id, declared });
  return { ...result, ...accessField, creator: initialized.creator, publicationId: published.publicationId ?? published.publicPublicationId, version: published.version ?? published.publicVersion, timings, conversationDelivery,
    next: publicAccess
      ? `${publicUrlGuidance({ access: effectiveAccess, bareUrl, hasOpenUrl: Boolean(page.open_url) })} Keep tendril agent run running: it admits the owner's browser and serves this page; it picks up the new page by itself.`
      : `Give the person ${page.open_url ? 'open_url (the owner-only first-open link; it lands on keyed page_url, the private address to bookmark)' : 'page_url (the keyed link for this private page)'} now. Keep tendril agent run running: it admits their browser and serves this page; it picks up the new page by itself.` };
}

/**
 * Bring instances up to date with their templates: rebuild and republish the UI when the
 * template digest changed (or `force`), and rebind the page log's topics to changed reducer
 * modules through the running agent program (`attach`) when the template's domain changed.
 */
export async function syncTemplateInstances(workspace, { slug, template: only, force = false, stdModules = false, attach, dryRun = false, signal } = {}) {
  const instances = (await listInstances(workspace.root)).filter(item => (!slug || item.slug === slug) && (!only || item.template === only));
  if (slug && !instances.length) throw failure('page_instance_unknown', `pages/${slug} is not a template instance.`);
  const results = [];
  for (const instance of instances) {
    const template = await loadTemplate(workspace.root, instance.template, { repoRoot: instance.templateRepo ?? instance.session?.repo ?? undefined });
    const outdated = template.digest !== instance.templateDigest;
    const entry = { slug: instance.slug, template: template.name, from: instance.templateVersion, to: template.version, outdated };
    if ((!outdated && !force && !stdModules) || dryRun) { results.push({ ...entry, action: outdated || stdModules ? 'would-sync' : 'current' }); continue; }
    if (!existsSync(join(workspace.paths.pages, (await workspace.page(instance.slug)).id, 'initialized.json'))) { results.push({ ...entry, action: 'skipped', reason: 'not_initialized' }); continue; }
    // Declared key groups follow the template too; removals stay planned until `tendril page groups <slug> --apply`.
    const pageGroups = await import('./page-groups.mjs');
    const declared = await pageGroups.pageGroupDeclarations(workspace.root, instance.slug);
    const reducers = attach ? await syncReducers(instance.slug, template, { attach, declared, stdModules, signal }) : { action: 'skipped', reason: 'agent_program_required' };
    const groups = attach && Object.keys(declared.groups).length
      ? (await pageGroups.pageGroupsCommand(workspace, instance.slug, { attach, declared, signal })).groups : [];
    const published = await buildAndPublishWorkspacePage(workspace, instance.slug, { attach, signal });
    await writeJson(instancePath(workspace.root, instance.slug), { ...instance, slug: undefined, templateVersion: template.version, templateDigest: template.digest, syncedAt: new Date().toISOString() });
    results.push({ ...entry, action: 'synced', reducers, ...(groups.length ? { groups } : {}), publicationId: published.publicationId ?? published.publicPublicationId, version: published.version ?? published.publicVersion });
  }
  return { instances: results };
}

/**
 * Bind every template topic whose module or imports differ from what the page's log binds now
 * (`log.bindings`), through the owner's `log.bind`. A template topic the log does not have yet is
 * bound into the log's default domain.
 * Every binding pins the owner's standard modules (`chronolog/*`), so `stdModules` rebinds the
 * page's topics to them where the log still pins older ones.
 */
async function syncReducers(slug, template, { attach, declared, stdModules = false, signal }) {
  const domain = await import(pathToFileURL(join(template.codeDirectory, 'domain.mjs')).href);
  const imports = Object.fromEntries(Object.entries(domain.imports ?? {}).filter(([, source]) => typeof source === 'string'));
  const { ContentAddressedStore, MemoryBytesStore, seedStandardModules } = await import('@chronolog/peer-session/log-service');
  // What each import is by content address, as the log names it
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const standard = await seedStandardModules(cas);
  const local = {};
  for (const [specifier, source] of Object.entries(imports)) local[specifier] = `cas:sha256-${await cas.put(new TextEncoder().encode(source), [], 'public')}`;
  const owned = await attach(slug, { signal });
  try {
    const bindings = await logBindings(owned.session);
    const live = liveReducerState(bindings);
    // Control topics (names that start with `$`) are not topics of a page log
    // A null module reserves a slot for a runtime-owned binding, including
    // derivation grants. Template sync must never replace it with a null module.
    const declarations = Object.entries(declared.defaultTopics ?? domain.topics ?? {});
    const reserved = new Set(declarations.filter(([,b]) => b.module === null).map(([name])=>name));
    const declaredTopics = Object.fromEntries(declarations
      .filter(([topic]) => !topic.startsWith('$') && !reserved.has(topic)).map(([topic, b]) => [topic, { module: b.module, ...(b.config === undefined ? {} : { config:b.config }), ...(b.export && b.export !== 'default' ? { export: b.export } : {}) }]));
    const changedImports = Object.keys(local).filter(specifier => live.imports[specifier] !== local[specifier]).sort();
    const sameTopic = (a, b) => a?.module === b?.module && (a?.export ?? 'default') === (b?.export ?? 'default');
    const changedTopics = Object.keys(declaredTopics).filter(topic => changedImports.length > 0 || !sameTopic(live.topics[topic], declaredTopics[topic])).sort();
    const staleStandard = stdModules ? Object.keys(standard).filter(specifier => specifier in live.imports && live.imports[specifier] !== standard[specifier]).sort() : [];
    const extra = staleStandard.length ? { standardModules: staleStandard } : {};
    // Topics the template does not declare keep their module; rebinding them only refreshes the standard modules they pin
    const topics = staleStandard.length ? { ...live.topics, ...declaredTopics } : Object.fromEntries(changedTopics.map(topic => [topic, declaredTopics[topic]]));
    for (const name of reserved) delete topics[name];
    if (!Object.keys(topics).length) return { action: 'current', ...extra };
    for (const specifier of changedImports) {
      const checked = await checkReducerModule({ specifier, source: imports[specifier] });
      if (!checked.ok) throw failure('reducer_dry_run_failed', `Template ${template.name} reducer ${specifier} failed its dry run: ${checked.error}. Nothing was published.`, 1);
    }
    // Reducer bytes and bindings travel in one owner call (`commands`), so this works through `tendril agent run`.
    // A rejected binding must leave the published UI and instance digest intact.
    const { bound } = await publishReducers(owned.session, { sources: Object.fromEntries(changedImports.map(specifier => [specifier, imports[specifier]])), topics });
    return { action: bound > 0 ? 'published' : 'current', imports: changedImports, topics: changedTopics, bound, ...extra };
  } finally { await owned.detach(); }
}

/** Scaffold a template: a manifest-only variant (`extendsName`) or a copy of another template's source (`from`), in workspace `templates/` or repo `.tendriller/templates/`. */
export async function scaffoldTemplate(root, name, { from, extendsName, title, description, repoRoot } = {}) {
  if (!NAME.test(name ?? '')) throw failure('template_name_invalid', 'Name the template with lowercase letters, digits and dashes (max 48).');
  const resolvedRepo = repoRoot ? resolve(repoRoot) : null;
  const inRepo = Boolean(resolvedRepo && resolvedRepo !== resolve(root));
  const targetParent = inRepo ? repoTemplatesDir(resolvedRepo) : templatesDir(root);
  const directory = join(targetParent, name);
  const displayRel = inRepo ? join(REPO_TEMPLATES_SUBDIR, name) : join('templates', name);
  if (existsSync(directory)) throw failure('template_exists', `${displayRel} already exists.`);
  if (!!from === !!extendsName) throw failure('template_base_required', 'Use --extends BASE for a variant that reuses BASE\'s source, or --from BASE to copy BASE\'s source into a new template.');
  const base = await loadTemplate(root, from ?? extendsName, { repoRoot: resolvedRepo });
  await mkdir(directory, { recursive: true });
  if (from) {
    for (const entry of await readdir(base.codeDirectory)) if (!SKIP.has(entry) && entry !== TEMPLATE_FILE) await cp(join(base.codeDirectory, entry), join(directory, entry), { recursive: true, errorOnExist: true, force: false });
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
  return { ...summary(template), directory: displayRel, next: from
    ? `Customize ${displayRel}/ (index.html, page.mjs, domain.mjs, template.json choose hints), verify the rendered UI at desktop & phone widths, then run tendril session start --handle <name> --template ${name} (or tendril page new <slug> --handle <name> --template ${name}).`
    : `Edit ${displayRel}/${TEMPLATE_FILE} (params defaults, choose hints, page icon/themeColor), then run tendril session start --handle <name> --template ${name}.` };
}

/**
 * Copy a template's source into pages/<slug>/ as a source page (the npm kit's `setup.mjs new`, or an
 * ejected instance) and record where it came from in pages/<slug>/origin.json; its build
 * keeps those params. The folder must be empty apart from an instance.json being ejected.
 */
export async function copyTemplateToPage(root, slug, name, { params: raw = {}, resolved, session, repoRoot } = {}) {
  const template = await loadTemplate(root, name, { repoRoot });
  const params = resolved ?? resolveParams(template, raw);
  const folder = join(root, 'pages', slug);
  await mkdir(folder, { recursive: true });
  for (const entry of await readdir(template.codeDirectory)) if (!SKIP.has(entry) && entry !== TEMPLATE_FILE) await cp(join(template.codeDirectory, entry), join(folder, entry), { recursive: true, errorOnExist: true, force: false });
  const origin = { format: INSTANCE_FORMAT, template: template.name, templateVersion: template.version, templateDigest: template.digest, ...(template.repoRoot ? { templateRepo: template.repoRoot } : {}), params, copiedAt: new Date().toISOString(), ...(session ? { session } : {}) };
  await writeJson(join(folder, 'origin.json'), origin);
  return { template, params, origin };
}

/** Copy an instance's template source into pages/<slug>/ so this one page can diverge. */
export async function ejectInstance(root, slug) {
  const source = await pageSource(root, slug);
  if (source.kind !== 'instance') throw failure('page_instance_unknown', `pages/${slug} is not a template instance.`);
  const { origin } = await copyTemplateToPage(root, slug, source.template.name, { resolved: source.instance.params ?? {}, session: source.instance.session, repoRoot: source.instance.templateRepo ?? source.instance.session?.repo });
  await rm(instancePath(root, slug));
  return { slug, ejected: true, from: { template: origin.template, version: origin.templateVersion }, params: origin.params,
    next: `pages/${slug}/ now holds its own source and no longer follows ${origin.template}; its build keeps the params in origin.json.` };
}

/** Template, version and instances for one template. */
export async function describeTemplate(root, name, { repoRoot } = {}) {
  const template = await loadTemplate(root, name, { repoRoot });
  const instances = (await listInstances(root)).filter(item => item.template === name)
    .map(item => ({ slug: item.slug, version: item.templateVersion, current: item.templateDigest === template.digest, ...(item.session ? { session: item.session.id } : {}) }));
  return { ...summary(template), digest: template.digest, source: relative(root, template.codeDirectory), chain: template.chain, page: template.manifest.page, instances };
}
