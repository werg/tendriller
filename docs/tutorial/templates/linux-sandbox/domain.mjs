import { pinApplicationInterface } from '@tendriller/kit/helpers/pinned-interface';
import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session/browser';
import { agentPipe } from '@tendriller/kit/helpers/agent-pipe';

/**
 * Pure deterministic QuickJS-NG reducer for Linux-on-Chronolog sandbox metadata:
 * tracks machine checkpoints (device state + complete `MerklePageFile` RAM, riscv64 or aarch64),
 * active OCI image overlay,
 * exposed ports, and role-guarded multiplayer lockstep driver handoff.
 * Files live directly on the sibling `vfs` topic (`chronolog/vfs`).
 */
const sandboxProgramSource = `
const MAX_CHECKPOINTS = 256;

const implementation = {
  reduce(state, tx, ctx) {
    if (!ctx.can('writer')) return { ok: false, code: 'writer_required' };
    const cur = state && typeof state === 'object' ? state : {};
    const checkpoints = Array.isArray(cur.checkpoints) ? [...cur.checkpoints] : [];
    const input = tx.payload;
    if (!input || typeof input !== 'object') return { ok: false, code: 'invalid_input' };

    if (input.action === 'recordCheckpoint') {
      if (typeof input.checkpointRoot !== 'string' || !/^[a-f0-9]{64}$/.test(input.checkpointRoot)) {
        return { ok: false, code: 'invalid_checkpoint_root' };
      }
      const entry = {
        checkpointRoot: input.checkpointRoot,
        label: typeof input.label === 'string' ? input.label.slice(0, 128) : null,
        ramDigest: typeof input.ramDigest === 'string' ? input.ramDigest.slice(0, 64) : null,
        arch: input.arch === 'aarch64' || input.arch === 'riscv64' ? input.arch : null,
        author: tx.author,
        opId: tx.opId,
        atMs: Number(tx.authorTimestampMs),
      };
      const next = [...checkpoints.filter(c => c.checkpointRoot !== entry.checkpointRoot), entry].slice(-MAX_CHECKPOINTS);
      return {
        ok: true,
        state: {
          ...cur,
          latestCheckpointRoot: entry.checkpointRoot,
          checkpoints: next,
        },
        events: [{ topic: 'sandbox.checkpoint', payload: entry }],
      };
    }

    if (input.action === 'setImage') {
      if (typeof input.image !== 'string' || !input.image.trim() || input.image.length > 256) {
        return { ok: false, code: 'invalid_image' };
      }
      return {
        ok: true,
        state: { ...cur, image: input.image.trim(), updatedBy: tx.author, updatedAtMs: Number(tx.authorTimestampMs) },
        events: [{ topic: 'sandbox.image', payload: { image: input.image.trim() } }],
      };
    }

    if (input.action === 'setDriver') {
      const driver = typeof input.driver === 'string' && input.driver.trim() ? input.driver.trim().slice(0, 256) : tx.author;
      const mode = input.mode === 'framebuffer' ? 'framebuffer' : 'lockstep-compute';
      return {
        ok: true,
        state: { ...cur, driver, mode, handoffAtMs: Number(tx.authorTimestampMs) },
        events: [{ topic: 'sandbox.handoff', payload: { driver, mode } }],
      };
    }

    return { ok: false, code: 'unknown_action' };
  },

  query(state, input) {
    const cur = state && typeof state === 'object' ? state : {};
    const req = input && typeof input === 'object' ? input : {};
    if (req.query === 'checkpoints') {
      return Array.isArray(cur.checkpoints) ? cur.checkpoints : [];
    }
    return {
      image: cur.image ?? 'alpine:3.21',
      driver: cur.driver ?? null,
      mode: cur.mode ?? 'lockstep-compute',
      latestCheckpointRoot: cur.latestCheckpointRoot ?? null,
      checkpoints: Array.isArray(cur.checkpoints) ? cur.checkpoints : [],
    };
  },
};

// Commands arrive as { command, arguments }; queries as { query, arguments }.
const applicationProgram = {
  reduce(state, tx, ctx) {
    const request = tx.payload;
    if (!request || typeof request.command !== 'string' || !Object.hasOwn(request, 'arguments')) return { ok: false, code: 'invalid_command' };
    return implementation.reduce(state, { ...tx, payload: { ...request.arguments, action: request.command } }, ctx);
  },
  query(state, request, ctx) {
    return implementation.query(state, request && typeof request === 'object' ? { query: request.query, ...(request.arguments ?? {}) } : null, ctx);
  },
};
`;

const pipe = agentPipe({ appId: 'linux-sandbox' });

export const definition = defineApplication({
  id: 'linux-sandbox',
  version: '1',
  commands: {
    ...pipe.commands,
    recordCheckpoint: defineCommand({
      description: 'Record a content-addressed machine checkpoint root (device state + complete RAM) for this Linux sandbox; it restores only on the same architecture.',
      input: {
        type: 'object',
        properties: {
          checkpointRoot: { type: 'string', minLength: 64, maxLength: 64 },
          label: { type: 'string', maxLength: 128 },
          ramDigest: { type: 'string', maxLength: 64 },
          arch: { type: 'string', enum: ['riscv64', 'aarch64'] },
        },
        required: ['checkpointRoot'],
        additionalProperties: false,
      },
      topic: 'sandbox',
      command: 'recordCheckpoint',
    }),
    setImage: defineCommand({
      description: "Set the default OCI image reference for this sandbox (pulled for the sandbox's architecture).",
      input: {
        type: 'object',
        properties: { image: { type: 'string', minLength: 1, maxLength: 256 } },
        required: ['image'],
        additionalProperties: false,
      },
      topic: 'sandbox',
      command: 'setImage',
    }),
    setDriver: defineCommand({
      description: 'Transfer interactive lockstep terminal/desktop control to an authorized actor (a page writer).',
      input: {
        type: 'object',
        properties: {
          driver: { type: 'string', maxLength: 256 },
          mode: { type: 'string', enum: ['lockstep-compute', 'framebuffer'] },
        },
        additionalProperties: false,
      },
      topic: 'sandbox',
      command: 'setDriver',
    }),
  },
  queries: {
    ...pipe.queries,
    state: defineQuery({
      description: 'Read current sandbox metadata, active image, lockstep driver, and latest checkpoint.',
      input: { anyOf: [{ type: 'null' }, { type: 'object', properties: {}, additionalProperties: false }] },
      topic: 'sandbox',
      query: 'state',
    }),
    checkpoints: defineQuery({
      description: 'List recorded machine checkpoints for rewind and live branching.',
      input: { anyOf: [{ type: 'null' }, { type: 'object', properties: {}, additionalProperties: false }] },
      topic: 'sandbox',
      query: 'checkpoints',
    }),
  },
});

export const SANDBOX_REDUCER_SOURCE = pinApplicationInterface(sandboxProgramSource, {
  topic: 'sandbox',
  ...definition,
  diagnosticQuery: true,
});

export const imports = Object.freeze({
  'app/sandbox': SANDBOX_REDUCER_SOURCE,
  ...pipe.imports,
});

export const topics = Object.freeze({
  sandbox: Object.freeze({ module: 'app/sandbox' }),
  vfs: Object.freeze({ module: 'chronolog/vfs' }),
  ...pipe.topics,
});
