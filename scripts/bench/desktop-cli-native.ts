// Drive the checkout's actual CLI job in an in-memory TTY. Leave the client
// untouched, including its batching, prompts and generated operation IDs.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { recoveryStore } from '../../tools/cli/lib/terminal-pending.ts';
import type { JobOptions } from '../../tools/cli/lib/terminal-job.ts';
import { savedAndExited } from './desktop-replicas.ts';

interface StageEntry {
  name: string;
  atMs: number;
  durationMs?: number;
  [key: string]: unknown;
}

interface CliNanoSubmitSpec {
  operationId: string;
  updates: Array<{ topic: string; command: string; input: { pid?: string } }>;
}

export interface CliNanoSession {
  applicationId?: string;
  scopeOperationId?: (id: string) => string;
  extensions: unknown;
  interests: unknown;
  grants?: (...args: unknown[]) => unknown;
  onChange?: (...args: unknown[]) => unknown;
  query(topic: string, args: { query: string; [key: string]: unknown }): Promise<unknown>;
  simulate(spec: CliNanoSubmitSpec): Promise<unknown>;
  submit(spec: CliNanoSubmitSpec): Promise<{ materialized(): Promise<{ opId?: unknown }> }>;
}

interface CliNanoMeasureSpec {
  name: string;
  prepare(row: Record<string, unknown>): void;
  wait(group: { waitSaved(pid: string, path: string, text: string, clock: number): Promise<unknown> }, _: unknown, clock: number): Promise<unknown>;
  exercise(row: Record<string, unknown>, clock: number): Promise<void>;
}

const elapsed = (start: number): number => Math.round(performance.now() - start);

export async function cliNano({
  s,
  win,
  run,
  measure,
  scope,
  timeoutMs,
}: {
  s: CliNanoSession;
  win: JobOptions['win'];
  run: number | string;
  measure: (spec: CliNanoMeasureSpec) => Promise<unknown>;
  scope: (operationId: string) => string;
  timeoutMs: number;
}): Promise<void> {
  const { commandJob } = await import('../../tools/cli/lib/terminal-job.ts');
  const file = 'cli-' + crypto.randomUUID().slice(0, 8) + '.txt';
  const path = '/shared/' + file;
  const marker = 'sample' + run;
  const text = marker + '\n';
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode(mode: boolean) {
      Object.assign(this, { isRaw: mode });
    },
  });
  let screen = '';
  const out = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns: 100,
    rows: 24,
    write(bytes: string | Buffer) {
      screen += bytes;
      return true;
    },
  });
  const controller = new AbortController();
  const ready = Promise.withResolvers<void>();
  let stages: StageEntry[] = [];
  let pid: string | undefined;
  let sample: Record<string, unknown> | undefined;
  let start = performance.now();

  async function stage<T>(name: string, details: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
    const begin = performance.now();
    const row: StageEntry = { name, ...details, atMs: elapsed(start) };
    stages.push(row);
    try {
      return await fn();
    } finally {
      row.durationMs = elapsed(begin);
    }
  }
  const identity = (spec: CliNanoSubmitSpec) => ({
    callerId: spec.operationId,
    operationId: scope(spec.operationId),
    commands: spec.updates.map((u) => u.topic + '.' + u.command),
  });
  // a partial session: the members a command job reads
  const session = {
    extensions: s.extensions,
    interests: s.interests,
    grants: s.grants?.bind(s),
    onChange: s.onChange?.bind(s),
    query: (topic: string, args: { query: string; [key: string]: unknown }) =>
      stage('query', { topic, query: args.query }, () => s.query(topic, args)),
    simulate: (spec: CliNanoSubmitSpec) => stage('simulate', identity(spec), () => s.simulate(spec)),
    async submit(spec: CliNanoSubmitSpec) {
      const details = identity(spec);
      if (spec.updates[0].command === 'exec') pid = spec.updates[0].input.pid;
      const op = await stage('submit', details, () => s.submit(spec));
      if (sample) Object.assign(sample, { callerId: details.callerId, operationId: details.operationId, submitMs: elapsed(start) });
      return {
        async materialized() {
          const result = await stage('materialized', details, () => op.materialized());
          if (sample) Object.assign(sample, { materializedMs: elapsed(start), factId: result.opId });
          return result;
        },
      };
    },
  };
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // The shell can accept typeahead once the exact submission is recoverable.
  // Time that separately, and still require the local exit and the file.
  const recovery = recoveryStore(s);
  let pending: { record: { remove(): void }; done: Promise<unknown> } | undefined;
  function onPending(
    request: Parameters<NonNullable<ReturnType<typeof recoveryStore>>['record']>[0] & { done: Promise<unknown> },
  ): boolean {
    if (!recovery) return false;
    const record = recovery.record(request);
    pending = { record, done: request.done };
    request.done.catch(() => {});
    return true;
  }
  const job = commandJob({
    session: session as unknown as JobOptions['session'],
    win,
    onPending,
    argv: ['nano', file],
    cwd: '/mnt/shared',
    // a stand-in terminal: the streams' members the job reads
    input: input as unknown as NodeJS.ReadStream,
    out: out as unknown as NodeJS.WriteStream,
    signal: controller.signal,
    onReady: ready.resolve,
  });
  try {
    await Promise.race([
      ready.promise,
      job.then(() => {
        throw Error('CLI exited before Nano was ready');
      }),
    ]);
    assert.ok(pid);
    assert.match(screen, /GNU nano/);
    const launchMs = elapsed(start);
    const launchStages = stages;
    function press(key: string, expected: string): number {
      const before = performance.now();
      screen = '';
      input.write(key);
      assert.ok(screen.includes(expected), 'Missing local CLI feedback for ' + expected);
      return performance.now() - before;
    }
    await measure({
      name: 'cli-nano-save-exit',
      prepare(row) {
        start = performance.now();
        stages = [];
        Object.assign(row, { pid, path, launchMs, launchStages, inputStages: stages });
        row.echoMs = press(marker, marker);
        row.promptMs = press('\x18', 'Save modified buffer?');
        row.destinationMs = press('y', 'Write to File: ' + file);
      },
      wait: (group, _unused, clock) => group.waitSaved(pid!, path, text, clock),
      async exercise(row, clock) {
        start = clock;
        sample = row;
        row.stages = stages = [];
        input.write('\r');
        const result = await job;
        if (result.pending && pending) {
          row.handoffMs = elapsed(start);
          await pending.done;
          pending.record.remove();
        }
        row.cliExitMs = elapsed(start);
        controller.signal.throwIfAborted();
        assert.equal(result.exitCode, 0);
        assert.ok(row.materializedMs !== undefined, 'CLI did not submit a save');
        assert.ok(await savedAndExited(s, pid!, path, text), 'Writer missing saved file or exit');
      },
    });
  } finally {
    clearTimeout(timer);
    controller.abort();
    input.destroy();
    await job.catch(() => {});
  }
}
