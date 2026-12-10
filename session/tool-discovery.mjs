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
 * Defaults to `preview: true` (executes on an isolated ephemeral `session.branch({ domain })`
 * without mutating the shared log). Pass `preview: false` to commit with attestation.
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
} = {}) {
  const isOsOrVm = topic.startsWith('os/') || topic.startsWith('vm/');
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

  const op = await session.submit({ domain, operationId: opId, attest: true, updates });
  const done = await op.materialized();
  if (typeof session.sync === 'function') await session.sync();
  let result = null;
  if (isOsOrVm && command === 'run') {
    const found = await session.query(topic, { query: 'result', operationId: opId }).catch(() => null);
    result = found?.result ?? null;
  }
  return {
    preview: false,
    accepted: done.outcome === 'accepted',
    rejectionCode: done.rejectionCode ?? null,
    topic,
    operationId: opId,
    result,
  };
}
