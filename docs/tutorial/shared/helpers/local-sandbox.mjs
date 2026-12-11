const command = (topic, name, args) => ({ topic, command: name, input: { command: name, arguments: args } });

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
      (await get(domain)).submit({ updates, authorTimeMs, assumes }),
    'sandbox.query': async ({ domain = 'os', topic, input } = {}) => (await get(domain)).query(topic, input),
    'sandbox.reset': async ({ domain = 'os' } = {}) => {
      await closeDomain(domain);
      return { ok: true };
    },
    'sandbox.shareDesktopProcess': async ({ sourcePid, window } = {}) => {
      const domain = 'os';
      const guests = app.guestWrites();
      const guestAllowed = Boolean(guests) && (guests.who === 'anyone' || Boolean((await names?.state())?.signedIn));
      if (!app.can('write') && (!guestAllowed ||
          (guests.topics !== null && !['procs', 'wm'].every(topic => guests.topics.includes(topic))))) {
        throw new Error('Sign in with access to the Shared Workspace to share an app.');
      }
      if (app.genesis.domains.find(d => d.domain === domain)?.label !== 'public') {
        throw new Error('Checkpoint sharing is only available on a public workspace.');
      }
      const wmDomain = app.session.domainOfTopic('wm');
      if (!wmDomain || app.session.domainOfTopic('procs') !== domain ||
          !/^[A-Za-z0-9._-]{1,60}$/u.test(window?.pid ?? '') || !['canvas', 'view', 'tui'].includes(window?.kind)) {
        throw new Error('Invalid shared app window.');
      }
      const branch = await get(domain);
      const proc = await branch.query('procs', { query: 'get', arguments: { pid: sourcePid } });
      if (!proc?.checkpointRoot || proc.status === 'exited' || proc.status === 'killed' || proc.httpRequest) {
        throw new Error('This app has no shareable checkpoint.');
      }
      const roots = [proc.checkpointRoot, ...(proc.ramRoot ? [proc.ramRoot] : [])].map(ref => ref.slice('cas:sha256-'.length));
      const nodes = await branch.exportCas(roots, { maxNodes: 4096, maxBytes: 32 * 1024 * 1024 });
      await app.cas.putManyVerified(nodes);
      await app.session.publishContent(roots);
      const spawnCmd = command('procs', 'spawn', {
        pid: window.pid, descriptorRef: proc.descriptorRef, lifecycle: 'resident', halt: proc.halt,
        tty: proc.tty, args: proc.args, argv: proc.argv, env: proc.env, entry: proc.entry, wasi: proc.wasi,
        permissions: proc.permissions, runFirstQuantum: false,
        initialCheckpointRoot: proc.checkpointRoot, initialRamRoot: proc.ramRoot, initialFrame: proc.frame,
        initialStdout: String(proc.stdout ?? '').slice(-8192),
      });
      const openCmd = command('wm', 'openWindow', { id: `win-${window.pid}`, pid: window.pid, appName: window.appName, kind: window.kind, title: window.title });
      if (wmDomain === domain) {
        const operation = await app.submit({ domain, attest: true, updates: [spawnCmd, openCmd] });
        const result = await operation.materialized();
        if (result.outcome !== 'accepted') throw new Error(result.rejectionCode ?? 'Shared app creation was refused.');
      } else {
        const spawnOp = await app.submit({ domain, attest: true, updates: [spawnCmd] });
        const spawnRes = await spawnOp.materialized();
        if (spawnRes.outcome !== 'accepted') throw new Error(spawnRes.rejectionCode ?? 'Shared app creation was refused.');
        const wmOp = await app.submit({ domain: wmDomain, updates: [openCmd] });
        const wmRes = await wmOp.materialized();
        if (wmRes.outcome !== 'accepted') throw new Error(wmRes.rejectionCode ?? 'Shared window creation was refused.');
      }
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
