import { pinApplicationInterface } from '@tendriller/kit/helpers/pinned-interface';
import { MLDSA65_PUBLIC_KEY_BYTES } from '@chronolog/peer-session/browser';

/** @type {import('@chronolog/peer-session/browser').ApplicationInputSchema} */
const id = { type: 'string', minLength: 1, maxLength: 128 };
/** @type {import('@chronolog/peer-session/browser').ApplicationInputSchema} */
const signerKeySchema = {
  anyOf: [
    { type: 'string', minLength: 64, maxLength: 64 },
    { type: 'string', minLength: MLDSA65_PUBLIC_KEY_BYTES * 2, maxLength: MLDSA65_PUBLIC_KEY_BYTES * 2 },
  ],
};
/** @type {import('@chronolog/peer-session/browser').ApplicationInputSchema} */
const quantity = { type: 'integer', minimum: 0, maximum: 1_000_000 };

// These schemas are embedded in the pinned program and used by generated clients.
/** @type {Record<string, { description: string, input: import('@chronolog/peer-session/browser').ApplicationInputSchema }>} */
export const inventoryCommands = {
  initialize: {
description: 'Create inventory tables, RLS triggers, and initial rows as an atomic SQLite-CAS migration.',
input: { type: 'null' }
  },
  addBin: {
description: 'Create a bin owned by the transaction author.',
input: { type: 'object', properties: { id, units: quantity }, required: ['id', 'units'], additionalProperties: false }
  },
  setUnits: {
description: 'Change a permitted bin only when its reviewed balance still matches at execution.',
input: { type: 'object', properties: { id, units: quantity, expectedUnits: quantity }, required: ['id', 'units', 'expectedUnits'], additionalProperties: false }
  },
  deleteBin: {
description: 'Delete a permitted bin with an execution-time reviewed balance guard.',
input: { type: 'object', properties: { id, expectedUnits: quantity }, required: ['id', 'expectedUnits'], additionalProperties: false }
  },
  transfer: {
description: 'Atomically transfer units between permitted bins using reviewed balances.',
input: {
        type: 'object',
        properties: { transferId: id, from: id, to: id, units: { ...quantity, minimum: 1 }, expectedSource: quantity, expectedDestination: quantity },
        required: ['transferId', 'from', 'to', 'units', 'expectedSource', 'expectedDestination'],
        additionalProperties: false,
      }
  },
  addLabels: {
description: 'Authorized ALTER TABLE through the ordinary signed transaction path.',
input: { type: 'null' }
  },
  setLabel: {
description: 'Edit a bin label subject to RLS write predicates.',
input: { type: 'object', properties: { id, label: { type: 'string', maxLength: 200 } }, required: ['id', 'label'], additionalProperties: false }
  },
  grantBinWrites: {
description: 'Grant another member bin update rights via the RLS bin_grants table.',
input: { type: 'object', properties: { publicKey: signerKeySchema }, required: ['publicKey'], additionalProperties: false }
  },
  runUserDdl: {
description: 'Allow any writer to create, index, alter, or drop their own personal SQLite tables safely.',
input: { type: 'object', properties: { sql: { type: 'string', minLength: 1, maxLength: 4096 } }, required: ['sql'], additionalProperties: false }
  }
};

/** @type {Record<string, { description: string, input: import('@chronolog/peer-session/browser').ApplicationInputSchema }>} */
export const inventoryQueries = {
  inventory: {
description: 'Derive rows, balances, details and schema from one coherent current local snapshot.',
input: { type: 'null' }
  },
  schema: {
description: 'Inspect SQLite-CAS tables, columns, user-owned objects, and active write RLS policies.',
input: { type: 'object', properties: {}, additionalProperties: false }
  },
  sql: {
description: 'Execute a read-only SQL query against the deterministic SQLite-CAS inventory state.',
input: {
        type: 'object',
        properties: {
          sql: { type: 'string', minLength: 1, maxLength: 4096 },
          params: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }] }, maxItems: 1024 },
          format: { type: 'string', enum: ['rows', 'objects'] },
        },
        required: ['sql'],
        additionalProperties: false,
      }
  }
};

const inventoryProgramSource = `import { sqlDatabaseComponent as sql } from 'chronolog/sql';
const isSigningPublicKeyHex = value => typeof value === 'string' && /^(?:[0-9a-f]{64}|[0-9a-f]{__KEY_LENGTH__})$/.test(value);
const commands = {
initialize: () => ({
          action: 'migrate',
          preconditions: [{
            sql: "SELECT NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inventory')",
            code: 'already_initialized',
          }],
          statements: [
            \`CREATE TABLE IF NOT EXISTS inventory (
              id TEXT PRIMARY KEY,
              units INTEGER NOT NULL CHECK (units >= 0 AND units <= 1000000),
              owner TEXT NOT NULL,
              _last_op_id TEXT
            )\`,
            \`CREATE TABLE IF NOT EXISTS transfers (
              id TEXT PRIMARY KEY,
              source TEXT NOT NULL,
              destination TEXT NOT NULL,
              units INTEGER NOT NULL CHECK (units > 0),
              author TEXT NOT NULL
            )\`,
            \`CREATE TABLE IF NOT EXISTS bin_grants (
              grantee TEXT PRIMARY KEY NOT NULL,
              granted_by TEXT NOT NULL
            )\`,
            \`INSERT OR IGNORE INTO inventory(id, units, owner) VALUES ('source', 10, actor()), ('destination', 0, actor())\`,
          ],
          stampTables: ['inventory'],
          auditTables: ['inventory'],
          policies: {
            bin_grants: {
              insert: "chronolog_can('administrator')",
              update: "chronolog_can('administrator')",
              delete: "chronolog_can('administrator')",
            },
            inventory: {
              insert: 'NEW.owner = actor()',
              update: 'OLD.owner = actor() OR EXISTS (SELECT 1 FROM bin_grants WHERE grantee = actor())',
              delete: 'OLD.owner = actor()',
            },
            transfers: {
              insert: 'NEW.author = actor()',
            },
          },
          events: [{ topic: 'inventory.initialized', payload: { source: 10, destination: 0 } }],
        }),

addBin: ({ id: binId, units }) => ({
          statements: [{ sql: 'INSERT INTO inventory(id, units, owner) VALUES (?, ?, actor())', params: [binId, units] }],
          events: [{ topic: 'inventory.bin-added', payload: { id: binId, units } }],
        }),

setUnits: ({ id: binId, units, expectedUnits }) => ({
          preconditions: [{
            sql: 'SELECT units FROM inventory WHERE id = ?',
            params: [binId],
            expect: { firstValue: expectedUnits },
            code: 'balance_changed',
          }],
          statements: [{ sql: 'UPDATE inventory SET units = ? WHERE id = ?', params: [units, binId] }],
          events: [{ topic: 'inventory.bin-updated', payload: { id: binId, units } }],
        }),

deleteBin: ({ id: binId, expectedUnits }) => ({
          preconditions: [{
            sql: 'SELECT units FROM inventory WHERE id = ?',
            params: [binId],
            expect: { firstValue: expectedUnits },
            code: 'balance_changed',
          }],
          statements: [{ sql: 'DELETE FROM inventory WHERE id = ?', params: [binId] }],
          events: [{ topic: 'inventory.bin-deleted', payload: { id: binId } }],
        }),

transfer: ({ transferId, from, to, units, expectedSource, expectedDestination }) => {
        if (from === to) throw Error('Source and destination bins must differ');
        return {
            preconditions: [
              {
                sql: 'SELECT units = ? AND units >= ? FROM inventory WHERE id = ?',
                params: [expectedSource, units, from],
                code: 'source_changed',
              },
              {
                sql: 'SELECT units = ? AND units <= ? FROM inventory WHERE id = ?',
                params: [expectedDestination, 1_000_000 - units, to],
                code: 'destination_changed',
              },
            ],
            statements: [
              { sql: 'UPDATE inventory SET units = units - ? WHERE id = ?', params: [units, from] },
              { sql: 'UPDATE inventory SET units = units + ? WHERE id = ?', params: [units, to] },
              { sql: 'INSERT INTO transfers(id, source, destination, units, author) VALUES (?, ?, ?, ?, actor())', params: [transferId, from, to, units] },
            ],
            events: [{ topic: 'inventory.transferred', payload: { transferId, from, to, units } }],
          };
      },

addLabels: () => ({
          mode: 'admin',
          statements: ['ALTER TABLE inventory ADD COLUMN label TEXT'],
          events: [{ topic: 'inventory.schema-edited', payload: { column: 'label' } }],
        }),

setLabel: ({ id: binId, label }) => ({
          statements: [{ sql: 'UPDATE inventory SET label = ? WHERE id = ?', params: [label, binId] }],
        }),

grantBinWrites: ({ publicKey }) => {
        if (!isSigningPublicKeyHex(publicKey)) throw Error('Invalid recipient key');
        return {
            mode: 'admin',
            statements: [{ sql: 'INSERT OR REPLACE INTO bin_grants(grantee, granted_by) VALUES (?, actor())', params: [publicKey] }],
          };
      },

runUserDdl: ({ sql }) => ({
          statements: [sql],
          events: [{ topic: 'inventory.user-ddl', payload: { sql } }],
        })
};

function readInventory(state, ctx) {
  const read = input => sql.query(state, input, ctx);
  const tablesRes = read({ query: 'tables' });
  const catalog = Array.isArray(tablesRes?.tables) ? tablesRes.tables : [];
  if (!catalog.some(t => t.name === 'inventory')) {
    return { stock: [], transfers: [], columns: [], catalog, hasLabel: false };
  }
  const colsRes = read({ sql: 'SELECT * FROM inventory LIMIT 0' });
  const columnNames = Array.isArray(colsRes?.columns) ? colsRes.columns.map(String) : [];
  const hasLabel = columnNames.includes('label');
  const stockRes = read({
    sql: 'SELECT id, units' + (hasLabel ? ', label' : '') + ' FROM inventory ORDER BY id',
  });
  const transfersRes = catalog.some(t => t.name === 'transfers')
    ? read({ sql: 'SELECT id, source, destination, units FROM transfers ORDER BY id LIMIT 100' })
    : { rows: [] };
  return {
    stock: (stockRes?.rows ?? []).map(([rowId, units, label]) => ({
      id: String(rowId),
      units: Number(units),
      ...(hasLabel ? { label: label === null ? '' : String(label) } : {}),
    })),
    transfers: (transfersRes?.rows ?? []).map(([rowId, from, to, units]) => ({
      id: String(rowId),
      from: String(from),
      to: String(to),
      units: Number(units),
    })),
    columns: columnNames,
    catalog: catalog.map(t => ({ name: String(t.name), type: String(t.type) })),
    hasLabel,
  };
}

const applicationProgram = {
  reduce(state, tx, ctx) {
    const { command, arguments: input } = tx.payload ?? {};
    return sql.reduce(state, { ...tx, payload: commands[command](input) }, ctx);
  },
  query(state, request, ctx) {
    switch (request?.query) {
      case 'inventory': return readInventory(state, ctx);
      case 'schema': return sql.query(state, { query: 'schema' }, ctx);
      case 'sql': return sql.query(state, request.arguments, ctx);
      default: throw new Error('unknown_query');
    }
  },
};
`
  .replace('__KEY_LENGTH__', String(MLDSA65_PUBLIC_KEY_BYTES * 2));

export const INVENTORY_REDUCER_SOURCE = pinApplicationInterface(inventoryProgramSource, {
  topic: 'inventory',
  commands: Object.fromEntries(Object.entries(inventoryCommands).map(([command, contract]) => [command, { ...contract, topic: 'inventory', command }])),
  queries: Object.fromEntries(Object.entries(inventoryQueries).map(([query, contract]) => [query, { ...contract, topic: 'inventory', query }])),
});
