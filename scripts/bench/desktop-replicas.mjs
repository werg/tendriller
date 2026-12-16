import { desktopReplication } from '../../docs/tutorial/templates/desktop/replication.mjs';
// Independent anonymous Desktop readers on the loopback fixture. They each
// verify their own log, with shared compiled builtins but separate stores,
// identities and pushed log-service connections. Guests are not mesh members.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLocalDispatcher, localSocket } from '../local-desktop-network.mjs';

async function fixtureModule(root, name, subpath) {
  const dir = join(root, 'node_modules', name);
  const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
  const entry = pkg.exports['./' + subpath];
  return import(pathToFileURL(join(dir, entry.import ?? entry)).href);
}

export async function replicas({ root, url, count, timeoutMs = 120_000, workers = 0 }) {
  const base = new URL(url);
  if (!base.hostname.endsWith('.localhost') || base.protocol !== 'https:') throw Error('Expected a local HTTPS Desktop fixture');
  if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
    throw Error('Expected a nonnegative replica count and a positive timeout');
  if (workers !== 0) {
    const backend = await import('./desktop-replica-workers.mjs');
    return backend.replicas({ root, url: base.href, count, timeoutMs, workers });
  }
  const [{ openLogPage }, { MemoryBytesStore, createBuiltinRuntime, sqliteProvider, machineProvider }] =
    await Promise.all([fixtureModule(root, '@tendriller/core', 'log-page'), fixtureModule(root, '@chronolog/peer-session', 'log-service')]);
  const builtins = createBuiltinRuntime({ providers: [sqliteProvider(), machineProvider()] });
  const dispatcher = createLocalDispatcher();
  const LocalSocket = localSocket(dispatcher);
  const apps = [];
  // Count each transport call, including retries, without recording URLs,
  // submitted bodies or access paths. A read-only replica should not upload.
  const calls={requests:0,pulls:0,contentReads:0,contentUploads:0,submissions:0,errors:0};
  async function measuredFetch(input,init) {
    const method=new URL(input instanceof Request?input.url:input).pathname.split('/').pop();
    calls.requests++;
    if (method==='pullAfter') calls.pulls++;
    if (method==='getContent') calls.contentReads++;
    if (method==='putContent') calls.contentUploads++;
    if (['submitEntries','submitEntry','submitAuthorityFact'].includes(method)) calls.submissions++;
    try {
      const response=await fetch(input,{...init,dispatcher});
      if (!response.ok) calls.errors++;
      return response;
    } catch (error) {
      calls.errors++;
      throw error;
    }
  }
  const pending = new Set();
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    for (const cancel of pending) cancel(Error('Replica group closed'));
    try { await Promise.all(apps.map(app => app.close())); }
    finally { await dispatcher.close(); }
  }
  try {
    // Limit admission bursts on a host that also runs the author and browsers.
    for (let i = 0; i < count; i += 4) {
      const results = await Promise.allSettled(Array.from({ length: Math.min(count - i, 4) }, async (_, j) => {
        const { app } = await openLogPage({ base: base.href, store: new MemoryBytesStore(), builtins,
          derive: desktopReplication, prefetch: false, peers: false, signals: LocalSocket,
          fetch: measuredFetch });
        apps[i + j] = app;
        await app.caughtUp();
      }));
      const failure = results.find(r => r.status === 'rejected');
      if (failure) throw failure.reason;
    }
  } catch (error) {
    await close();
    throw error;
  }

  function observe(label, start, read) {
    if (closed) throw Error('Replica group closed');
    const times = Array(count).fill(null);
    const observers = new Set();
    const waits = apps.map((app, index) => new Promise((resolve, reject) => {
      let stopped = false, reading = false, dirty = false, unsubscribe;
      const timer = setTimeout(() => finish(Error('Replica ' + index + ' timed out waiting for ' + label)), Math.max(1, start + timeoutMs - performance.now()));
      function finish(error) {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        observers.delete(finish);
        pending.delete(finish);
        unsubscribe?.();
        if (error) reject(error);
        else {
          times[index] = performance.now() - start;
          resolve(times[index]);
        }
      }
      async function changed() {
        if (reading || stopped) { dirty = true; return; }
        reading = true;
        try {
          do {
            dirty = false;
            if (await read(app, index)) finish();
          } while (dirty && !stopped);
        } catch (error) { finish(error); }
        finally { reading = false; }
      }
      observers.add(finish);
      pending.add(finish);
      unsubscribe = app.onChange(changed);
      void changed();
    }));
    const result = Promise.all(waits).catch(error => {
      for (const cancel of observers) cancel(error);
      throw Object.assign(new Error(error.message, { cause: error }), { times });
    });
    // The caller starts waiting before submitting. If submission itself fails,
    // close() may cancel outstanding reads before the caller awaits the result.
    result.catch(() => {});
    return result;
  }

  function matches(actual, expected) {
    if (expected === undefined) return true;
    if (typeof actual !== 'string') return false;
    const value = actual.replaceAll('\r\n', '\n');
    return expected instanceof RegExp ? new RegExp(expected).test(value)
      : value === expected.replaceAll('\r\n', '\n');
  }

  function wait(operationId, stream, expected = /^sales\.csv$/m, start = performance.now()) {
    if (!operationId || !stream) throw Error('A wire operation ID and journal stream are required');
    const { stdout, stderr, command, exitCode = 0 } = typeof expected === 'string' || expected instanceof RegExp
      ? { stdout: expected } : expected;
    return observe(operationId, start, async (app, index) => {
      const rows = await app.query('os/journals', { stream });
      const row = rows.find(row => row.operationId === operationId);
      if (!row) return false;
      if (row.result.exitCode !== exitCode || !matches(row.result.stdout, stdout) ||
          !matches(row.result.stderr, stderr) || !matches(row.command.cmd, command))
        throw Error('Replica ' + index + ' saw unexpected command or output for ' + operationId);
      return true;
    });
  }

  function waitProc(pid, step, expected, start = performance.now()) {
    if (!pid || !Number.isSafeInteger(step) || step < 0 || !(expected instanceof RegExp))
      throw Error('Expected a pid, minimum process step and stdout RegExp');
    return observe('process ' + pid + ' step ' + step, start, async app => {
      const proc = await app.query('procs', { query: 'get', arguments: { pid } });
      return proc?.step >= step && matches(proc.stdout, expected);
    });
  }
  function waitFile(path, text, start = performance.now()) {
    return observe('saved file ' + path, start, async app => {
      const row = await app.query('vfs', {query:'readRange', arguments:{path,encoding:'utf8'}});
      if (row == null) return false;
      if (row.text !== text) throw Error('Replica saw different saved content at ' + path);
      return true;
    });
  }
  return { wait, waitProc, waitFile, traffic: () => ({...calls}), close };
}
