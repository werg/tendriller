// Who writes here as a guest, from the page's grants (as session/log-grants.mjs guestWritesOf):
// `writer` below the page for `@anyone` or `@signed-in`, on topics (`topics`) or whole domains (null)
export function guestsOf(app) {
  const below = (app.grants?.() ?? []).filter(g => g.target !== 'page' && (g.subject === '@anyone' || g.subject === '@signed-in') && g.role === 'writer');
  if (below.length === 0) return null;
  const who = below.some(g => g.subject === '@anyone') ? 'anyone' : 'signed-in';
  const targets = below.filter(g => g.subject === (who === 'anyone' ? '@anyone' : '@signed-in')).map(g => g.target);
  return { who, topics: targets.every(t => t.startsWith('topic:')) ? targets.map(t => t.slice('topic:'.length)) : null };
}
import { roomProcessPermissions, submitProcessWindow } from './proc-operation.mjs';

const command = (topic, name, args) => ({ topic, command: name, input: { command: name, arguments: args } });

const processActions = ['compute', 'deliver', 'signal', 'fork'];
const processPermissions = (permissions, inherited, replacement) => Object.fromEntries(
  processActions.map(action => {
    const rule = permissions?.[action] ?? inherited;
    return [action, rule === inherited ? replacement : rule];
  }),
);

// A scratchpad process is controlled by its local signer, even when that
// signer has no writer role on the published log.
function scratchpadUpdates(updates) {
  return updates.map(update => {
    if (update.topic !== 'procs' || (update.command ?? update.input?.command) !== 'spawn') return update;
    const args = update.input?.arguments;
    if (!args || typeof args !== 'object') return update;
    return {
      ...update,
      input: { ...update.input, arguments: {
        ...args,
        permissions: processPermissions(args.permissions, 'writers', 'owner'),
      } },
    };
  });
}


/** A browser's disposable scratchpads. Only an explicit process share exports checkpoint bytes. */
export function localSandboxExtensions({ app, names }) {
  const sandboxes = new Map();
  const get = domain => {
    let pending = sandboxes.get(domain);
    if (!pending) {
      pending = app.branch({ domain, follow: false, scratchpad: true }).catch(error => {
        if (sandboxes.get(domain) === pending) sandboxes.delete(domain);
        throw error;
      });
      sandboxes.set(domain, pending);
    }
    return pending;
  };
  const closeDomain = async domain => {
    const pending = sandboxes.get(domain);
    sandboxes.delete(domain);
    const branch = await pending?.catch(() => null);
    await branch?.close();
  };
  const canAuthorShared = async (targetTopics = ['procs']) => {
    if (app.can('write')) return true;
    const guests = guestsOf(app);
    if (!guests) return false;
    const guestAllowed = guests.who === 'anyone' || Boolean((await names?.state())?.signedIn);
    return guestAllowed && (guests.topics === null || targetTopics.every(topic => guests.topics.includes(topic)));
  };
  const firstRejection = outcomes => {
    if (!Array.isArray(outcomes) || outcomes.length === 0) return 'empty_outcomes';
    const bad = outcomes.find(o => o?.outcome !== 'accepted' && o?.status !== 'accepted');
    return bad ? String(bad.reason ?? bad.outcome ?? bad.status ?? 'rejected') : null;
  };
  const methods = {
    'sandbox.warm': async ({ domain = 'os', casRefs = [] } = {}) => {
      await get(domain);
      if (Array.isArray(casRefs) && casRefs.length && typeof app.cas?.get === 'function') {
        const hashes = casRefs
          .filter(ref => typeof ref === 'string' && ref.startsWith('cas:sha256-'))
          .map(ref => ref.slice('cas:sha256-'.length))
          .slice(0, 8);
        await Promise.all(hashes.map(hash => app.cas.get(hash).catch(() => null)));
      }
      return { ok: true };
    },
    'sandbox.submit': async ({ domain = 'os', updates = [], authorTimeMs, assumes } = {}) =>
      (await get(domain)).submit({ updates: scratchpadUpdates(updates), authorTimeMs, assumes }),
    'sandbox.simulate': async ({ domain = 'os', mode = 'private', updates = [], operationId, authorTimeMs, assumes, selectProcess } = {}) => {
      // The process planner checks every outcome and any staged drive effects.
      // Other processes and topic states can stay in the worker.
      const reply = result => {
        if (!selectProcess) return result;
        const { topic, pid } = selectProcess;
        const state = result.states?.[topic];
        const proc = state?.procs?.[pid];
        return { outcomes: result.outcomes, states: { [topic]: {
          procs: { [pid]: proc }, driveOutput: state?.driveOutput, staged: state?.staged,
        } } };
      };
      if (mode === 'private') {
        return reply(await (await get(domain)).simulate({ updates: scratchpadUpdates(updates), authorTimeMs, assumes }));
      }
      if (await canAuthorShared([...new Set(updates.map(u => u.topic))])) {
        return reply(await app.simulate({
          updates,
          ...(operationId !== undefined ? { operationId } : {}),
          ...(authorTimeMs !== undefined ? { authorTimeMs } : {}),
          ...(assumes !== undefined ? { assumes } : {}),
        }));
      }
      const probe = await app.branch({ domain, follow: false, scratchpad: true });
      try {
        return reply(await probe.simulate({ updates, authorTimeMs, assumes }));
      } finally {
        await probe.close().catch(() => {});
      }
    },
    /**
     * Evaluate one or more ephemeral provisional batches against either the live shared domain
     * or the private scratchpad branch in a single Worker RPC, without writing any log fact.
     * On the 1-batch shared fast path with an authorable identity, uses `app.simulate` so
     * Chronolog caches the exact Wasm derivation answer for the upcoming debounced commit.
     */
    'sandbox.previewProvisional': async ({ domain = 'os', mode = 'shared', pid, topic = 'procs', batches = [] } = {}) => {
      if (!Array.isArray(batches) || batches.length === 0) {
        const proc = mode === 'private'
          ? await (await get(domain)).query(topic, { query: 'get', arguments: { pid } }).catch(() => null)
          : await app.query(topic, { query: 'get', arguments: { pid } }).catch(() => null);
        return { proc, batchResults: [] };
      }
      if (mode === 'private') {
        const branch = await get(domain);
        const b = batches[0];
        const res = await branch.simulate({ updates: b.updates, authorTimeMs: b.authorTimeMs });
        const reason = firstRejection(res.outcomes);
        return {
          proc: reason ? null : (res.states?.[topic]?.procs?.[pid] ?? null),
          batchResults: [{ batchId: b.batchId, accepted: !reason, conflict: Boolean(reason), reason, outcomes: res.outcomes }],
        };
      }
      const canWriteShared = await canAuthorShared([topic]);
      if (batches.length === 1 && canWriteShared) {
        const b = batches[0];
        try {
          const res = await app.simulate({
            updates: b.updates,
            ...(b.operationId !== undefined ? { operationId: b.operationId } : {}),
            ...(b.authorTimeMs !== undefined ? { authorTimeMs: b.authorTimeMs } : {}),
          });
          const reason = firstRejection(res.outcomes);
          return {
            proc: reason ? null : (res.states?.[topic]?.procs?.[pid] ?? null),
            batchResults: [{ batchId: b.batchId, accepted: !reason, conflict: Boolean(reason), reason, outcomes: res.outcomes }],
          };
        } catch (err) {
          return {
            proc: null,
            batchResults: [{ batchId: b.batchId, accepted: false, conflict: true, reason: String(err?.message ?? err), outcomes: [] }],
          };
        }
      }
      const probe = await app.branch({ domain, follow: false, scratchpad: !canWriteShared });
      try {
        const batchResults = [];
        const accepted = new Set();
        let lastProc = null;
        for (const b of batches) {
          if (b.dependsOn?.some(id => !accepted.has(id))) {
            batchResults.push({ batchId: b.batchId, accepted: false, conflict: true, reason: 'proc:predecessor_refused', outcomes: [] });
            continue;
          }
          try {
            const res = await probe.submit({ updates: b.updates, ...(b.authorTimeMs !== undefined ? { authorTimeMs: b.authorTimeMs } : {}) });
            const reason = res.accepted ? null : (firstRejection(res.outcomes) ?? 'rejected');
            if (res.accepted) {
              accepted.add(b.batchId);
              lastProc = res.states?.[topic]?.procs?.[pid] ?? lastProc;
            }
            batchResults.push({ batchId: b.batchId, accepted: res.accepted, conflict: !res.accepted, reason, outcomes: res.outcomes });
          } catch (err) {
            batchResults.push({ batchId: b.batchId, accepted: false, conflict: true, reason: String(err?.message ?? err), outcomes: [] });
          }
        }
        if (!lastProc) {
          lastProc = await probe.query(topic, { query: 'get', arguments: { pid } }).catch(() => null);
        }
        return { proc: lastProc, batchResults };
      } finally {
        await probe.close().catch(() => {});
      }
    },
    /** Probe the exact cumulative batch with a single continuation quantum. */
    'sandbox.resolveConflict': async ({ domain = 'os', mode = 'shared', pid, topic = 'procs', opUpdates = [], authorTimeMs, dependencies = [] } = {}) => {
      const probe = mode === 'private' ? await get(domain) :
        await app.branch({ domain, follow: false, scratchpad: !await canAuthorShared([topic]) });
      const acceptedIndices = [];
      const acceptedUpdates = [];
      const rejected = [];
      let proc = null;
      try {
        for (const [index, single] of opUpdates.entries()) {
          if (!Array.isArray(single) || single.length === 0) continue;
          if (dependencies[index]?.some(i => !acceptedIndices.includes(i))) {
            rejected.push({ index, reason: 'proc:predecessor_refused' });
            continue;
          }
          try {
            const all = [...acceptedUpdates, ...single];
            const updates = all.map((update, i) => {
              const args = update.input.arguments;
              if (!Object.hasOwn(args, 'step')) return update;
              return { ...update, input: { ...update.input, arguments: { ...args, step: i === all.length - 1 } } };
            });
            const result = await probe.simulate({ updates, authorTimeMs });
            const reason = firstRejection(result.outcomes);
            if (reason) {
              rejected.push({ index, reason });
            } else {
              acceptedIndices.push(index);
              acceptedUpdates.push(...single);
              proc = result.states?.[topic]?.procs?.[pid] ?? proc;
            }
          } catch (error) {
            rejected.push({ index, reason: String(error?.message ?? error) });
          }
        }
        return { acceptedIndices, rejected, proc };
      } finally {
        if (mode !== 'private') await probe.close().catch(() => {});
      }
    },
    'sandbox.query': async ({ domain = 'os', topic, input } = {}) => (await get(domain)).query(topic, input),
    'sandbox.reset': async ({ domain = 'os' } = {}) => {
      await closeDomain(domain);
      return { ok: true };
    },
    'sandbox.shareDesktopProcess': async ({ sourcePid, window, control = 'source' } = {}) => {
      const domain = 'os';
      const guests = guestsOf(app);
      const guestAllowed = Boolean(guests) && (guests.who === 'anyone' || Boolean((await names?.state())?.signedIn));
      if (!app.can('write') && (!guestAllowed ||
          (guests.topics !== null && !['procs', 'wm'].every(topic => guests.topics.includes(topic))))) {
        throw new Error('Sign in with access to the Shared Workspace to share an app.');
      }
      if (app.genesis.domains.find(d => d.domain === domain)?.privacy.content !== 'public') {
        throw new Error('Checkpoint sharing is only available on a public workspace.');
      }
      if (app.session.domainOfTopic('wm') !== domain || app.session.domainOfTopic('procs') !== domain)
        throw Error('Sharing a process and its window requires both topics in the same domain.');
      if (!['source', 'room'].includes(control) ||
          !/^[A-Za-z0-9._-]{1,60}$/u.test(window?.pid ?? '') || !['canvas', 'view', 'tui'].includes(window?.kind)) {
        throw new Error('Invalid shared app window.');
      }
      const branch = await get(domain);
      const proc = await branch.query('procs', { query: 'get', arguments: { pid: sourcePid } });
      const virtualRequest = proc?.frame?.format === 'chronolog-virtual-http/v1' && proc.frame.request;
      if (!proc?.checkpointRoot || proc.status === 'exited' || proc.status === 'killed' || proc.httpRequest || virtualRequest) {
        throw new Error('This app has no shareable checkpoint.');
      }
      const roots = [proc.checkpointRoot, ...(proc.ramRoot ? [proc.ramRoot] : [])].map(ref => ref.slice('cas:sha256-'.length));
      const nodes = await branch.exportCas(roots, { maxNodes: 4096, maxBytes: 32 * 1024 * 1024 });
      await app.cas.putManyVerified(nodes);
      await app.session.publishContent(roots);
      const spawnCmd = command('procs', 'spawn', {
        pid: window.pid, descriptorRef: proc.descriptorRef, lifecycle: 'resident', halt: proc.halt,
        tty: proc.tty, args: proc.args, argv: proc.argv, env: proc.env, entry: proc.entry, wasi: proc.wasi,
        // `room`: what the scratchpad kept for its signer goes to the room, by the rules of every
        // shared window (guests who may write processes type into it and fork it, 596751b6)
        permissions: control === 'room'
          ? roomProcessPermissions(guests, processPermissions(proc.permissions, 'owner', 'writers')) : proc.permissions,
        runFirstQuantum: false,
        initialCheckpointRoot: proc.checkpointRoot, initialRamRoot: proc.ramRoot, initialFrame: proc.frame,
        initialStdout: String(proc.stdout ?? '').slice(-8192),
      });
      await submitProcessWindow(app, spawnCmd, {
        id: `win-${window.pid}`, pid: window.pid, appName: window.appName, kind: window.kind, title: window.title,
      }, `proc.share.${window.pid}`);
      return { pid: window.pid };
    },
  };
  return {
    methods,
    // Shared promotion additionally checks the signer and is committed through normal admission.
    access: Object.fromEntries(Object.keys(methods).map(name => [name, 'read'])),
    async close() { await Promise.all([...sandboxes.keys()].map(closeDomain)); },
  };
}
