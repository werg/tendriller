import { pinApplicationInterface } from '@tendriller/kit/helpers/pinned-interface';
import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session/browser';

/**
 * The commons: one public log that everyone writes to without joining (page access `write`).
 *
 * - `vfs`: the shared drive (`chronolog/vfs`, the drive every machine of the log mounts at /mnt),
 *   with one rule on top: a person claims a home, `/home/<name>`, and only they write below it.
 *   `/shared` is anyone's; everything else is the administrators'. Who someone is lives in one
 *   place, the commons machine's users (`os/commons` Wasm-native OS, or fallback `vm/commons`:
 *   principal -> user, a person's account on every device): `/home/ada` is the home of whoever is
 *   the user `ada` there. Claiming a home takes that user in the same fact; the drive keeps only
 *   what a home has besides its owner.
 * - `wall`: short messages everyone sees, newest first.
 *
 * - who is around: an open page says so every two minutes (`here`); the wall keeps the last time
 *   it heard from each person, one entry per person (live signals need a role on the log, and a
 *   visitor writing as a guest has none).
 */
const driveSource = `
import { vfsComponent } from 'chronolog/vfs';
import { componentProgram } from 'chronolog/reducer';
import { sha256 } from 'chronolog:crypto';

const NAME = /^[a-z][a-z0-9-]{1,30}$/;
const RESERVED = new Set(['root', 'admin', 'administrator', 'shared', 'home', 'public', 'www', 'nobody',
  'guest', 'anon', 'anonymous', 'system', 'chronolog', 'commons', 'everyone', 'wall']);
const MAX_HOMES = 10000;

function normalizePath(raw) {
  if (typeof raw !== 'string') return null;
  const parts = raw.split('/').filter(Boolean);
  for (const p of parts) if (p === '.' || p === '..' || p.length > 255) return null;
  return '/' + parts.join('/');
}

/** The account a write was signed in as (a member's or a signed-in guest's), or null. */
function accountOf(tx) {
  if (typeof tx.account === 'string' && tx.account) return tx.account;
  return tx.guest && typeof tx.guest.account === 'string' && tx.guest.account ? tx.guest.account : null;
}

/**
 * Who wrote, as the machines know them (\`signerPrincipal\` of the vm topic): the account the write
 * was signed in as, so every device of one person is the same person, else a member device's key;
 * null for an anonymous guest.
 */
function identity(tx) {
  const id = accountOf(tx) ?? (tx.guest ? null : String(tx.author));
  if (id === null) return null;
  return /^[A-Za-z0-9_.-]{1,128}$/.test(id) ? id : 'sha256-' + sha256(id);
}

/**
 * The commons runtime's users (principal -> { user, uid }), preferring the svelte Wasm-native
 * os/commons reducer and falling back to the compatibility RV64 Linux vm/commons reducer.
 */
const OS_TOPICS = ['os/commons', 'vm/commons'];
function machineUsers(ctx) {
  for (const name of OS_TOPICS) {
    const rt = ctx.topic(name);
    if (rt && typeof rt === 'object' && rt.accounts && typeof rt.accounts === 'object') return rt.accounts;
  }
  return null;
}

const isAdmin = (ctx, tx) => ctx.can('administrator', tx.author);

/**
 * The drive as this write's author sees it. The log admitted the write before the drive sees it
 * (a member's write, or a signed-in visitor's guest write, which no writer role names), so the
 * drive's own writer check passes and the home rule decides.
 */
const CTX_METHODS = ['topic', 'query', 'reject', 'mount', 'mountQuery', 'opOutcome', 'topicLastOpId', 'authorLastOpId',
  'authorLastOpTime', 'effectId', 'importLocalView', 'observe', 'keyExposures'];
// The context is frozen, so it is copied (its methods delegating), not wrapped
function admitted(ctx) {
  const view = {
    get logId() { return ctx.logId; },
    get config() { return ctx.config; },
    get views() { return ctx.views; },
    can: (capability, actor) => capability === 'writer' || ctx.can(capability, actor),
  };
  for (const key of CTX_METHODS) if (typeof ctx[key] === 'function') view[key] = (...args) => ctx[key](...args);
  return view;
}

function mayWrite({ path, action }, who, homes, users) {
  if (path === null || who === null) return false;
  if (path.startsWith('/shared/')) return true;
  if (path === '/shared' && action === 'mkdir') return true;
  // A machine run makes /home (and its user's home) before the command: making it is no change
  if (path === '/home' && action === 'mkdir') return true;
  const home = /^[/]home[/]([^/]+)(?:([/].*)|$)/.exec(path);
  if (home) {
    if (!isOwner(home[1], who, homes, users)) return false;
    // Direct writes to /home/<name> itself may only mkdir/chmod; releasing a home goes through releaseHome
    return home[2] !== undefined || action === 'mkdir' || action === 'chmod';
  }
  return false;
}

/**
 * The paths an action writes, or null when it is not a drive write the home rule knows. A machine
 * command's writes (\`applyFrom { topic }\`: the machine topic stages them for this same fact, and
 * vfs applies them all or none as the fact's author's) are every path its staged commands name.
 */
function pathsOf(input, tx, ctx) {
  if (input.action === 'applyFrom') {
    const staged = typeof input.topic === 'string' ? ctx.topic(input.topic) : null;
    const output = staged && typeof staged === 'object' ? staged.driveOutput : null;
    if (!output || output.opId !== tx.opId || !Array.isArray(output.commands)) return null;
    const paths = [];
    for (const c of output.commands) {
      const inner = c && typeof c === 'object' && c.arguments && typeof c.arguments === 'object'
        ? pathsOf({ ...c.arguments, action: c.command }, tx, ctx) : null;
      if (inner === null) return null;
      paths.push(...inner);
    }
    return paths;
  }
  switch (input.action) {
    case 'move': return [{ path: input.from, action: 'move' }, { path: input.to, action: 'move' }];
    case 'resolveConflict': return [{ path: input.conflictPath, action: 'resolveConflict' }];
    case 'mkdir': case 'writeFile': case 'writeRange': case 'append': case 'truncate':
    case 'symlink': case 'chmod': case 'delete': return [{ path: input.path, action: input.action }];
    default: return null;
  }
}

/** Whether \`who\` owns the home \`name\`: it is claimed, and they are its Linux user. */
const isOwner = (name, who, homes, users) => who !== null && users !== null && Object.hasOwn(homes, name) && users[who]?.user === name;
const homesOf = state => (state && typeof state === 'object' && state.homes && typeof state.homes === 'object') ? state.homes : {};
const keep = (outcome, homes) => outcome.ok ? { ...outcome, state: { ...outcome.state, homes } } : outcome;

const driveComponent = {
  reduce(state, tx, ctx) {
    const input = tx.payload;
    if (!input || typeof input !== 'object') return { ok: false, code: 'invalid_input' };
    const homes = { ...homesOf(state) };
    const who = identity(tx);
    const users = machineUsers(ctx);

    if (input.action === 'claimHome') {
      const name = typeof input.name === 'string' ? input.name : '';
      if (who === null) return { ok: false, code: 'sign_in_required' };
      if (!NAME.test(name) || RESERVED.has(name)) return { ok: false, code: 'invalid_name', detail: name };
      // Homes come with the commons machine's users: the name is the signer's user there (taken
      // in this same fact), and someone else's user is someone else's home
      if (users === null) return { ok: false, code: 'commons:machine_starting' };
      if (users[who]?.user !== name) {
        return Object.values(users).some(u => u.user === name) ? { ok: false, code: 'name_taken', detail: name } : { ok: false, code: 'commons:user_first', detail: name };
      }
      if (Object.hasOwn(homes, name)) return { ok: true, state };
      if (Object.keys(homes).length >= MAX_HOMES) return { ok: false, code: 'commons_full' };
      const made = vfsComponent.reduce(state, { ...tx, payload: { action: 'mkdir', path: '/home/' + name } }, admitted(ctx));
      if (!made.ok) return made;
      const displayName = tx.guest && typeof tx.guest.displayName === 'string' ? tx.guest.displayName.slice(0, 80) : null;
      homes[name] = { name, displayName, at: Number(tx.authorTimestampMs || 0) };
      return { ok: true, state: { ...made.state, homes }, events: [...(made.events ?? []), { type: 'commons.home', payload: { name } }] };
    }

    if (input.action === 'releaseHome') {
      const name = typeof input.name === 'string' ? input.name : '';
      if (!Object.hasOwn(homes, name)) return { ok: false, code: 'unknown_home' };
      if (!isOwner(name, who, homes, users) && !isAdmin(ctx, tx)) return { ok: false, code: 'not_your_home' };
      delete homes[name];
      const gone = vfsComponent.reduce(state, { ...tx, payload: { action: 'delete', path: '/home/' + name } }, admitted(ctx));
      return gone.ok ? keep(gone, homes) : { ok: true, state: { ...state, homes } };
    }

    if (!isAdmin(ctx, tx)) {
      const paths = pathsOf(input, tx, ctx);
      if (paths === null) return { ok: false, code: 'commons:admin_only', detail: String(input.action) };
      for (const { path: raw, action } of paths) {
        const path = normalizePath(raw);
        if (!mayWrite({ path, action }, who, homes, users)) return { ok: false, code: 'commons:not_yours', detail: String(path ?? raw) };
      }
    }
    return keep(vfsComponent.reduce(state, tx, admitted(ctx)), homes);
  },

  query(state, request, ctx) {
    if (request && typeof request === 'object' && request.query === 'homes') {
      return Object.values(homesOf(state)).sort((a, b) => a.at - b.at)
        .map(h => ({ name: h.name, displayName: h.displayName, at: h.at }));
    }
    const answer = vfsComponent.query(state, request, ctx);
    return request === null || request === undefined ? { ...answer, homes: homesOf(state) } : answer;
  },

  describe() {
    const vfs = vfsComponent.describe();
    const anyObj = { type: 'object', properties: {}, additionalProperties: true };
    return {
      commands: [...vfs.commands,
        { name: 'claimHome', description: 'Claim /home/<name> (a-z, 0-9, dash; 2-31): only you write below it', input: anyObj },
        { name: 'releaseHome', description: 'Give up a home (its owner or an administrator); its files go with it', input: anyObj }],
      queries: [...vfs.queries,
        { name: 'homes', description: 'Every claimed home: name, display name, when', input: anyObj }],
    };
  },
};

export default componentProgram(driveComponent);
`;

const wallProgramSource = `
import { sha256 } from 'chronolog:crypto';

const MAX_POSTS = 300;
const MIN_GAP_MS = 5000;
const HERE_GAP_MS = 60000;
const MAX_SEEN = 5000;

// Who wrote, as the drive and the machines know them (see the drive's identity)
function identity(tx) {
  const account = typeof tx.account === 'string' && tx.account ? tx.account
    : tx.guest && typeof tx.guest.account === 'string' && tx.guest.account ? tx.guest.account : null;
  const id = account ?? (tx.guest ? null : String(tx.author));
  if (id === null) return null;
  return /^[A-Za-z0-9_.-]{1,128}$/.test(id) ? id : 'sha256-' + sha256(id);
}

const implementation = {
  reduce(state, tx, ctx) {
    const cur = state && typeof state === 'object' ? state : {};
    const posts = Array.isArray(cur.posts) ? cur.posts.slice() : [];
    const input = tx.payload;
    const at = Number(tx.authorTimestampMs || 0);
    const who = identity(tx);

    if (input.action === 'post') {
      const text = typeof input.text === 'string' ? input.text.trim() : '';
      if (!text || text.length > 280) return { ok: false, code: 'invalid_text' };
      if (who === null) return { ok: false, code: 'sign_in_required' };
      let last = null;
      for (const p of posts) if (p.by === who) last = p;
      if (last && at - last.at < MIN_GAP_MS) return { ok: false, code: 'too_fast' };
      const displayName = tx.guest && typeof tx.guest.displayName === 'string' ? tx.guest.displayName.slice(0, 80) : null;
      posts.push({ id: tx.opId, by: who, displayName, text, at });
      return { ok: true, state: { ...cur, posts: posts.slice(-MAX_POSTS) } };
    }

    if (input.action === 'here') {
      if (who === null) return { ok: false, code: 'sign_in_required' };
      const seen = { ...(cur.seen ?? {}) };
      const before = seen[who];
      if (before && at - before < HERE_GAP_MS) return { ok: true, state: cur };
      seen[who] = at;
      const names = Object.keys(seen);
      if (names.length > MAX_SEEN) {
        names.sort((a, b) => seen[a] - seen[b]);
        for (const old of names.slice(0, names.length - MAX_SEEN)) delete seen[old];
      }
      return { ok: true, state: { ...cur, seen } };
    }

    if (input.action === 'removePost') {
      const index = posts.findIndex(p => p.id === input.id);
      if (index < 0) return { ok: false, code: 'unknown_post' };
      if (posts[index].by !== who && !ctx.can('administrator', tx.author)) return { ok: false, code: 'not_yours' };
      posts.splice(index, 1);
      return { ok: true, state: { ...cur, posts } };
    }

    return { ok: false, code: 'unknown_action' };
  },

  query(state) {
    const cur = state && typeof state === 'object' ? state : {};
    return { posts: (Array.isArray(cur.posts) ? cur.posts : []).slice().reverse(), seen: cur.seen ?? {} };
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

const pid = { type: 'string', pattern: '^[A-Za-z0-9._-]{1,64}$' };
const processCommand = (command, description, fields) => defineCommand({
  topic: 'procs', command, description,
  input: { type: 'object', properties: { pid, ...fields }, required: ['pid', ...Object.keys(fields)], additionalProperties: false },
});

export const definition = defineApplication({
  id: 'commons',
  version: '1',
  commands: {
    proc_fork: processCommand('fork', 'Fork a suspended process into a new PID.', { childPid: pid }),
    proc_signal: processCommand('signal', 'Send an interrupt to a process.', {
      signal: { type: 'string', enum: ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGUSR1', 'SIGUSR2'] },
    }),
    proc_deliver: processCommand('deliver', 'Deliver a message and optionally advance one quantum.', {
      data: { type: 'string', maxLength: 4096 }, kind: { type: 'string', enum: ['message', 'stdin'] }, step: { type: 'boolean' },
    }),
    post: defineCommand({
      description: 'Write on the wall (up to 280 characters; one post every 5 seconds).',
      input: { type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 280 } }, required: ['text'], additionalProperties: false },
      topic: 'wall',
      command: 'post',
    }),
    here: defineCommand({
      description: 'Say you are around (an open page does, every two minutes).',
      input: { type: 'object', properties: {}, additionalProperties: false },
      topic: 'wall',
      command: 'here',
    }),
    removePost: defineCommand({
      description: 'Take a post off the wall (its author or an administrator).',
      input: { type: 'object', properties: { id: { type: 'string', minLength: 1, maxLength: 256 } }, required: ['id'], additionalProperties: false },
      topic: 'wall',
      command: 'removePost',
    }),
  },
  queries: {
    proc_list: defineQuery({
      topic: 'procs', query: 'tree', description: 'Process hierarchy, status, open descriptors and fuel.',
      input: { type: 'object', properties: {}, additionalProperties: false },
    }),
    wall: defineQuery({
      description: 'The wall, newest first, and when each person was last around.',
      input: { anyOf: [{ type: 'null' }, { type: 'object', properties: {}, additionalProperties: false }] },
      topic: 'wall',
      query: 'wall',
    }),
  },
});

export const WALL_REDUCER_SOURCE = pinApplicationInterface(wallProgramSource, { topic: 'wall', ...definition, diagnosticQuery: true });

export const imports = Object.freeze({ 'app/wall': WALL_REDUCER_SOURCE, 'app/drive': driveSource });
export const topics = Object.freeze({
  wall: Object.freeze({ module: 'app/wall' }),
  // The drive and shared machines (`os/<name>` Wasm-native OS, bound at setup) fold in their own
  // domain: a machine command one device waits on never holds up the wall
  vfs: Object.freeze({ module: 'app/drive', domain: 'os' }),
});
