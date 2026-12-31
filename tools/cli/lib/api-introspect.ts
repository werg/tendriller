// Self-documenting API introspection & invocation (`tendril api list | describe | call`).
//
// Lists built-in `PAGE_TOOLS` plus live declared application commands, queries, and bound topics
// when `--page` / `--url` is provided; prints JSON Schemas with synthesized valid examples;
// and dispatches inline JSON, `@file`, or `-` (stdin) calls cleanly.
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PAGE_TOOLS, pageTool, type PageTool } from '@tendriller/core/page-tools';
import type { AttachedSession } from './agent.ts';
import type { Flags } from './args.ts';
import { callOnPage } from './page-commands.ts';

interface DeclaredEntry {
  readonly name: string;
  readonly description: string;
  readonly input: Record<string, unknown>;
}

interface DescribeApplicationResponse {
  readonly pageId?: string;
  readonly topics?: Readonly<Record<string, { readonly programHash: string; readonly domain: string }>>;
  readonly commands?: readonly DeclaredEntry[];
  readonly queries?: readonly DeclaredEntry[];
  readonly tools?: readonly { readonly topic?: string; readonly id?: string; readonly description?: string }[];
}

export interface ApiListItem {
  readonly name: string;
  readonly kind: 'page-tool' | 'app-query' | 'app-command';
  readonly access: 'read' | 'write';
  readonly description: string;
}

export interface ApiDescribeResult {
  readonly name: string;
  readonly kind: 'page-tool' | 'app-query' | 'app-command';
  readonly access: 'read' | 'write';
  readonly description: string;
  readonly required: readonly string[];
  readonly inputSchema: Record<string, unknown>;
  readonly example: unknown;
}

const fail = (code: string, message: string, exit = 64): Error & { code: string; exit: number } =>
  Object.assign(new Error(message), { code, exit });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Synthesize a valid concrete JSON example value from a JSON Schema node. */
export function synthesizeSchemaExample(schema: unknown, depth = 0, fieldName = ''): unknown {
  if (depth > 6 || !isRecord(schema)) return {};
  if (Object.hasOwn(schema, 'const')) return schema.const;
  if (Object.hasOwn(schema, 'default')) return schema.default;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    return synthesizeSchemaExample(schema.anyOf[0], depth + 1, fieldName);
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    return synthesizeSchemaExample(schema.oneOf[0], depth + 1, fieldName);
  }

  const rawType = Array.isArray(schema.type)
    ? (schema.type.find(t => t !== 'null') ?? schema.type[0])
    : schema.type;

  if (rawType === 'null') return null;
  if (rawType === 'boolean') return false;
  if (rawType === 'integer' || rawType === 'number') {
    const min = typeof schema.minimum === 'number' ? schema.minimum : 0;
    const max = typeof schema.maximum === 'number' ? schema.maximum : undefined;
    const candidate = min > 0 ? min : (rawType === 'integer' ? 1 : 0.5);
    return max !== undefined ? Math.min(candidate, max) : candidate;
  }
  if (rawType === 'string') {
    if (typeof schema.pattern === 'string') {
      if (schema.pattern === '^[0-9a-f]{64}$') return '0'.repeat(64);
      if (schema.pattern.includes('[a-z][a-z0-9_-]')) return 'example-agent';
      if (schema.pattern.includes('[A-Za-z0-9._-]')) return 'example-id';
    }
    const lower = fieldName.toLowerCase();
    if (lower.includes('sql')) return 'SELECT 1';
    if (lower.includes('path')) return '/shared/example.txt';
    if (lower.includes('branch')) return 'main';
    if (lower.includes('topic')) return 'sql';
    if (lower.includes('operationid')) return 'op-example-1';
    if (lower.includes('command')) return 'setStatus';
    if (lower.includes('query')) return 'sessionView';
    if (lower.includes('text')) return 'Hello from tendril api';
    if (lower.includes('label')) return 'agent';
    if (lower.includes('target')) return 'term-1';
    if (lower.includes('pid')) return 'proc-1';
    if (lower.includes('app')) return 'terminal';
    return 'example';
  }
  if (rawType === 'array') {
    const minItems = typeof schema.minItems === 'number' ? Math.max(1, schema.minItems) : 1;
    const item = schema.items ? synthesizeSchemaExample(schema.items, depth + 1, fieldName) : 'example';
    return Array.from({ length: Math.min(minItems, 2) }, () => item);
  }
  if (rawType === 'object' || isRecord(schema.properties)) {
    const props = isRecord(schema.properties) ? schema.properties : {};
    const required = new Set<string>(Array.isArray(schema.required) ? schema.required.filter((s): s is string => typeof s === 'string') : []);
    const out: Record<string, unknown> = {};
    const entries = Object.entries(props);
    for (const [k, v] of entries) {
      if (required.has(k) || (required.size === 0 && Object.keys(out).length < 3)) {
        out[k] = synthesizeSchemaExample(v, depth + 1, k);
      }
    }
    return out;
  }
  return {};
}

export function pageToolSchema(tool: PageTool): Record<string, unknown> {
  return {
    type: 'object',
    properties: tool.properties,
    required: [...tool.required],
    additionalProperties: false,
  };
}

/** Parse JSON arguments from an inline JSON string, `@path/to/file`, or `-` (stdin). */
export async function parseApiCallInput(
  rawArg: string | undefined,
  readStdin: () => Promise<string>,
): Promise<unknown> {
  if (rawArg === undefined || rawArg === '') return {};
  let rawText: string;
  let sourceLabel: string;
  if (rawArg === '-') {
    rawText = (await readStdin()).trim();
    sourceLabel = 'stdin';
    if (!rawText) return {};
  } else if (rawArg.startsWith('@') && rawArg.length > 1) {
    const filePath = rawArg.slice(1);
    rawText = (await readFile(filePath, 'utf8')).trim();
    sourceLabel = filePath;
  } else {
    rawText = rawArg.trim();
    sourceLabel = 'inline JSON';
  }
  try {
    return JSON.parse(rawText) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw fail('invalid_json_input', `Could not parse ${sourceLabel} as JSON: ${detail}`);
  }
}

async function fetchLiveDescription(session: AttachedSession): Promise<DescribeApplicationResponse> {
  const result = await callOnPage(session, 'describe_application', {}, true);
  return isRecord(result) ? (result as DescribeApplicationResponse) : {};
}

function filterAccess<T extends { readonly access: 'read' | 'write' }>(items: readonly T[], accessFlag?: string): T[] {
  if (!accessFlag) return [...items];
  const norm = accessFlag.trim().toLowerCase();
  if (norm !== 'read' && norm !== 'write') {
    throw fail('invalid_access_filter', '--access must be "read" or "write".');
  }
  return items.filter(item => item.access === norm);
}

function formatApiListText(
  tools: readonly ApiListItem[],
  live: { queries: readonly ApiListItem[]; commands: readonly ApiListItem[]; topics: readonly string[] } | null,
  quiet: boolean,
): string {
  const all = [...tools, ...(live ? [...live.queries, ...live.commands] : [])];
  if (quiet) return all.map(item => item.name).join('\n');

  const renderSection = (heading: string, rows: readonly ApiListItem[]): string[] => {
    if (rows.length === 0) return [];
    const width = Math.max(16, ...rows.map(r => r.name.length));
    const lines = [heading];
    for (const row of rows) {
      const desc = row.description.replace(/\s+/gu, ' ').slice(0, 88);
      lines.push(`  ${row.name.padEnd(width)}  [${row.access.padEnd(5)}]  ${desc}`);
    }
    return lines;
  };

  const sections: string[] = [];
  sections.push(...renderSection('Built-in Page Tools:', tools));
  if (live) {
    if (live.queries.length) sections.push('', ...renderSection('Application Queries:', live.queries));
    if (live.commands.length) sections.push('', ...renderSection('Application Commands:', live.commands));
    if (live.topics.length) {
      sections.push('', `Bound Topics (${live.topics.length}):`, `  ${live.topics.join(', ')}`);
    }
  }
  return sections.join('\n');
}

function formatApiDescribeText(desc: ApiDescribeResult, pageHint?: string): string {
  const targetFlag = pageHint ? ` --page ${pageHint}` : '';
  const exampleStr = JSON.stringify(desc.example);
  const lines = [
    `${desc.name}  [${desc.access}]  (${desc.kind})`,
    '',
    desc.description || '(no description)',
    '',
    `Required fields: ${desc.required.length ? desc.required.join(', ') : '(none)'}`,
    '',
    'Input Schema:',
    JSON.stringify(desc.inputSchema, null, 2),
    '',
    'Example:',
    `  tendril api call ${desc.name} '${exampleStr}'${targetFlag}`,
  ];
  return lines.join('\n');
}

export interface ApiCommandContext {
  withSession: <T>(fn: (session: AttachedSession) => Promise<T>) => Promise<T>;
  hasPageTarget: boolean;
  pageHint?: string;
  readStdin: () => Promise<string>;
}

/** Top-level `tendril api list | describe | call` command handler. */
export async function apiCommand(
  args: string[],
  flags: Flags,
  ctx: ApiCommandContext,
): Promise<{ data: unknown; text?: string; alwaysJson?: boolean }> {
  const [sub, name, rawPayload] = args;

  if (!sub || sub === 'list' || sub === 'ls') {
    const builtIn: ApiListItem[] = filterAccess(
      PAGE_TOOLS.map(t => ({
        name: t.name,
        kind: 'page-tool' as const,
        access: t.access,
        description: t.description,
      })),
      flags.access,
    );

    if (!ctx.hasPageTarget) {
      return {
        data: { tools: builtIn },
        text: formatApiListText(builtIn, null, Boolean(flags.quiet)),
      };
    }

    const described = await ctx.withSession(fetchLiveDescription);
    const liveQueries: ApiListItem[] = filterAccess(
      (described.queries ?? []).map(q => ({
        name: q.name,
        kind: 'app-query' as const,
        access: 'read' as const,
        description: q.description,
      })),
      flags.access,
    );
    const liveCommands: ApiListItem[] = filterAccess(
      (described.commands ?? []).map(c => ({
        name: c.name,
        kind: 'app-command' as const,
        access: 'write' as const,
        description: c.description,
      })),
      flags.access,
    );
    const topics = Object.keys(described.topics ?? {}).sort();

    return {
      data: {
        pageId: described.pageId ?? null,
        tools: builtIn,
        queries: liveQueries,
        commands: liveCommands,
        topics: described.topics ?? {},
        ...(described.tools?.length ? { logTools: described.tools } : {}),
      },
      text: formatApiListText(builtIn, { queries: liveQueries, commands: liveCommands, topics }, Boolean(flags.quiet)),
    };
  }

  if (sub === 'describe' || sub === 'info' || sub === 'show') {
    if (!name) throw fail('api_name_required', 'Use: tendril api describe <tool-or-operation-name> [--page SLUG] [--json]');
    const foundTool = pageTool(name);
    if (foundTool) {
      const inputSchema = pageToolSchema(foundTool);
      const result: ApiDescribeResult = {
        name: foundTool.name,
        kind: 'page-tool',
        access: foundTool.access,
        description: foundTool.description,
        required: [...foundTool.required],
        inputSchema,
        example: synthesizeSchemaExample(inputSchema),
      };
      return { data: result, text: formatApiDescribeText(result, ctx.pageHint) };
    }

    if (!ctx.hasPageTarget) {
      throw fail('api_operation_unknown', `Unknown built-in page tool "${name}". Pass --page <slug> to inspect a page's declared commands and queries, or run \`tendril api list\`.`);
    }

    const described = await ctx.withSession(fetchLiveDescription);
    const queryMatch = (described.queries ?? []).find(q => q.name === name || `query:${q.name}` === name);
    const commandMatch = (described.commands ?? []).find(c => c.name === name || `command:${c.name}` === name);
    const match = queryMatch && !name.startsWith('command:')
      ? { kind: 'app-query' as const, access: 'read' as const, entry: queryMatch }
      : commandMatch
        ? { kind: 'app-command' as const, access: 'write' as const, entry: commandMatch }
        : null;

    if (!match) {
      throw fail('api_operation_unknown', `No built-in tool or declared command/query named "${name}". Run \`tendril api list --page ${ctx.pageHint ?? '<slug>'}\`.`);
    }

    const inputSchema = isRecord(match.entry.input) ? match.entry.input : {};
    const required = Array.isArray(inputSchema.required)
      ? inputSchema.required.filter((s): s is string => typeof s === 'string')
      : [];
    const result: ApiDescribeResult = {
      name: match.entry.name,
      kind: match.kind,
      access: match.access,
      description: match.entry.description,
      required,
      inputSchema,
      example: synthesizeSchemaExample(inputSchema),
    };
    return { data: result, text: formatApiDescribeText(result, ctx.pageHint) };
  }

  if (sub === 'call' || sub === 'run') {
    if (!name) throw fail('api_name_required', 'Use: tendril api call <name> [json|@file|-] [--page SLUG] [--preview]');
    const parsedInput = await parseApiCallInput(rawPayload, ctx.readStdin);
    const builtIn = pageTool(name);

    return ctx.withSession(async session => {
      if (builtIn) {
        if (!isRecord(parsedInput)) {
          throw fail('invalid_arguments', `${builtIn.name} expects a JSON object of named arguments.`);
        }
        const toolArgs: Record<string, unknown> = { ...parsedInput };
        if (builtIn.required.includes('operationId') && toolArgs.operationId === undefined) {
          toolArgs.operationId = `api.${randomUUID()}`;
        }
        if (flags.preview) {
          if (builtIn.name === 'call_application_command') {
            const simResult = await callOnPage(session, 'page_simulate', {
              command: toolArgs.command,
              input: toolArgs.input ?? null,
              states: true,
            }, true);
            return { data: simResult, alwaysJson: true };
          }
          if (Object.hasOwn(builtIn.properties, 'preview')) {
            toolArgs.preview = true;
          }
        }
        const reads = builtIn.access === 'read' || (Boolean(flags.preview) && toolArgs.preview === true);
        const result = await callOnPage(session, builtIn.name, toolArgs, reads);
        return { data: result, alwaysJson: true };
      }

      // Not a built-in page tool: look up declared application query or command.
      const described = await fetchLiveDescription(session);
      const queryMatch = (described.queries ?? []).find(q => q.name === name || `query:${q.name}` === name);
      const commandMatch = (described.commands ?? []).find(c => c.name === name || `command:${c.name}` === name);

      if (queryMatch && !name.startsWith('command:')) {
        const result = await callOnPage(session, 'query_application', {
          query: queryMatch.name,
          input: rawPayload === undefined ? null : parsedInput,
        }, true);
        return { data: result, alwaysJson: true };
      }
      if (commandMatch) {
        if (flags.preview) {
          const result = await callOnPage(session, 'page_simulate', {
            command: commandMatch.name,
            input: parsedInput,
            states: true,
          }, true);
          return { data: result, alwaysJson: true };
        }
        const result = await callOnPage(session, 'call_application_command', {
          command: commandMatch.name,
          input: parsedInput,
          operationId: `api.${randomUUID()}`,
        }, false);
        return { data: result, alwaysJson: true };
      }
      throw fail('api_operation_unknown', `No built-in tool or declared command/query named "${name}". Run \`tendril api list --page ${ctx.pageHint ?? '<slug>'}\`.`);
    });
  }

  throw fail('api_action_unknown', 'Use: tendril api list [--page SLUG] [--access read|write] [-q] | describe <name> [--page SLUG] | call <name> [json|@file|-] [--page SLUG] [--preview]');
}
