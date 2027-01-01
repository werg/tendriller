// Page templates as data: what their settings take, and the source of a page that starts as a copy of one, for the
// CLI (tools/cli/lib/template-registry.ts) and for the host's hosted connections (server/src/shell/runner.ts).
import { isJsonRecord } from './json.ts';

/** The format of `origin.json`, in the source of a page that was copied from a template: which one, and its settings. */
export const INSTANCE_FORMAT = 'tendriller-page-instance/v1';

const failure = (code: string, message: string): Error & { code: string; exit: number } => Object.assign(new Error(message), { code, exit: 64 });

/** One template param as `template.json` declares it. */
export interface ParamSpec {
  type: 'string' | 'number' | 'boolean' | 'list';
  default?: unknown;
  description?: string;
  required?: boolean;
  enum?: unknown[];
  maxLength?: number;
}

/** A value for a `{{name}}` place in a page's HTML. Recorded builds and Home releases are remade with it: the bytes stay as they are. */
export const escapeTemplateText = (value: unknown): string =>
  String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Resolved param values, by name. */
export type TemplateParams = Record<string, unknown>;

/** `raw` as `spec` takes it, from JSON or from text. */
export function coerceParam(key: string, spec: ParamSpec, raw: unknown, where = 'param'): unknown {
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

/** Defaults, then `raw`. Unknown and missing required settings fail. */
export function templateParams(name: string, specs: Readonly<Record<string, ParamSpec>>, raw: Readonly<Record<string, unknown>> = {}): TemplateParams {
  const unknown = Object.keys(raw).filter(key => !Object.hasOwn(specs, key));
  if (unknown.length) throw failure('template_param_unknown', `Template ${name} has no param ${unknown.join(', ')}. It takes: ${Object.keys(specs).join(', ') || 'none'}.`);
  const params: TemplateParams = {};
  for (const [key, spec] of Object.entries(specs)) {
    if (Object.hasOwn(raw, key)) params[key] = coerceParam(key, spec, raw[key]);
    else if (spec.default !== undefined) params[key] = structuredClone(spec.default);
    else if (spec.required) throw failure('template_param_missing', `Template ${name} needs --param ${key}=… (${spec.description ?? spec.type}).`);
  }
  return params;
}

/** Replace `{{param}}` in a page-name pattern (plain text). */
export const fillPattern = (pattern: unknown, params: TemplateParams): string =>
  String(pattern).replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/gu, (_match, key: string) => {
    const value = params[key];
    return value === undefined ? '' : Array.isArray(value) ? value.join(', ') : String(value);
  }).trim();

/** A template, with everything a copy of it needs. */
export interface PageTemplate {
  readonly name: string;
  readonly version: string;
  readonly digest: string;
  readonly title: string;
  readonly description: string;
  readonly choose: readonly string[];
  readonly params: Readonly<Record<string, ParamSpec>>;
  /** Its text files by path. */
  readonly files: Readonly<Record<string, string>>;
}

/** The files of a page called `pageName` that starts as a copy of `template`. */
export function templateFiles(template: PageTemplate, raw: Readonly<Record<string, unknown>>, pageName: string, copiedAt: string): Record<string, string> {
  const named = pageName !== '' && Object.hasOwn(template.params, 'title') ? { title: pageName, ...raw } : raw;
  const origin = { format: INSTANCE_FORMAT, template: template.name, templateVersion: template.version, templateDigest: template.digest, params: templateParams(template.name, template.params, named), copiedAt };
  return { ...template.files, 'origin.json': `${JSON.stringify(origin, null, 2)}\n` };
}

/** What `origin.json` says of a page: its template and settings. Null where the page has none. */
export function readOrigin(text: string | undefined): { readonly template: { readonly name: string; readonly version: unknown }; readonly params: TemplateParams } | null {
  let read: unknown;
  try { read = JSON.parse(text ?? 'null'); } catch { return null; }
  if (!isJsonRecord(read) || read.format !== INSTANCE_FORMAT || typeof read.template !== 'string') return null;
  return { template: { name: read.template, version: read.templateVersion }, params: isJsonRecord(read.params) ? read.params : {} };
}
