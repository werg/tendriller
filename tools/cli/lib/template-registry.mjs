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
  (existsSync(join(dir, PAGE_MANIFEST_FILE)) && (existsSync(join(dir, 'domain.mjs')) || existsSync(join(dir, 'setup.mjs')) || existsSync(join(dir, 'page.mjs'))))
  || (CODE_FILES.every(file => existsSync(join(dir, file))) && (existsSync(join(dir, 'setup.mjs')) || existsSync(join(dir, 'domain.mjs'))));
const SKIP = new Set(['dist', 'node_modules', '.DS_Store']);
export const failure = (code, message, exit = 64) => Object.assign(Error(message), { code, exit });
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export async function readJson(path, optional = false) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw failure('template_state_invalid', `${path} is not valid JSON.`, 1);
    throw error;
  }
}
export async function writeJson(path, value) {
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

/**
 * @param {any} workspaceRoot
 * @param {{ repoRoot?: any, builtinOnly?: boolean }} [options]
 */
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

/**
 * @param {any} workspaceRoot
 * @param {any} name
 * @param {{ repoRoot?: any, builtinOnly?: any }} [options]
 */
function findTemplateLocation(workspaceRoot, name, { repoRoot, builtinOnly } = {}) {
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
 * @param {any} workspaceRoot
 * @param {{ repoRoot?: any, builtinOnly?: any }} [options]
 */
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
 * @param {any} workspaceRoot
 * @param {any} name
 * @param {{ repoRoot?: any, preset?: any, builtinOnly?: any, resolving?: any }} [options]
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

/**
 * SHA-256 over the relative path and bytes of every file in every template of `chain`.
 * @param {any} root
 * @param {any} chain
 * @param {{ chainDirs?: any }} [options]
 */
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
export const fillPattern = (pattern, params) => String(pattern).replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/gu, (_match, key) => {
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

/** The runtime a page built in this workspace now would load; undefined in one without a kit. */
export async function workspaceRuntime(root) {
  try { return JSON.parse(await readFile(join(root, 'composition.json'), 'utf8')).runtime; }
  catch (error) { if (/** @type {any} */ (error).code === 'ENOENT') return undefined; throw error; }
}

/** Whether publishing an instance again would change it: its template or the runtime under it moved on. */
export const instanceOutdated = (instance, template, runtime) =>
  template.digest !== instance.templateDigest || (runtime !== undefined && runtime !== instance.runtime);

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


/**
 * Where a kit module resolves: the workspace's own install first, then the standalone binary's, then
 * the kit installed beside this CLI (the global agent store of a machine that only connected has none).
 */
export function resolveKit(root, subpath) {
  const spec = `@tendriller/kit/${subpath}`, sea = process.env.TENDRIL_SEA_RUNTIME_DIR;
  let missing;
  for (const from of [join(root, 'package.json'), ...(sea ? [join(sea, 'package.json')] : []), import.meta.url]) {
    try { return createRequire(from).resolve(spec); } catch (error) { missing ??= error; }
  }
  throw missing;
}

export async function importSharedKitModule(root, subpath) {
  const local = join(root, 'shared', subpath);
  return import(pathToFileURL(existsSync(local) ? local : resolveKit(root, subpath.replace(/\.mjs$/u, ''))).href);
}


export async function instanceSource(template, instance, output) {
  const directory = template.codeDirectory;
  const manifest = await readJson(join(directory, PAGE_MANIFEST_FILE), true);
  return { kind: 'instance', directory, output, instance, template,
    manifest: manifest?.format === PAGE_MANIFEST_FORMAT ? manifest : null };
}

/**
 * Scaffold a template: a manifest-only variant (`extendsName`) or a copy of another template's source (`from`), in workspace `templates/` or repo `.tendriller/templates/`.
 * @param {any} root
 * @param {any} name
 * @param {{ from?: any, extendsName?: any, title?: any, description?: any, repoRoot?: any }} [options]
 */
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
 * @param {any} root
 * @param {any} slug
 * @param {any} name
 * @param {{ params?: Record<string, any>, resolved?: any, session?: any, repoRoot?: any }} [options]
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

/**
 * Template, version and instances for one template.
 * @param {any} root
 * @param {any} name
 * @param {{ repoRoot?: any }} [options]
 */
export async function describeTemplate(root, name, { repoRoot } = {}) {
  const template = await loadTemplate(root, name, { repoRoot });
  const runtime = await workspaceRuntime(root);
  const instances = (await listInstances(root)).filter(item => item.template === name)
    .map(item => ({ slug: item.slug, version: item.templateVersion, current: !instanceOutdated(item, template, runtime), ...(item.session ? { session: item.session.id } : {}) }));
  return { ...summary(template), digest: template.digest, source: relative(root, template.codeDirectory), chain: template.chain, page: template.manifest.page, instances };
}
