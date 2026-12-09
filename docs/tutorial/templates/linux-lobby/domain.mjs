import { pinApplicationInterface } from '@tendriller/kit/helpers/pinned-interface';
import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session/browser';

/**
 * The lobby's state: the machines its host runs and the requests for new ones. Anyone who can
 * write asks for a machine (or a copy of a listed one); only the host (an administrator, the agent
 * program among them) announces a machine, reports how many of its seats are taken, fails a
 * request or retires a machine. A machine's seats are enforced by its own page log: its join link
 * is a public invite capped at that many uses.
 */
const lobbyProgramSource = `
const MAX_MACHINES = 200;
const MAX_REQUESTS = 64;
const FAILED_KEPT_MS = 10 * 60_000;
const PENDING_PER_AUTHOR = 2;
const SLUG = /^[a-z][a-z0-9-]{1,47}$/;
const text = (value, max) => typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : null;
const httpsUrl = value => typeof value === 'string' && value.length <= 2048 && /^https:[/][/]/.test(value) ? value : null;

const implementation = {
  reduce(state, tx, ctx) {
    const cur = state && typeof state === 'object' ? state : {};
    const machines = { ...(cur.machines ?? {}) };
    const requests = { ...(cur.requests ?? {}) };
    const input = tx.payload;
    const at = Number(tx.authorTimestampMs);
    if (!input || typeof input !== 'object') return { ok: false, code: 'invalid_input' };
    const host = ctx.can('administrator');

    if (input.action === 'requestMachine') {
      const title = text(input.title, 60);
      const seats = Number(input.seats);
      if (!title) return { ok: false, code: 'invalid_title' };
      if (!Number.isInteger(seats) || seats < 1 || seats > 16) return { ok: false, code: 'invalid_seats' };
      if (input.copyOf !== undefined && input.copyOf !== null && !machines[input.copyOf]) return { ok: false, code: 'unknown_machine' };
      const pending = Object.values(requests).filter(r => r.by === tx.author && r.status === 'pending').length;
      if (pending >= PENDING_PER_AUTHOR) return { ok: false, code: 'too_many_pending' };
      // Only open requests count; a finished one leaves (its machine is listed), a failure after a while
      for (const r of Object.values(requests)) {
        if (r.status === 'done' || (r.status === 'failed' && at - (r.failedAt ?? r.at) > FAILED_KEPT_MS)) delete requests[r.id];
      }
      if (Object.values(requests).filter(r => r.status === 'pending').length >= MAX_REQUESTS) return { ok: false, code: 'lobby_full' };
      const request = { id: tx.opId, title, seats, copyOf: input.copyOf ?? null, by: tx.author, status: 'pending', at };
      requests[tx.opId] = request;
      return { ok: true, state: { ...cur, machines, requests }, events: [{ topic: 'lobby.request', payload: request }] };
    }

    if (!host) return { ok: false, code: 'host_required' };

    if (input.action === 'announceMachine') {
      if (typeof input.slug !== 'string' || !SLUG.test(input.slug)) return { ok: false, code: 'invalid_slug' };
      const title = text(input.title, 60), pageUrl = httpsUrl(input.pageUrl), joinUrl = httpsUrl(input.joinUrl);
      const seats = Number(input.seats);
      if (!title || !pageUrl || !joinUrl || !Number.isInteger(seats) || seats < 1 || seats > 16) return { ok: false, code: 'invalid_machine' };
      if (!machines[input.slug] && Object.keys(machines).length >= MAX_MACHINES) return { ok: false, code: 'lobby_full' };
      const request = typeof input.requestId === 'string' ? requests[input.requestId] : null;
      const machine = {
        slug: input.slug, title, pageUrl, joinUrl, seats, used: 0, online: true,
        copyOf: typeof input.copyOf === 'string' ? input.copyOf : null,
        startedBy: request?.by ?? tx.author, at, seenAt: at,
      };
      machines[input.slug] = machine;
      if (request) requests[request.id] = { ...request, status: 'done', slug: input.slug };
      return { ok: true, state: { ...cur, machines, requests }, events: [{ topic: 'lobby.machine', payload: machine }] };
    }

    if (input.action === 'machineStatus') {
      const machine = machines[input.slug];
      if (!machine) return { ok: false, code: 'unknown_machine' };
      const used = Number(input.used);
      if (!Number.isInteger(used) || used < 0 || used > 64) return { ok: false, code: 'invalid_used' };
      machines[input.slug] = { ...machine, used, online: input.online !== false, seenAt: at };
      return { ok: true, state: { ...cur, machines, requests } };
    }

    if (input.action === 'failRequest') {
      const request = requests[input.requestId];
      if (!request) return { ok: false, code: 'unknown_request' };
      requests[request.id] = { ...request, status: 'failed', reason: text(input.reason, 200) ?? 'failed', failedAt: at };
      return { ok: true, state: { ...cur, machines, requests } };
    }

    if (input.action === 'retireMachine') {
      if (!machines[input.slug]) return { ok: false, code: 'unknown_machine' };
      delete machines[input.slug];
      return { ok: true, state: { ...cur, machines, requests } };
    }

    return { ok: false, code: 'unknown_action' };
  },

  query(state) {
    const cur = state && typeof state === 'object' ? state : {};
    return {
      machines: Object.values(cur.machines ?? {}).sort((a, b) => a.at - b.at),
      requests: Object.values(cur.requests ?? {}).filter(r => r.status !== 'done').sort((a, b) => a.at - b.at),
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

const slug = { type: 'string', minLength: 2, maxLength: 48 };
const seats = { type: 'integer', minimum: 1, maximum: 16 };
const url = { type: 'string', minLength: 9, maxLength: 2048 };

export const definition = defineApplication({
  id: 'linux-lobby',
  version: '1',
  commands: {
    requestMachine: defineCommand({
      description: 'Ask the lobby host for a new shared Linux machine, or for a copy of a listed one (its /mnt files), with this many seats.',
      input: {
        type: 'object',
        properties: { title: { type: 'string', minLength: 1, maxLength: 60 }, seats, copyOf: slug },
        required: ['title', 'seats'],
        additionalProperties: false,
      },
      topic: 'lobby',
      command: 'requestMachine',
    }),
    announceMachine: defineCommand({
      description: 'Host only: list a running machine, its page and its seat-capped join link, fulfilling a request.',
      input: {
        type: 'object',
        properties: { requestId: { type: 'string', maxLength: 256 }, slug, title: { type: 'string', minLength: 1, maxLength: 60 }, pageUrl: url, joinUrl: url, seats, copyOf: slug },
        required: ['slug', 'title', 'pageUrl', 'joinUrl', 'seats'],
        additionalProperties: false,
      },
      topic: 'lobby',
      command: 'announceMachine',
    }),
    machineStatus: defineCommand({
      description: 'Host only: how many of a machine\'s seats are taken, and whether it runs.',
      input: {
        type: 'object',
        properties: { slug, used: { type: 'integer', minimum: 0, maximum: 64 }, online: { type: 'boolean' } },
        required: ['slug', 'used'],
        additionalProperties: false,
      },
      topic: 'lobby',
      command: 'machineStatus',
    }),
    failRequest: defineCommand({
      description: 'Host only: a request could not be fulfilled.',
      input: {
        type: 'object',
        properties: { requestId: { type: 'string', minLength: 1, maxLength: 256 }, reason: { type: 'string', maxLength: 200 } },
        required: ['requestId'],
        additionalProperties: false,
      },
      topic: 'lobby',
      command: 'failRequest',
    }),
    retireMachine: defineCommand({
      description: 'Host only: take a machine off the list.',
      input: { type: 'object', properties: { slug }, required: ['slug'], additionalProperties: false },
      topic: 'lobby',
      command: 'retireMachine',
    }),
  },
  queries: {
    state: defineQuery({
      description: 'The listed machines (seats, used seats, join link) and the open requests.',
      input: { anyOf: [{ type: 'null' }, { type: 'object', properties: {}, additionalProperties: false }] },
      topic: 'lobby',
      query: 'state',
    }),
  },
});

export const LOBBY_REDUCER_SOURCE = pinApplicationInterface(lobbyProgramSource, { topic: 'lobby', ...definition, diagnosticQuery: true });

export const imports = Object.freeze({ 'app/lobby': LOBBY_REDUCER_SOURCE });
export const topics = Object.freeze({ lobby: Object.freeze({ module: 'app/lobby' }) });
