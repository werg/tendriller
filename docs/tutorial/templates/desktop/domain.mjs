import { pinApplicationInterface } from '@tendriller/kit/helpers/pinned-interface';
import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session/browser';

/**
 * Chronolog Workspace:
 * - `wm` topic (default domain): zero-overlap tiling/switcher window list, active focus,
 *   registered Wasm interactive apps, and shared agentic edit proposals (`openProposal`,
 *   `attachProposalBuild`, `acceptProposal`, `rejectProposal`) with live `appRevision`.
 * - `vfs` topic (domain `os`): shared demand-paged `chronolog/vfs` mounted at `/mnt` by `os/desktop`
 *   and `procs` (`chronolog/proc-tree`), both bound in `setup.mjs`.
 */
const wmProgramSource = `
const WM_FORMAT = 'chronolog-wm/v3';
const MAX_WINDOWS = 32;
const MAX_PROPOSALS = 24;
const ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const KINDS = new Set(['terminal', 'tui', 'canvas', 'view', 'editor', 'agent-studio', 'preview', 'procs', 'sqlite-studio', 'git-viewer', 'markdown-studio']);
const LAYOUTS = new Set(['grid', 'focus']);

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
      layout: 'grid',
      focusedId: null,
      windows: {},
      apps: {},
      proposals: {},
    };
  }
  return {
    format: WM_FORMAT,
    nextOrder: Number.isSafeInteger(state.nextOrder) && state.nextOrder > 0 ? state.nextOrder : 1,
    appRevision: Number.isSafeInteger(state.appRevision) && state.appRevision > 0 ? state.appRevision : 1,
    layout: LAYOUTS.has(state.layout) ? state.layout : 'grid',
    focusedId: typeof state.focusedId === 'string' ? state.focusedId : null,
    windows: { ...(state.windows ?? {}) },
    apps: { ...(state.apps ?? {}) },
    proposals: { ...(state.proposals ?? {}) },
  };
}

const implementation = {
  reduce(state, tx) {
    const cur = normalize(state);
    const input = tx.payload ?? {};
    const at = Number(tx.authorTimestampMs || 0);
    const who = principalOf(tx);

    if (input.action === 'registerApp') {
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      const descriptorRef = typeof input.descriptorRef === 'string' ? input.descriptorRef : '';
      if (!ID_RE.test(name) || !descriptorRef.startsWith('cas:sha256-')) return { ok: false, code: 'invalid_app' };
      cur.apps[name] = { name, descriptorRef, kind: typeof input.kind === 'string' ? input.kind : 'tui' };
      return { ok: true, state: cur };
    }

    if (input.action === 'openWindow') {
      const id = typeof input.id === 'string' && ID_RE.test(input.id) ? input.id : ('win-' + String(tx.opId).slice(0, 12));
      const kind = typeof input.kind === 'string' && KINDS.has(input.kind) ? input.kind : 'terminal';
      if (!Object.hasOwn(cur.windows, id) && Object.keys(cur.windows).length >= MAX_WINDOWS) {
        return { ok: false, code: 'too_many_windows' };
      }
      const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 80) : kind;
      const existing = cur.windows[id];
      cur.windows[id] = {
        id,
        title,
        kind,
        appName: typeof input.appName === 'string' ? input.appName.slice(0, 64) : (existing?.appName ?? null),
        pid: typeof input.pid === 'string' ? input.pid.slice(0, 64) : (existing?.pid ?? null),
        path: typeof input.path === 'string' ? input.path.slice(0, 256) : (existing?.path ?? null),
        order: existing ? existing.order : cur.nextOrder++,
        owner: existing ? existing.owner : who,
        updatedAtMs: at,
      };
      cur.focusedId = id;
      return { ok: true, state: cur };
    }

    if (input.action === 'focusWindow') {
      const id = typeof input.id === 'string' ? input.id : '';
      if (!Object.hasOwn(cur.windows, id)) return { ok: false, code: 'unknown_window' };
      cur.focusedId = id;
      return { ok: true, state: cur };
    }

    if (input.action === 'setLayout') {
      const layout = typeof input.layout === 'string' && LAYOUTS.has(input.layout) ? input.layout : null;
      if (!layout) return { ok: false, code: 'invalid_layout' };
      cur.layout = layout;
      return { ok: true, state: cur };
    }

    if (input.action === 'closeWindow') {
      const id = typeof input.id === 'string' ? input.id : '';
      if (!Object.hasOwn(cur.windows, id)) return { ok: true, state: cur };
      delete cur.windows[id];
      if (cur.focusedId === id) {
        const remaining = Object.values(cur.windows).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
        cur.focusedId = remaining.length ? remaining[remaining.length - 1].id : null;
      }
      return { ok: true, state: cur };
    }

    if (input.action === 'openProposal') {
      const id = typeof input.id === 'string' && ID_RE.test(input.id) ? input.id : ('prop-' + String(tx.opId).slice(0, 10));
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
        targetPath,
        stagingDir,
        status: 'open',
        build,
        createdAtMs: at,
        updatedAtMs: at,
      };
      return { ok: true, state: cur };
    }

    if (input.action === 'attachProposalBuild') {
      const id = typeof input.id === 'string' ? input.id : '';
      const existing = cur.proposals[id];
      if (!existing) return { ok: false, code: 'unknown_proposal' };
      cur.proposals[id] = {
        ...existing,
        build: {
          ok: Boolean(input.ok),
          totalBytes: Number.isFinite(Number(input.totalBytes)) ? Number(input.totalBytes) : 0,
          treeRoot: typeof input.treeRoot === 'string' ? input.treeRoot.slice(0, 128) : '',
          diagnostics: typeof input.diagnostics === 'string' ? input.diagnostics.slice(0, 4000) : '',
          srcdoc: typeof input.srcdoc === 'string' ? input.srcdoc.slice(0, 96000) : '',
          view: input.view && typeof input.view === 'object' ? input.view : null,
        },
        updatedAtMs: at,
      };
      return { ok: true, state: cur };
    }

    if (input.action === 'acceptProposal') {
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
      layout: cur.layout,
      focusedId: cur.focusedId,
      appRevision: cur.appRevision,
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

export default componentProgram({
  reduce(state, tx, ctx) {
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
    registerApp: defineCommand({ description: 'Register a pre-compiled proc-tree Wasm app descriptor.', input: anyObj, topic: 'wm', command: 'registerApp' }),
    openWindow: defineCommand({ description: 'Open a shared multiplayer window in the workspace.', input: anyObj, topic: 'wm', command: 'openWindow' }),
    focusWindow: defineCommand({ description: 'Switch active focus to a shared window.', input: anyObj, topic: 'wm', command: 'focusWindow' }),
    setLayout: defineCommand({ description: 'Switch workspace layout between side-by-side grid and single-window focus.', input: anyObj, topic: 'wm', command: 'setLayout' }),
    closeWindow: defineCommand({ description: 'Close a shared window.', input: anyObj, topic: 'wm', command: 'closeWindow' }),
    openProposal: defineCommand({ description: 'Open a branch-previewed agentic edit proposal with unified diff.', input: anyObj, topic: 'wm', command: 'openProposal' }),
    attachProposalBuild: defineCommand({ description: 'Attach Oxc Wasm build diagnostics, chronolog-view/v1 card, and live preview srcdoc to a proposal.', input: anyObj, topic: 'wm', command: 'attachProposalBuild' }),
    acceptProposal: defineCommand({ description: 'Accept a proposal and bump live appRevision across all connected peers.', input: anyObj, topic: 'wm', command: 'acceptProposal' }),
    rejectProposal: defineCommand({ description: 'Reject a proposal without modifying shared app files.', input: anyObj, topic: 'wm', command: 'rejectProposal' }),
  },
  queries: {
    wm: defineQuery({ description: 'All shared windows, active focus, layout, registered Wasm apps, and live edit proposals.', input: { anyOf: [{ type: 'null' }, anyObj] }, topic: 'wm', query: 'wm' }),
  },
});

export const WM_REDUCER_SOURCE = pinApplicationInterface(wmProgramSource, { topic: 'wm', ...definition, diagnosticQuery: true });
export const imports = Object.freeze({ 'app/wm': WM_REDUCER_SOURCE, 'app/vfs': vfsBridgeSource });
export const topics = Object.freeze({
  wm: Object.freeze({ module: 'app/wm' }),
  vfs: Object.freeze({ module: 'app/vfs', domain: 'os' }),
});
