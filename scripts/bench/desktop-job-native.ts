import { processTreeTopic } from '../../dist/kit/wasm-os/src/jobs.mjs';
// Exercise the shared job path without the browser's terminal or speculative previews.
import assert from 'node:assert/strict';
import { roomProcessPermissions, terminalJobUpdates } from '../../docs/tutorial/shared/helpers/proc-operation.ts';

export interface ProcSnapshot {
  step: number;
  status: string;
  stdout: string;
  exitCode?: number;
  tty?: { cols: number; rows: number };
  stateRoot?: unknown;
  incarnation?: unknown;
}

export interface JobCommandUpdate {
  topic: string;
  command: string;
  input: { command: string; arguments: Record<string, unknown> };
}

export interface BenchSessionLike {
  extensions: { call(method: string, args: unknown[]): Promise<{ guests: Parameters<typeof roomProcessPermissions>[0] }> };
  query(topic: string, req: { query: string; arguments: Record<string, unknown> }): Promise<unknown>;
  submit(tx: { domain: string; operationId: string; authorTimeMs: number; attest: boolean; updates: unknown[] }): Promise<{
    materialized(): Promise<{ outcome: string; rejectionCode?: string }>;
  }>;
}

export interface JobObservers {
  waitProc(pid: string, step: number, expected: RegExp): Promise<unknown>;
}

export interface MeasureSpec {
  name: string;
  wait: (observers: JobObservers) => Promise<unknown>;
  submit: (operationId: string) => Promise<{ materialized(): Promise<{ outcome: string; rejectionCode?: string }> }>;
  verify: () => Promise<{ pid: string; step: number; status: string }>;
}

export interface TerminalJobOptions {
  s: BenchSessionLike;
  id: string;
  run: number | string;
  measure: (spec: MeasureSpec) => Promise<unknown>;
}

export const command = (topic: string, cmd: string, args: Record<string, unknown>): JobCommandUpdate => ({
  topic,
  command: cmd,
  input: { command: cmd, arguments: args },
});

export async function terminalJob({ s, id, measure }: TerminalJobOptions, appName: string) {
  const pid = appName + '-' + crypto.randomUUID().slice(0, 8);
  const topic = 'os/desktop';
  const procTopic = processTreeTopic(pid);
  const permissions = roomProcessPermissions((await s.extensions.call('admission.state', [])).guests);
  const stdin = (data: string): JobCommandUpdate => command(procTopic, 'deliver', { pid, kind: 'stdin', data, step: true });
  let step = 0;
  async function send(
    name: string,
    updates: unknown[],
    expected: RegExp,
    check?: (proc: ProcSnapshot) => void | Promise<void>,
  ): Promise<unknown> {
    const next = step + 1;
    return measure({
      name: appName + '-' + name,
      wait: (observers) => observers.waitProc(pid, next, expected),
      submit: (operationId) => s.submit({ domain: 'os', operationId, authorTimeMs: Date.now(), attest: true, updates }),
      verify: async () => {
        const proc = (await s.query(procTopic, { query: 'get', arguments: { pid } })) as ProcSnapshot;
        assert.equal(proc.step, next, name + ' process step');
        assert.equal(proc.status, name === 'exit' ? 'exited' : 'waiting');
        assert.match(proc.stdout, expected);
        await check?.(proc);
        step = proc.step;
        return { pid, step, status: proc.status };
      },
    });
  }
  const launch = (args: string[], expected: RegExp): Promise<unknown> =>
    send(
      'launch',
      terminalJobUpdates({
        expectedPid: undefined,
        topic,
        procTopic,
        pid,
        argv: [appName, ...args],
        cwd: '/mnt/shared',
        tty: { cols: 100, rows: 24 },
        permissions,
        win: { id, title: 'Terminal benchmark' },
      }),
      expected,
    );
  return { pid, procTopic, launch, stdin, send };
}

// A cooked Python REPL sees whole submitted lines. Check state retention and
// recovery after a real exception, including the new prompt at the stream tail.
export async function pythonRepl(options: TerminalJobOptions): Promise<void> {
  const { launch, stdin, send } = await terminalJob(options, 'python');
  await launch([], /Python 3\.[\s\S]*>>> $/);
  await send('store', [stdin('n=7\r')], /n=7\r*\n>>> $/);
  await send('error', [stdin('1/0\r')], /ZeroDivisionError(?:\x1b\[0m)?: (?:\x1b\[[0-9;]+m)?division by zero(?:\x1b\[0m)?\r*\n>>> $/);
  await send('recover', [stdin('n*6\r')], /n\*6\r*\n42\r*\n>>> $/);
  await send('exit', [stdin('exit()\r')], /exit\(\)\r*\n$/, (proc) => assert.equal(proc.exitCode, 0));
}
