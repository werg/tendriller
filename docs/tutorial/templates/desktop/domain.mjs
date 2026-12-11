import { pinApplicationInterface } from '@tendriller/kit/helpers/pinned-interface';
import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session/browser';

/**
 * Chronolog Workspace:
 * - `wm` topic (default domain): shared multiplayer window roster, registered Wasm interactive
 *   apps, and shared agentic edit proposals (`openProposal`, `acceptProposal`, `rejectProposal`)
 *   with live `appRevision`. Focus and Split/Focus layout live per-tab locally (with opt-in
 *   ephemeral `os.presence` Follow mode — 0 log writes).
 * - `vfs` topic (domain `os`): shared demand-paged `chronolog/vfs` mounted at `/mnt` by `os/desktop`
 *   and `procs` (`chronolog/proc-tree`), provisioned via `DESKTOP_SANDBOX` in `setup.mjs`.
 */
const wmProgramSource = `
const WM_FORMAT = 'chronolog-wm/v4';
const MAX_WINDOWS = 16;
const MAX_WINDOWS_PER_USER = 10;
const MAX_PROPOSALS = 24;
const MAX_PROPOSALS_PER_USER = 6;
const PROPOSAL_COOLDOWN_MS = 2000;
const ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const KINDS = new Set(['terminal', 'tui', 'canvas', 'view', 'editor', 'agent-studio', 'preview', 'procs', 'sqlite-studio', 'git-viewer', 'markdown-studio']);

const isAdmin = (ctx, tx) => Boolean(ctx && typeof ctx.can === 'function' && ctx.can('administrator', tx.author));

function principalOf(tx) {
  if (typeof tx.account === 'string' && tx.account) return tx.account;
  if (tx.guest && typeof tx.guest.account === 'string' && tx.guest.account) return tx.guest.account;
  return String(tx.author);
}

function normalize(state) {
  if (!state || typeof state !== 'object' || state.format !== WM_FORMAT) {
    return {
      format: WM_FORMAT,
      nextOrder: 1,
      appRevision: 1,
      demoLock: false,
      windows: {},
      apps: {},
      proposals: {},
    };
  }
  return {
    format: WM_FORMAT,
    nextOrder: Number.isSafeInteger(state.nextOrder) && state.nextOrder > 0 ? state.nextOrder : 1,
    appRevision: Number.isSafeInteger(state.appRevision) && state.appRevision > 0 ? state.appRevision : 1,
    demoLock: Boolean(state.demoLock),
    windows: { ...(state.windows ?? {}) },
    apps: { ...(state.apps ?? {}) },
    proposals: { ...(state.proposals ?? {}) },
  };
}

const implementation = {
  reduce(state, tx, ctx) {
    const cur = normalize(state);
    const input = tx.payload ?? {};
    const at = Number(tx.authorTimestampMs || 0);
    const who = principalOf(tx);
    const admin = isAdmin(ctx, tx);

    if (input.action === 'registerApp') {
      if (!admin) return { ok: false, code: 'wm:admin_only' };
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      const descriptorRef = typeof input.descriptorRef === 'string' ? input.descriptorRef : '';
      if (!ID_RE.test(name) || !descriptorRef.startsWith('cas:sha256-')) return { ok: false, code: 'invalid_app' };
      cur.apps[name] = { name, descriptorRef, kind: typeof input.kind === 'string' ? input.kind : 'tui' };
      return { ok: true, state: cur };
    }

    if (input.action === 'setDemoLock') {
      if (!admin) return { ok: false, code: 'wm:admin_only' };
      cur.demoLock = Boolean(input.lockLiveApp ?? input.locked);
      return { ok: true, state: cur };
    }

    if (input.action === 'resetDemo') {
      if (!admin) return { ok: false, code: 'wm:admin_only' };
      for (const [id, w] of Object.entries(cur.windows)) {
        if (!w.pinned) delete cur.windows[id];
      }
      for (const [id, p] of Object.entries(cur.proposals)) {
        if (p.status !== 'accepted') delete cur.proposals[id];
      }
      return { ok: true, state: cur };
    }

    if (input.action === 'openWindow') {
      const id = typeof input.id === 'string' && ID_RE.test(input.id) ? input.id : ('win-' + String(tx.opId).slice(0, 12));
      const kind = typeof input.kind === 'string' && KINDS.has(input.kind) ? input.kind : 'terminal';
      const existing = cur.windows[id];
      if (!existing) {
        if (!admin) {
          const owned = Object.values(cur.windows).filter(w => w.owner === who).length;
          if (owned >= MAX_WINDOWS_PER_USER) return { ok: false, code: 'wm:window_limit' };
        }
        if (Object.keys(cur.windows).length >= MAX_WINDOWS) {
          const evict = Object.values(cur.windows)
            .filter(w => !w.pinned)
            .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))[0];
          if (!evict) return { ok: false, code: 'too_many_windows' };
          delete cur.windows[evict.id];
        }
      }
      const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 80) : kind;
      cur.windows[id] = {
        id,
        title,
        kind,
        appName: typeof input.appName === 'string' ? input.appName.slice(0, 64) : (existing?.appName ?? null),
        pid: typeof input.pid === 'string' ? input.pid.slice(0, 64) : (existing?.pid ?? null),
        path: typeof input.path === 'string' ? input.path.slice(0, 256) : (existing?.path ?? null),
        order: existing ? existing.order : cur.nextOrder++,
        owner: existing ? existing.owner : who,
        pinned: admin ? (input.pinned !== undefined ? Boolean(input.pinned) : Boolean(existing?.pinned)) : Boolean(existing?.pinned),
        updatedAtMs: at,
      };
      return { ok: true, state: cur };
    }

    if (input.action === 'closeWindow') {
      const id = typeof input.id === 'string' ? input.id : '';
      const existing = cur.windows[id];
      if (!existing) return { ok: true, state: cur };
      if (existing.pinned && !admin) return { ok: false, code: 'wm:pinned_window' };
      if (existing.owner && existing.owner !== who && !admin) return { ok: false, code: 'wm:not_window_owner' };
      delete cur.windows[id];
      return { ok: true, state: cur };
    }

    if (input.action === 'openProposal') {
      const id = typeof input.id === 'string' && ID_RE.test(input.id) ? input.id : ('prop-' + String(tx.opId).slice(0, 10));
      if (!admin && !Object.hasOwn(cur.proposals, id)) {
        const mine = Object.values(cur.proposals).filter(p => p.owner === who);
        const openMine = mine.filter(p => p.status === 'open');
        if (openMine.length >= MAX_PROPOSALS_PER_USER) return { ok: false, code: 'wm:proposal_limit' };
        const latestAt = mine.reduce((max, p) => Math.max(max, Number(p.createdAtMs || 0)), 0);
        if (latestAt > 0 && at > 0 && at - latestAt < PROPOSAL_COOLDOWN_MS) return { ok: false, code: 'wm:rate_limited' };
      }
      const keys = Object.keys(cur.proposals);
      if (!Object.hasOwn(cur.proposals, id) && keys.length >= MAX_PROPOSALS) {
        const oldest = keys.sort((a, b) => (cur.proposals[a].createdAtMs ?? 0) - (cur.proposals[b].createdAtMs ?? 0))[0];
        if (oldest) delete cur.proposals[oldest];
      }
      const targetPath = typeof input.targetPath === 'string' ? input.targetPath.slice(0, 256) : '/shared/app/page.tsx';
      const stagingDir = typeof input.stagingDir === 'string' ? input.stagingDir.slice(0, 256) : '';
      const rawBuild = input.build && typeof input.build === 'object' ? input.build : null;
      const build = rawBuild ? {
        ok: Boolean(rawBuild.ok),
        totalBytes: Number.isFinite(Number(rawBuild.totalBytes)) ? Number(rawBuild.totalBytes) : 0,
        treeRoot: typeof rawBuild.treeRoot === 'string' ? rawBuild.treeRoot.slice(0, 128) : '',
        diagnostics: typeof rawBuild.diagnostics === 'string' ? rawBuild.diagnostics.slice(0, 1000) : '',
      } : null;
      cur.proposals[id] = {
        id,
        title: typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 120) : 'Agent Proposal',
        summary: typeof input.summary === 'string' ? input.summary.slice(0, 400) : '',
        author: typeof input.author === 'string' && input.author.trim() ? input.author.trim().slice(0, 64) : who,
        owner: who,
        targetPath,
        stagingDir,
        status: 'open',
        build,
        createdAtMs: at,
        updatedAtMs: at,
      };
      return { ok: true, state: cur };
    }

    if (input.action === 'acceptProposal') {
      if (cur.demoLock && !admin) return { ok: false, code: 'wm:demo_locked' };
      const id = typeof input.id === 'string' ? input.id : '';
      const existing = cur.proposals[id];
      if (!existing) return { ok: false, code: 'unknown_proposal' };
      cur.proposals[id] = { ...existing, status: 'accepted', acceptedBy: who, updatedAtMs: at };
      cur.appRevision += 1;
      return { ok: true, state: cur };
    }

    if (input.action === 'rejectProposal') {
      const id = typeof input.id === 'string' ? input.id : '';
      const existing = cur.proposals[id];
      if (!existing) return { ok: false, code: 'unknown_proposal' };
      if (cur.demoLock && existing.owner !== who && !admin) return { ok: false, code: 'wm:demo_locked' };
      cur.proposals[id] = { ...existing, status: 'rejected', rejectedBy: who, updatedAtMs: at };
      return { ok: true, state: cur };
    }

    return { ok: false, code: 'unknown_action' };
  },

  query(state) {
    const cur = normalize(state);
    const list = Object.values(cur.windows).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const proposalList = Object.values(cur.proposals).sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0));
    return {
      format: cur.format,
      appRevision: cur.appRevision,
      demoLock: cur.demoLock,
      windows: cur.windows,
      list,
      apps: cur.apps,
      proposals: cur.proposals,
      proposalList,
    };
  },
};

const applicationProgram = {
  reduce(state, tx, ctx) {
    const req = tx.payload;
    if (!req || typeof req.command !== 'string' || !Object.hasOwn(req, 'arguments')) return { ok: false, code: 'invalid_command' };
    return implementation.reduce(state, { ...tx, payload: { ...req.arguments, action: req.command } }, ctx);
  },
  query(state, req, ctx) {
    return implementation.query(state, req && typeof req === 'object' ? { query: req.query, ...(req.arguments ?? {}) } : null, ctx);
  },
};
`;

const vfsBridgeSource = `
import { vfsComponent } from 'chronolog/vfs';
import { componentProgram } from 'chronolog/reducer';

const MAX_PUBLIC_FILE_BYTES = 256 * 1024;
const CTX_METHODS = ['topic', 'query', 'reject', 'mount', 'mountQuery', 'opOutcome', 'topicLastOpId', 'authorLastOpId',
  'authorLastOpTime', 'effectId', 'importLocalView', 'observe', 'keyExposures'];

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

function normPath(raw) {
  if (typeof raw !== 'string') return '';
  return '/' + raw.split('/').filter(p => p && p !== '.').join('/');
}

function checkVfsPolicy(payload, tx, ctx) {
  if (!payload || typeof payload !== 'object') return null;
  const admin = Boolean(ctx && typeof ctx.can === 'function' && ctx.can('administrator', tx.author));
  if (admin) return null;
  const wm = typeof ctx?.topic === 'function' ? ctx.topic('wm') : null;
  const demoLocked = Boolean(wm && typeof wm === 'object' && wm.demoLock);
  const checkOne = (action, args) => {
    const paths = action === 'move' ? [normPath(args.from), normPath(args.to)] : [normPath(args.path)];
    for (const p of paths) {
      if (p === '/system' || p.startsWith('/system/')) return { ok: false, code: 'vfs:admin_only' };
      if (demoLocked && (p === '/shared/app' || p.startsWith('/shared/app/'))) return { ok: false, code: 'vfs:demo_locked' };
    }
    if (action === 'writeFile') {
      const len = typeof args.text === 'string' ? args.text.length
        : (typeof args.base64 === 'string' ? Math.ceil(args.base64.length * 0.75) : 0);
      if (len > MAX_PUBLIC_FILE_BYTES) return { ok: false, code: 'vfs:file_too_large' };
    }
    return null;
  };
  if (payload.action === 'applyFrom') {
    const staged = typeof payload.topic === 'string' && typeof ctx?.topic === 'function' ? ctx.topic(payload.topic) : null;
    const out = staged && typeof staged === 'object' ? staged.driveOutput : null;
    if (out && out.opId === tx.opId && Array.isArray(out.commands)) {
      for (const c of out.commands) {
        if (c && typeof c === 'object' && c.arguments && typeof c.arguments === 'object') {
          const denied = checkOne(c.command, c.arguments);
          if (denied) return denied;
        }
      }
    }
    return null;
  }
  return checkOne(payload.action, payload);
}

export default componentProgram({
  reduce(state, tx, ctx) {
    const denied = checkVfsPolicy(tx.payload, tx, ctx);
    if (denied) return denied;
    return vfsComponent.reduce(state, tx, admitted(ctx));
  },
  query(state, req, ctx) {
    return vfsComponent.query(state, req, ctx);
  },
  describe() {
    return vfsComponent.describe();
  },
});
`;

const anyObj = { type: 'object', properties: {}, additionalProperties: true };

export const definition = defineApplication({
  id: 'desktop',
  version: '1',
  commands: {
    registerApp: defineCommand({ description: 'Register a pre-compiled proc-tree Wasm app descriptor (admin only).', input: anyObj, topic: 'wm', command: 'registerApp' }),
    setDemoLock: defineCommand({ description: 'Toggle public-demo lock protecting live app promotion and /shared/app writes (admin only).', input: anyObj, topic: 'wm', command: 'setDemoLock' }),
    resetDemo: defineCommand({ description: 'Close non-pinned shared windows and clear open/rejected proposals (admin only).', input: anyObj, topic: 'wm', command: 'resetDemo' }),
    openWindow: defineCommand({ description: 'Open a shared multiplayer window in the workspace.', input: anyObj, topic: 'wm', command: 'openWindow' }),
    closeWindow: defineCommand({ description: 'Close a shared window.', input: anyObj, topic: 'wm', command: 'closeWindow' }),
    openProposal: defineCommand({ description: 'Open a branch-previewed agentic edit proposal with unified diff.', input: anyObj, topic: 'wm', command: 'openProposal' }),
    acceptProposal: defineCommand({ description: 'Accept a proposal and bump live appRevision across all connected peers.', input: anyObj, topic: 'wm', command: 'acceptProposal' }),
    rejectProposal: defineCommand({ description: 'Reject a proposal without modifying shared app files.', input: anyObj, topic: 'wm', command: 'rejectProposal' }),
    vfsWrite: defineCommand({ description: 'Write a UTF-8 file directly to the shared VFS.', input: anyObj, topic: 'vfs', command: 'writeFile' }),
    vfsMkdir: defineCommand({ description: 'Create a directory in the shared VFS.', input: anyObj, topic: 'vfs', command: 'mkdir' }),
    vfsDelete: defineCommand({ description: 'Delete a file or directory in the shared VFS.', input: anyObj, topic: 'vfs', command: 'delete' }),
  },
  queries: {
    wm: defineQuery({ description: 'All shared windows, registered Wasm apps, and live edit proposals.', input: { anyOf: [{ type: 'null' }, anyObj] }, topic: 'wm', query: 'wm' }),
    vfsRead: defineQuery({ description: 'Read a range of bytes/text from the shared VFS.', input: anyObj, topic: 'vfs', query: 'readRange' }),
    vfsList: defineQuery({ description: 'List entries in a shared VFS directory.', input: anyObj, topic: 'vfs', query: 'readdir' }),
    vfsStat: defineQuery({ description: 'Stat a path in the shared VFS.', input: anyObj, topic: 'vfs', query: 'stat' }),
  },
});

export const WM_REDUCER_SOURCE = pinApplicationInterface(wmProgramSource, { topic: 'wm', ...definition, diagnosticQuery: true });
export const imports = Object.freeze({ 'app/wm': WM_REDUCER_SOURCE, 'app/vfs': vfsBridgeSource });
export const topics = Object.freeze({
  wm: Object.freeze({ module: 'app/wm' }),
  vfs: Object.freeze({ module: 'app/vfs', domain: 'os' }),
});
