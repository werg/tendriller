import { defineApplication, defineCommand, defineQuery, MLDSA65_PUBLIC_KEY_BYTES } from '@chronolog/peer-session/browser';
import type { LogReadView } from '@chronolog/peer-session';
import { pinApplicationInterface } from '@tendriller/kit/helpers/pinned-interface';
import { DEFAULT_EMBED_DIMS, HYBRID_MEMORY_REDUCER_SOURCE } from '@tendriller/kit/helpers/hybrid-memory';

const idSchema = { type: 'string', minLength: 1, maxLength: 128 } as const;
const signerKeySchema = {
  anyOf: [
    { type: 'string', minLength: 64, maxLength: 64 },
    { type: 'string', minLength: MLDSA65_PUBLIC_KEY_BYTES * 2, maxLength: MLDSA65_PUBLIC_KEY_BYTES * 2 },
  ],
} as const;
const dims = DEFAULT_EMBED_DIMS;
const commands = {
  initialize: {
    description: 'Create memories, FTS5 full-text index, sqlite-vec vector index, and write RLS triggers.',
    input: { anyOf: [
      { type: 'null' },
      { type: 'object', properties: {}, additionalProperties: false },
    ] },
  },
  upsertMemory: {
    description: 'Add or update a knowledge note with automatic FTS5 and sqlite-vec indexing.',
    input: {
      type: 'object',
      properties: {
        id: idSchema,
        title: { type: 'string', minLength: 1, maxLength: 240 },
        body: { type: 'string', minLength: 1, maxLength: 16384 },
        tags: { type: 'array', items: { type: 'string', maxLength: 48 }, maxItems: 24 },
        source: { type: 'string', maxLength: 64 },
        embedding: { type: 'array', items: { type: 'number' }, minItems: dims, maxItems: dims },
        embedModel: { type: 'string', maxLength: 64 },
      },
      required: ['id', 'title', 'body'],
      additionalProperties: false,
    },
  },
  upsertEmbedding: {
    description: 'Attach or upgrade a semantic embedding vector for an existing memory (e.g. from an agent).',
    input: {
      type: 'object',
      properties: {
        id: idSchema,
        embedding: { type: 'array', items: { type: 'number' }, minItems: dims, maxItems: dims },
        embedModel: { type: 'string', maxLength: 64 },
      },
      required: ['id', 'embedding'],
      additionalProperties: false,
    },
  },
  deleteMemory: {
    description: 'Delete a permitted memory and remove its FTS5 and vector entries atomically.',
    input: { type: 'object', properties: { id: idSchema }, required: ['id'], additionalProperties: false },
  },
  grantMemoryWrites: {
    description: 'Grant another peer update/delete rights over memories via memory_grants RLS table.',
    input: { type: 'object', properties: { publicKey: signerKeySchema }, required: ['publicKey'], additionalProperties: false },
  },
} as const;
const queries = {
  overview: {
    description: 'List memories and tag counts from one coherent local snapshot.',
    input: { type: 'null' },
  },
  search: {
    description: 'Run hybrid (FTS5 + sqlite-vec RRF), keyword-only, or semantic vector search.',
    input: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 500 },
        tag: { type: 'string', maxLength: 48 },
        mode: { type: 'string', enum: ['hybrid', 'keyword', 'semantic'] },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        queryEmbedding: { type: 'array', items: { type: 'number' }, minItems: dims, maxItems: dims },
      },
      additionalProperties: false,
    },
  },
  schema: {
    description: 'Inspect chronolog-db tables and dbRoot.',
    input: { type: 'null' },
  },
  sql: {
    description: 'Execute a read-only SQL query against the deterministic knowledge database.',
    input: {
      type: 'object',
      properties: { sql: { type: 'string', minLength: 1, maxLength: 4096 } },
      required: ['sql'],
      additionalProperties: false,
    },
  },
} as const;

const program = pinApplicationInterface(`import memory from '@app/memory-core';
const applicationProgram = {
  reduce(state, tx, ctx) {
    const { command, arguments: input } = tx.payload ?? {};
    if (command === 'grantMemoryWrites' && !/^(?:[0-9a-f]{64}|[0-9a-f]{__KEY_LENGTH__})$/.test(input.publicKey)) return { ok: false, code: 'invalid_recipient' };
    return memory.reduce(state, { ...tx, payload: { ...(input ?? {}), action: command } }, ctx);
  },
  query(state, request, ctx) {
    switch (request?.query) {
      case 'overview': return memory.query(state, { query: '', tag: '', mode: 'hybrid', limit: 30 }, ctx);
      case 'search': return memory.query(state, request.arguments ?? {}, ctx);
      case 'schema': return memory.query(state, { kind: 'schema' }, ctx);
      case 'sql': return memory.query(state, { ...request.arguments, format: 'objects' }, ctx);
      default: throw new Error('unknown_query');
    }
  },
};
`
  .replace('__KEY_LENGTH__', String(MLDSA65_PUBLIC_KEY_BYTES * 2)), {
  topic: 'memory',
  commands: Object.fromEntries(Object.entries(commands).map(([command, contract]) => [command, { ...contract, topic: 'memory', command }])),
  queries: Object.fromEntries(Object.entries(queries).map(([query, contract]) => [query, { ...contract, topic: 'memory', query }])),
});
export const imports = Object.freeze({ '@app/memory-core': HYBRID_MEMORY_REDUCER_SOURCE, '@app/memory': program });
export const topics = Object.freeze({
  memory: Object.freeze({ module: '@app/memory' }),
  // The declared owner-only key group keeps this topic on the owner's devices.
  personal: Object.freeze({ module: '@app/memory' }),
});
// Its declared key groups, matching tendril.json (the page's Worker creates a browser-first log with them).
export const groups = Object.freeze({
  personal: Object.freeze({ members: ['owner'], agents: false, topics: ['personal'] }),
});

// The owner is a visible part of each route. No argument can redirect a signed command.
export function knowledgeCommandName(name: string, topic: string): string {
  return topic === 'personal' ? 'personal' + name[0].toUpperCase() + name.slice(1) : name;
}

export interface Memory {
  id: string;
  title: string;
  body: string;
  tags: string[];
  author: string;
  createdAt?: string;
  updatedAt?: string;
  embedModel?: string;
  score?: number;
  lexicalRank?: number;
  vectorDistance?: number;
}

export interface Knowledge {
  initialized: boolean;
  items: Memory[];
  tags: Array<{ name: string; count: number }>;
  total: number;
}

const routes = <Defined>(
  contracts: Readonly<Record<string, { readonly description: string; readonly input: Parameters<typeof defineCommand>[0]['input'] }>>,
  define: (options: { readonly description: string; readonly input: Parameters<typeof defineCommand>[0]['input']; readonly topic: string; readonly command?: string; readonly query?: string }) => Defined,
  method: 'command' | 'query',
): Record<string, Defined> => Object.fromEntries(
  ['memory', 'personal'].flatMap(topic => Object.entries(contracts).map(([name, contract]) => [
    knowledgeCommandName(name, topic),
    define({ ...contract, description: (topic === 'personal' ? 'Personal: ' : 'Shared: ') + contract.description, topic, [method]: name }),
  ])),
);

export const deriveKnowledge = (
  view: LogReadView,
  params: { topic?: string; query?: string; mode?: string; tag?: string; limit?: number } = {},
): Promise<Knowledge> => {
  const { topic = 'memory', ...args } = params;
  if (topic !== 'memory' && topic !== 'personal') throw new Error('Unknown knowledge topic');
  return view.query(topic, { query: 'search', arguments: args }) as Promise<Knowledge>;
};

export const definition = defineApplication({
  id: 'shared-knowledge', version: '2',
  commands: routes(commands, options => defineCommand({ ...options, command: options.command! }), 'command'),
  queries: routes(queries, options => defineQuery({ ...options, query: options.query! }), 'query'),
});
