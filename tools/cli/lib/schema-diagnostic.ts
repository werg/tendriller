import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';
import type { AnyNode, CallExpression, Identifier, Literal, Property } from 'acorn';

export interface Hint {
  path: string;
  rule: string;
  example: string;
}

export interface SchemaDetails {
  file: string;
  line: number;
  column: number;
  member?: string;
  kind?: string;
  path?: string;
  rule?: string;
  example?: string;
}

const SCHEMA_CODES = new Set(['APPLICATION_SCHEMA_INVALID', 'APPLICATION_SCHEMA_UNSUPPORTED']);
const MAX_SOURCE_BYTES = 256 * 1024;
const pointer = (base: string, segment: string | number): string => `${base}/${String(segment).replaceAll('~', '~0').replaceAll('/', '~1')}`;

const keyOf = (property: AnyNode | null | undefined): string | null => property?.type === 'Property' && !property.computed
  ? property.key.type === 'Identifier'
    ? property.key.name
    : typeof (property.key as Literal).value === 'string'
      ? ((property.key as Literal).value as string)
      : null
  : null;

const nameOf = (call: AnyNode | undefined): string | undefined => {
  if (call?.type !== 'CallExpression') return undefined;
  const callee = call.callee as { name?: string; computed?: boolean; property?: { name?: string } };
  return callee.name ?? (!callee.computed ? callee.property?.name : undefined);
};

const fieldsOf = (node: AnyNode | null | undefined): Map<string, AnyNode> | null => {
  if (node?.type !== 'ObjectExpression') return null;
  const keys = node.properties.map(keyOf);
  // A spread, computed key, or duplicate can change the value at runtime.
  if (keys.some(key => key === null) || new Set(keys).size !== keys.length) return null;
  return new Map(node.properties.map((p, index) => [keys[index] as string, (p as Property).value as AnyNode]));
};

/**
 * The first schema keyword under `node` the validator would refuse, if the source shows it.
 * `budget` tracks nodes read so far.
 */
function hintForSchema(
  node: AnyNode | null | undefined,
  path: string,
  budget: { count: number },
  depth = 0,
): Hint | undefined {
  if (++budget.count > 256 || depth > 16) return { path, rule: 'The input schema is too deeply nested or has too many schema nodes.', example: 'Split large inputs into smaller command or query schemas.' };
  const fields = fieldsOf(node);
  if (!fields) return undefined;
  const bad = (key: string, rule: string, example: string): Hint => ({ path: pointer(path, key), rule, example });
  const descend = (key: string, value: AnyNode | undefined): Hint | undefined => hintForSchema(value, pointer(path, key), budget, depth + 1);
  const description = fields.get('description');
  if (description?.type === 'Literal' && typeof description.value !== 'string')
    return bad('description', 'A schema description must be a string.', '{"description":"An optional label"}');
  const anyOf = fields.get('anyOf');
  if (anyOf) {
    if (anyOf.type === 'ArrayExpression') {
      if (!anyOf.elements.length || anyOf.elements.length > 16)
        return bad('anyOf', 'anyOf requires 1 to 16 alternatives.', '{"anyOf":[{"type":"null"},{"type":"string"}]}');
      for (const [index, alt] of anyOf.elements.entries()) {
        const found = hintForSchema(alt, pointer(pointer(path, 'anyOf'), index), budget, depth + 1);
        if (found) return found;
      }
    }
    const extra = [...fields.keys()].find(key => !['description', 'anyOf'].includes(key));
    if (extra) return bad(extra, 'Put type-specific keywords inside an anyOf alternative, not beside anyOf.', '{"anyOf":[{"type":"null"},{"type":"string"}]}');
    return undefined;
  }

  const typeNode = fields.get('type');
  if (typeNode && typeNode.type !== 'Literal' && typeNode.type !== 'ArrayExpression') return undefined;
  const type = (typeNode as { value?: unknown } | undefined)?.value as string;
  const allowed: Record<string, string[]> = {
    string: ['minLength', 'maxLength', 'enum'],
    integer: ['minimum', 'maximum'], number: ['minimum', 'maximum'],
    boolean: [], null: [],
    array: ['items', 'minItems', 'maxItems'],
    object: ['properties', 'required', 'additionalProperties'],
  };
  if (!Object.hasOwn(allowed, type)) return bad('type', 'Choose one supported type or use anyOf for alternatives.', '{"anyOf":[{"type":"null"},{"type":"string"}]}');
  if ((type === 'integer' || type === 'number') && fields.has('enum'))
    return bad('enum', 'Numeric enums are unsupported. Use string enums, or minimum and maximum for a numeric range.', '{"type":"integer","minimum":1,"maximum":5}');
  if (type === 'string') {
    const values = fields.get('enum');
    if (values?.type === 'ArrayExpression' && (!values.elements.length || values.elements.length > 256 ||
      values.elements.some(item => item?.type === 'Literal' && typeof item.value !== 'string')))
      return bad('enum', 'A string enum must contain 1 to 256 string values.', '{"type":"string","enum":["small","large"]}');
  }
  if (type === 'object') {
    const properties = fields.get('properties');
    if (!properties || ['Literal', 'ArrayExpression'].includes(properties.type))
      return bad('properties', 'An object schema must declare a properties object, even if it is empty.', '{"type":"object","properties":{}}');
    const additional = fields.get('additionalProperties');
    if (additional?.type === 'Literal' && additional.value !== false)
      return bad('additionalProperties', 'Additional properties must be forbidden.', '{"type":"object","properties":{},"additionalProperties":false}');
    for (const [name, value] of fieldsOf(properties) ?? []) {
      const found = hintForSchema(value, pointer(pointer(path, 'properties'), name), budget, depth + 1);
      if (found) return found;
    }
  }
  if (type === 'array') {
    if (!fields.has('items')) return bad('items', 'An array schema must declare the item schema.', '{"type":"array","items":{"type":"string"}}');
    const found = descend('items', fields.get('items'));
    if (found) return found;
  }
  const extra = [...fields.keys()].find(key => !['description', 'type', ...(allowed[type] ?? [])].includes(key));
  if (extra) return bad(extra, `This keyword is not supported on a ${type} schema.`, `Keep only type, description${allowed[type]?.length ? `, and ${allowed[type]!.join(', ')}` : ''}.`);
  return undefined;
}

/** The nodes around `offset`, outermost first. */
function containingNodes(node: AnyNode, offset: number, chain: AnyNode[] = []): AnyNode[] {
  if (!node?.type || offset < node.start || offset >= node.end) return chain;
  const next = [...chain, node];
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      const candidate = child as AnyNode | null | undefined;
      if (candidate?.type && offset >= candidate.start && offset < candidate.end) return containingNodes(candidate, offset, next);
    }
  }
  return next;
}

async function sourceDetails(error: { stack?: string }, directory: string): Promise<SchemaDetails | undefined> {
  const root = await realpath(directory);
  const matches = String(error.stack ?? '').split('\n').slice(1, 21)
    .map(line => /(?:\(|\s)(file:\/\/[^\s)]+):(\d+):(\d+)\)?$/u.exec(line))
    .filter((m): m is RegExpExecArray => Boolean(m));
  for (const match of matches) {
    const url = match[1];
    if (!url) continue;
    const file = await realpath(fileURLToPath(url)).catch(() => null);
    const sourcePath = file && relative(root, file);
    if (!sourcePath || isAbsolute(sourcePath) || sourcePath === '..' || sourcePath.startsWith(`..${sep}`) ||
      !/\.[cm]?js$/u.test(sourcePath) || sourcePath.split(sep).includes('node_modules')) continue;
    const location: SchemaDetails = { file: sourcePath.split(sep).join('/'), line: Number(match[2]), column: Number(match[3]) };
    const handle = await open(file as string, 'r');
    try {
      const stats = await handle.stat();
      if (!stats.isFile() || stats.size > MAX_SOURCE_BYTES) return location;
      const buffer = Buffer.alloc(stats.size);
      const { bytesRead } = await handle.read(buffer, 0, stats.size, 0);
      const source = buffer.toString('utf8', 0, bytesRead);
      const rows = source.split(/(?<=\n)/u);
      if (location.line < 1 || location.line > rows.length) return location;
      const offset = rows.slice(0, location.line - 1).reduce((sum, row) => sum + row.length, 0) + location.column - 1;
      const tree = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
      const chain = containingNodes(tree, offset);
      const index = chain.findLastIndex(node => ['defineCommand', 'defineQuery', 'defineApplication'].includes(nameOf(node) as string));
      if (index < 0) return location;
      const call = chain[index] as CallExpression, fields = fieldsOf(call.arguments[0]), callName = nameOf(call);
      if (callName === 'defineApplication') {
        for (const section of ['commands', 'queries']) {
          for (const [name, definition] of fieldsOf(fields?.get(section)) ?? []) {
            const input = fieldsOf(definition)?.get('input');
            if (!input) continue;
            const found = hintForSchema(input, pointer(pointer(pointer('', section), name), 'input'), { count: 0 });
            if (found) return { ...location, member: name, kind: section === 'commands' ? 'command' : 'query', ...found };
          }
        }
        return location;
      }
      const kind = callName === 'defineCommand' ? 'command' : 'query';
      const parent = chain[index - 1];
      const member = ((parent as { value?: unknown } | undefined)?.value === call ? keyOf(parent) : null) ??
        (parent?.type === 'VariableDeclarator' && parent.init === call ? (parent.id as Partial<Identifier>).name : undefined);
      const base = member ? pointer(pointer(pointer('', kind === 'command' ? 'commands' : 'queries'), member), 'input') : '/input';
      const found = hintForSchema(fields?.get('input'), base, { count: 0 });
      return { ...location, kind, ...(member ? { member } : {}), ...(found ?? { path: base }) };
    } catch { return location; }
    finally { await handle.close(); }
  }
  return undefined;
}

/** Add local source hints only after the actual Chronolog validator refused the schema. */
export async function pageSchemaError(error: unknown, { directory, slug, resume }: { directory: string; slug: string; resume?: boolean }) {
  const thrown = error as { code?: string; message?: string; stack?: string } | null | undefined;
  const code = (thrown?.code ?? thrown?.message) as string;
  if (!SCHEMA_CODES.has(code)) return error;
  const details = await sourceDetails(thrown as { stack?: string }, directory).catch(() => undefined);
  const where = details ? ` (${details.file}:${details.line}:${details.column}${details.path ? `, ${details.path}` : ''})` : '';
  const message = `The template's application schema was rejected${where}. ${details?.rule ?? 'Check its command and query input schemas against the supported schema subset.'}`;
  return Object.assign(Error(message, { cause: error }), { code, ...(details ? { details } : {}),
    hint: [details?.example ? `Example: ${details.example}` : null, resume
      ? `The host page for "${slug}" is already registered. Fix the template, then run tendril page init ${slug}. If you intend to publish it, run tendril page publish ${slug} next. These commands reuse the registered page.`
      : `Fix the page source, then retry tendril page init ${slug}.`].filter(Boolean).join(' ') });
}
