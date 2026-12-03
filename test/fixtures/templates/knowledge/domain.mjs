import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session/browser';
import {
  DEFAULT_EMBED_DIMS,
  HYBRID_MEMORY_REDUCER_SOURCE,
} from '@tendriller/kit/helpers/hybrid-memory';
import { PRIVATE_GROUPS_TOPIC, privateGroupsTopic } from '@tendriller/kit/helpers/private-rows';

const idSchema = { type: 'string', minLength: 1, maxLength: 128 };
const topicSchema = { type: 'string', enum: ['memory', 'personal'] };
const resolveTopic = input => (input?.topic === 'personal' ? 'personal' : 'memory');
const dims = DEFAULT_EMBED_DIMS;

/**
 * Local-first encrypted AI Knowledge & Memory base backed by a hash-pinned Chronolog
 * `chronolog:sqlite` ES Module reducer (`@app/memory` in `$reducers`) using FTS5 + `sqlite-vec` + `chronolog/rls`.
 * Self-contained portable SQLite + vector search — identical across browser, Node, and Hosted MCP.
 */
export const imports = Object.freeze({
  '@app/memory': HYBRID_MEMORY_REDUCER_SOURCE,
});
export const topics = Object.freeze({
  memory: Object.freeze({ module: '@app/memory' }),
  // Owner-only declared key group (`agents: false` in template.json): never bound in default.
  personal: Object.freeze({ module: '@app/memory' }),
  // Encrypted registry of private key groups: a memory body sealed to one opens only for its members.
  [PRIVATE_GROUPS_TOPIC]: privateGroupsTopic,
});

export async function deriveKnowledge(view, params = {}) {
  const topic = resolveTopic(params);
  return view.query(topic, {
    query: params?.query ?? '',
    tag: params?.tag ?? '',
    mode: params?.mode ?? 'hybrid',
    limit: params?.limit ?? 30,
    ...(params?.queryEmbedding ? { queryEmbedding: params.queryEmbedding } : {}),
  });
}

export const definition = defineApplication({
  id: 'shared-knowledge',
  version: '1',
  commands: {
    initialize: defineCommand({
      description: 'Create memories, FTS5 full-text index, sqlite-vec vector index, and write RLS triggers.',
      input: {
        anyOf: [
          { type: 'null' },
          { type: 'object', properties: { topic: topicSchema }, additionalProperties: false },
        ],
      },
      prepare: input => [{
        topic: resolveTopic(input),
        input: { action: 'initialize' },
      }],
    }),
    upsertMemory: defineCommand({
      description: 'Add or update a knowledge note with automatic FTS5 and sqlite-vec indexing.',
      input: {
        type: 'object',
        properties: {
          topic: topicSchema,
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
      prepare: ({ topic, ...input }) => [{
        topic: resolveTopic({ topic }),
        input: { action: 'upsertMemory', ...input },
      }],
    }),
    upsertEmbedding: defineCommand({
      description: 'Attach or upgrade a semantic embedding vector for an existing memory (e.g. from an agent).',
      input: {
        type: 'object',
        properties: {
          topic: topicSchema,
          id: idSchema,
          embedding: { type: 'array', items: { type: 'number' }, minItems: dims, maxItems: dims },
          embedModel: { type: 'string', maxLength: 64 },
        },
        required: ['id', 'embedding'],
        additionalProperties: false,
      },
      prepare: ({ topic, ...input }) => [{
        topic: resolveTopic({ topic }),
        input: { action: 'upsertEmbedding', ...input },
      }],
    }),
    deleteMemory: defineCommand({
      description: 'Delete a permitted memory and remove its FTS5 and vector entries atomically.',
      input: { type: 'object', properties: { topic: topicSchema, id: idSchema }, required: ['id'], additionalProperties: false },
      prepare: ({ topic, id }) => [{
        topic: resolveTopic({ topic }),
        input: { action: 'deleteMemory', id },
      }],
    }),
    grantMemoryWrites: defineCommand({
      description: 'Grant another peer update/delete rights over memories via memory_grants RLS table.',
      input: { type: 'object', properties: { topic: topicSchema, publicKey: { type: 'string', minLength: 3904, maxLength: 3904 } }, required: ['publicKey'], additionalProperties: false },
      prepare: ({ topic, publicKey }) => {
        if (!/^[0-9a-f]{3904}$/.test(publicKey)) throw Error('Invalid recipient public key');
        return [{
          topic: resolveTopic({ topic }),
          input: { action: 'grantMemoryWrites', publicKey },
        }];
      },
    }),
  },
  queries: {
    overview: defineQuery({
      description: 'List memories and tag counts from one coherent local snapshot.',
      input: { type: 'null' },
      read: view => deriveKnowledge(view, {}),
    }),
    search: defineQuery({
      description: 'Run hybrid (FTS5 + sqlite-vec RRF), keyword-only, or semantic vector search.',
      input: {
        type: 'object',
        properties: {
          topic: topicSchema,
          query: { type: 'string', maxLength: 500 },
          tag: { type: 'string', maxLength: 48 },
          mode: { type: 'string', enum: ['hybrid', 'keyword', 'semantic'] },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
          queryEmbedding: { type: 'array', items: { type: 'number' }, minItems: dims, maxItems: dims },
        },
        additionalProperties: false,
      },
      read: (view, input) => deriveKnowledge(view, input ?? {}),
    }),
    schema: defineQuery({
      description: 'Inspect chronolog-db tables and dbRoot.',
      input: { type: 'null' },
      read: view => view.query('memory', { kind: 'schema' }),
    }),
    sql: defineQuery({
      description: 'Execute a read-only SQL query against the deterministic knowledge database.',
      input: {
        type: 'object',
        properties: { topic: topicSchema, sql: { type: 'string', minLength: 1, maxLength: 4096 } },
        required: ['sql'],
        additionalProperties: false,
      },
      read: (view, { topic, sql }) => view.query(resolveTopic({ topic }), { sql, format: 'objects' }),
    }),
  },
});
