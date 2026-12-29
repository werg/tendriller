import { spawn } from 'node:child_process';
import type { ChildProcessByStdio, SpawnOptions } from 'node:child_process';
import { closeSync, openSync, readSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Readable, type Writable } from 'node:stream';
import { createInterface } from 'node:readline';
import { ownedTempDir } from '../lib/owned-temp-dir.ts';

/** The host process: `stdout` is null where its replies go to a file. */
type HostProcess = ChildProcessByStdio<Writable, Readable | null, Readable>;

/** How the client starts the host: the one shape of `spawn` it uses. */
export type SpawnHost = (command: string, args: string[], options: SpawnOptions) => HostProcess;

export interface NativeHostOptions {
  origin: string;
  token: string;
  cwd: string;
  spawnHost?: SpawnHost;
  deadlineMs?: number;
}

export interface NativeHostStatus {
  data: Array<{ name: string; authStatus?: unknown; tools: Record<string, unknown> }>;
}

export interface NativeHostClient {
  status: NativeHostStatus;
  call(tool: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

interface JsonRpcMessage {
  id?: number | string;
  method?: string;
  error?: unknown;
  result?: unknown;
}

/** What a process writes to `path`, as a stream that ends once the process has and all of it is read. */
function follow(path: string, child: HostProcess): Readable {
  const file = openSync(path, 'r'), buffer = Buffer.alloc(1 << 16);
  const stream = new Readable({ read() {} });
  const take = (): void => {
    for (let n = readSync(file, buffer); n > 0; n = readSync(file, buffer)) stream.push(Buffer.from(buffer.subarray(0, n)));
  };
  const timer = setInterval(take, 20);
  child.once('close', () => {
    clearInterval(timer);
    take();
    stream.push(null);
    closeSync(file);
  });
  return stream;
}

/** Exercise the real Codex MCP host without starting a model turn or changing user configuration. */
export async function nativeHost({
  origin,
  token,
  cwd,
  spawnHost = spawn as SpawnHost,
  deadlineMs = 45000,
}: NativeHostOptions): Promise<NativeHostClient> {
  // Codex writes its replies without waiting: into a pipe or socket, one longer than the room left there
  // is dropped (EAGAIN) and the call is never answered. A file takes all of it.
  const scratch = ownedTempDir('tendriller-codex-host-'), replies = join(scratch, 'replies');
  const out = openSync(replies, 'w', 0o600);
  const child = spawnHost(
    'codex',
    [
      '-c', 'mcp_servers={tendriller_review={url=' + JSON.stringify(origin + '/mcp') +
        ',bearer_token_env_var="TENDRILLER_REVIEW_TOKEN",startup_timeout_sec=30}}',
      'app-server', '--listen', 'stdio://',
    ],
    { cwd, env: { ...process.env, TENDRILLER_REVIEW_TOKEN: token }, stdio: ['pipe', out, 'pipe'] },
  );
  closeSync(out);
  child.once('close', () => rmSync(scratch, { recursive: true, force: true }));
  let sequence = 0;
  let stopped = false;
  const pending = new Map<number | string, PendingRpc>();
  // Diagnostics can include host-specific context: do not publish the raw stderr stream.
  child.stderr.resume();
  const fail = (message: string): void => {
    stopped = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(Error(message));
    }
    pending.clear();
  };
  child.once('error', () => fail('Codex could not start. Install the qualified Codex CLI.'));
  child.stdin.on('error', () => fail('Codex MCP input closed'));
  child.once('exit', () => fail('Codex MCP host exited before completing the request.'));
  const lines = createInterface({ input: child.stdout ?? follow(replies, child) });
  lines.on('line', (line) => {
    let message: JsonRpcMessage;
    try { message = JSON.parse(line) as JsonRpcMessage; } catch { return; }
    if (message.method) {
      if (message.id !== undefined) {
        child.stdin.write(JSON.stringify({ id: message.id, error: { code: -32601, message: 'Interactive requests are not accepted by this qualification client.' } }) + '\n');
      }
      return;
    }
    const entry = message.id !== undefined ? pending.get(message.id) : undefined;
    if (entry && message.id !== undefined) {
      pending.delete(message.id);
      clearTimeout(entry.timer);
      // Never copy arbitrary child diagnostics into a public qualification report.
      if (message.error) entry.reject(Error('Codex MCP RPC failed: ' + entry.method));
      else entry.resolve(message.result);
    } else if (message.id !== undefined) {
      child.stdin.write(JSON.stringify({ id: message.id, error: { code: -32601, message: 'Interactive requests are not accepted by this qualification client.' } }) + '\n');
    }
  });
  const rpc = <T>(method: string, params: Record<string, unknown>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (stopped) {
        reject(Error('Codex MCP host is closed'));
        return;
      }
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Error('Codex MCP request deadline: ' + method));
      }, deadlineMs);
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer, method });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const close = (): Promise<void> =>
    new Promise<void>((resolve) => {
      if (child.exitCode !== null || !child.pid) {
        lines.close();
        resolve();
        return;
      }
      child.once('exit', () => {
        clearTimeout(timer);
        lines.close();
        resolve();
      });
      const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
      child.kill('SIGTERM');
    });
  try {
    await rpc('initialize', { clientInfo: { name: 'tendriller-review-qualification', version: '1.0.0' }, capabilities: { experimentalApi: true } });
    child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
    // An ephemeral RPC context owns the connection. No turn/start or LLM call is made.
    const thread = await rpc<{ thread: { id: string } }>('thread/start', { cwd, ephemeral: true });
    const status = await rpc<NativeHostStatus>('mcpServerStatus/list', { threadId: thread.thread.id, serverName: 'tendriller_review', detail: 'full' });
    return {
      status,
      call: (tool, args = {}) => rpc<Record<string, unknown>>('mcpServer/tool/call', {
        threadId: thread.thread.id, server: 'tendriller_review', tool, arguments: args,
      }),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
