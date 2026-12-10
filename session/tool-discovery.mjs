/**
 * Unified `chronolog-tool/v1` auto-discovery and branch-preview invocation for humans and agents.
 *
 * Works uniformly across:
 * - Svelte Wasm OS reducers (`os/<name>` on `wasi-proc-v3`)
 * - Declarative process-tree & resumable continuation reducers (`chronolog/proc-tree`, `proc/<id>`)
 * - Compatibility RV64 Linux VMs (`vm/<name>`)
 * - Standard JS/SQLite reducers
 */

export const CHRONOLOG_TOOL_FORMAT = 'chronolog-tool/v1';

/** Discover every bound topic on `session` that exposes `chronolog-tool/v1` (or standard describe). */
export async function discoverLogTools(session) {
  const bindings = session.session?.authority?.latest()?.registers?.bindings
    ?? session.authority?.latest()?.registers?.bindings
    ?? null;
  const topics = [];
  if (bindings && typeof bindings.entries === 'function') {
    for (const [topic, binding] of bindings.entries()) {
      topics.push({ topic, domain: binding?.domain ?? null });
    }
  } else if (Array.isArray(session.genesis?.domains)) {
    for (const d of session.genesis.domains) {
      for (const t of d.topics ?? []) topics.push({ topic: t, domain: d.domain });
    }
  }

  const tools = [];
  for (const { topic, domain } of topics) {
    if (topic.startsWith('$')) continue;
    let desc = null;
    try {
      const a = await session.query(topic, { query: 'describe' });
      if (a && typeof a === 'object' && a.format === CHRONOLOG_TOOL_FORMAT) desc = a;
    } catch {}
    if (desc === null) {
      try {
        const b = await session.query(topic, { query: 'describe', arguments: {} });
        if (b && typeof b === 'object' && b.format === CHRONOLOG_TOOL_FORMAT) desc = b;
      } catch {}
    }
    if (desc !== null) {
      tools.push({
        topic,
        domain: domain ?? (topic.startsWith('os/') || topic.startsWith('vm/') || topic.startsWith('proc') ? 'os' : null),
        ...desc,
      });
    }
  }
  return tools;
}

/**
 * Invoke any `chronolog-tool/v1` topic (`os/<name>`, `procs`, `proc/<id>`, `vm/<name>`).
 *
 * - `preview`: defaults to `true` (executes on an isolated ephemeral `session.branch({ domain })`
 *   without mutating the shared log). Pass `preview: false` to commit modifying operations.
 * - `ephemeral`: when `preview: false` on `os/<name>` (`'auto'` by default), runs an execution-proven
 *   local `session.simulate()` first and skips committing if zero VFS/SQL/source mutations occurred.
 *   Pass `ephemeral: 'never'` to force committing even read-only runs.
 * - `attest`: `true` (inline claim), `'deferred'` (shared-machine fast path: enqueue intent
 *   immediately without blocking on local computation; default for `vm/<name>`), or `false`.
 */
export async function invokeLogTool(session, {
  topic,
  domain = 'os',
  command = 'run',
  cmd = undefined,
  argv = undefined,
  cwd = undefined,
  stdin = undefined,
  input = undefined,
  writes = [],
  drive = 'vfs',
  preview = true,
  ephemeral = 'auto',
  attest = undefined,
} = {}) {
  const isOs = topic.startsWith('os/');
  const isVm = topic.startsWith('vm/');
  const isOsOrVm = isOs || isVm;
  const isProcTree = !isOsOrVm && (command === 'spawn' || command === 'step' || command === 'deliver' || command === 'signal' || command === 'fork');
  const opId = `tool.${globalThis.crypto.randomUUID()}`;

  let payload;
  if (isOsOrVm && command === 'run' && input === undefined) {
    payload = {
      command: {
        ...(Array.isArray(argv) ? { argv: argv.map(String) } : { cmd: String(cmd ?? '') }),
        ...(typeof cwd === 'string' ? { cwd } : {}),
        ...(typeof stdin === 'string' ? { stdin } : {}),
      },
      ...(writes.length > 0 ? { writes } : {}),
    };
  } else if (isProcTree && input !== undefined && input.command === undefined) {
    payload = { command, arguments: input };
  } else {
    payload = input ?? {};
  }

  const updates = [
    { topic, command, input: payload },
    ...(isOsOrVm && command === 'run'
      ? [drive, ...writes].filter(Boolean).map(t => ({
          topic: t,
          command: 'applyFrom',
          input: { command: 'applyFrom', arguments: { topic } },
        }))
      : []),
  ];

  if (preview) {
    const branch = await session.branch({ domain });
    try {
      const res = await branch.submit({ operationId: opId, updates });
      const topicState = res.states?.[topic] ?? await branch.query(topic, null).catch(() => null);
      const latestResult = Array.isArray(topicState?.results)
        ? topicState.results[topicState.results.length - 1]?.result ?? null
        : null;
      return {
        preview: true,
        ephemeral: true,
        accepted: res.accepted,
        topic,
        operationId: opId,
        result: latestResult,
        state: isOsOrVm ? undefined : topicState,
        outcomes: res.outcomes,
      };
    } finally {
      await branch.close();
    }
  }

  // Execution-proven auto-ephemeral path for non-modifying `os/<name>` commands even when `preview: false`
  if (isOs && command === 'run' && (ephemeral === 'auto' || ephemeral === 'always') && typeof session.simulate === 'function') {
    const sim = await session.simulate({ updates });
    const topicState = sim.states?.[topic];
    const allAccepted = Array.isArray(sim.outcomes) && sim.outcomes.length > 0 && sim.outcomes.every(o => o.outcome === 'accepted');
    const modified = allAccepted && (
      (Array.isArray(topicState?.driveOutput?.commands) && topicState.driveOutput.commands.length > 0) ||
      (topicState?.staged?.topics && Object.keys(topicState.staged.topics).length > 0)
    );
    if (ephemeral === 'always' || !modified) {
      const latestResult = Array.isArray(topicState?.results)
        ? topicState.results[topicState.results.length - 1]?.result ?? null
        : null;
      return {
        preview: false,
        ephemeral: true,
        modified: false,
        accepted: allAccepted,
        rejectionCode: allAccepted ? null : (
          sim.outcomes?.find(o => o.outcome !== 'accepted' && o.reason !== 'ATOMIC_FACT_ROLLED_BACK' && o.reason !== 'ATOMIC_FACT_SKIPPED_AFTER_FAILURE')?.reason
          ?? sim.outcomes?.find(o => o.outcome !== 'accepted')?.reason
          ?? 'refused'
        ),
        topic,
        operationId: opId,
        result: allAccepted ? latestResult : null,
      };
    }
  }

  const effectiveAttest = attest ?? (isVm ? 'deferred' : true);
  const op = await session.submit({ domain, operationId: opId, attest: effectiveAttest, updates });
  let done;
  if (effectiveAttest === 'deferred') {
    if (typeof session.sync === 'function') await session.sync();
    done = await op.finalized();
  } else {
    done = await op.materialized();
    if (typeof session.sync === 'function') await session.sync();
  }
  let result = null;
  if (isOsOrVm && command === 'run') {
    const found = await session.query(topic, { query: 'result', operationId: opId }).catch(() => null);
    result = found?.result ?? null;
  }
  return {
    preview: false,
    ephemeral: false,
    modified: true,
    accepted: done.outcome === 'accepted',
    rejectionCode: done.rejectionCode ?? null,
    topic,
    operationId: opId,
    result,
  };
}
