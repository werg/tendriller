import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptions } from 'node:child_process';
import { nativeHost, type SpawnHost } from '../review/codex-host.ts';
import { readReviewAccess } from '../review/access.ts';
import { ownedTempDir } from './helpers/temp-dir.ts';

interface JsonRpcRequest {
  id?: number;
  method: string;
  params?: Record<string, unknown>;
}

function hostFixture({ exitEarly = false, toolError = false } = {}) {
  const calls: JsonRpcRequest[] = [];
  const child = Object.assign(new EventEmitter(), {
    pid: 123,
    exitCode: null as number | null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: () => {
      child.exitCode = 0;
      queueMicrotask(() => child.emit('exit', 0));
      return true;
    },
  });
  child.stdin.on('data', (bytes: Buffer) => {
    const input = JSON.parse(String(bytes)) as JsonRpcRequest;
    calls.push(input);
    if (!input.id) return;
    if (exitEarly) { child.kill(); return; }
    const result = input.method === 'thread/start'
      ? { thread: { id: 'qualification-context' } }
      : input.method === 'mcpServerStatus/list'
        ? { data: [{ name: 'tendriller_review', tools: {} }] }
        : input.method === 'mcpServer/tool/call'
          ? { content: [{ type: 'text', text: 'real host result shape' }] }
          : {};
    queueMicrotask(() => child.stdout.write(JSON.stringify({
      id: input.id,
      ...(toolError && input.method === 'mcpServer/tool/call' ? { error: { message: 'PRIVATE_DIAGNOSTIC' } } : { result }),
    }) + '\n'));
  });
  return {
    calls,
    child,
    spawnHost: () => child as unknown as ChildProcessWithoutNullStreams,
  };
}

test('native qualification uses the actual MCP host interface without model turns, persisted threads or token arguments', async () => {
  const fixture = hostFixture();
  let invocation: { command: string; args: readonly string[]; options: SpawnOptions } | undefined;
  const client = await nativeHost({
    origin: 'https://staging.example',
    token: 'PRIVATE_TEST_BEARER',
    cwd: tmpdir(),
    spawnHost: (command, args, options) => {
      invocation = { command, args, options };
      return fixture.spawnHost();
    },
  });
  assert.ok(invocation);
  assert.equal(invocation.command, 'codex');
  assert(!invocation.args.join(' ').includes('PRIVATE_TEST_BEARER'));
  assert.equal(invocation.options.env?.TENDRILLER_REVIEW_TOKEN, 'PRIVATE_TEST_BEARER');
  assert(((await client.call('list_tendrils')) as { content: unknown[] }).content.length);
  assert.deepEqual(
    fixture.calls.filter(call => call.method === 'mcpServer/tool/call')[0].params,
    { threadId: 'qualification-context', server: 'tendriller_review', tool: 'list_tendrils', arguments: {} },
  );
  assert.equal(fixture.calls.find(call => call.method === 'thread/start')?.params?.ephemeral, true);
  assert(!fixture.calls.some(call => call.method === 'turn/start' || call.method.startsWith('config/')));
  await client.close();
  assert.equal(fixture.child.exitCode, 0);
});

test('native host failures reject promptly and suppress private child diagnostics', async () => {
  const exited = hostFixture({ exitEarly: true });
  await assert.rejects(nativeHost({ origin: 'https://example.com', token: 'test', cwd: tmpdir(), spawnHost: exited.spawnHost }), /exited/);
  const failed = hostFixture({ toolError: true });
  const client = await nativeHost({ origin: 'https://example.com', token: 'test', cwd: tmpdir(), spawnHost: failed.spawnHost });
  await assert.rejects(
    client.call('query_application'),
    (error: Error) => !error.message.includes('PRIVATE_DIAGNOSTIC') && error.message.includes('mcpServer/tool/call'),
  );
  await client.close();
});

test('reviewer automation uses a static login URL and separately supplied reusable code, with origin and hash checks', () => {
  const directory = ownedTempDir('review-access-');
  const code = 'a'.repeat(43);
  const path = join(directory, 'access.json');
  const record = {
    origin: 'https://example.com',
    accountId: 'test_' + 'b'.repeat(32),
    url: 'https://example.com/auth/test#token=' + code,
    tokenSha256: createHash('sha256').update(code).digest('hex'),
  };
  try {
    writeFileSync(path, JSON.stringify(record));
    const access = readReviewAccess(path);
    assert.equal(access.loginUrl, 'https://example.com/auth/test');
    assert.equal(access.code, code);
    writeFileSync(path, JSON.stringify({ ...record, url: 'https://untrusted.example/auth/test#token=' + code }));
    assert.throws(() => readReviewAccess(path), /inconsistent/);
    writeFileSync(path, JSON.stringify({ ...record, tokenSha256: '0'.repeat(64) }));
    assert.throws(() => readReviewAccess(path), /inconsistent/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the host\'s replies go to a file, so that a long one arrives whole', { timeout: 30_000 }, async () => {
  // Answers as the app server does, saying what it writes to
  const stub = `
    const fs = require('node:fs');
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line);
      if (id === undefined) return;
      const result = method === 'thread/start' ? { thread: { id: 't' } }
        : method === 'mcpServer/tool/call' ? { toFile: fs.fstatSync(1).isFile(), text: 'x'.repeat(400_000) } : { data: [] };
      fs.writeSync(1, JSON.stringify({ id, result }) + '\\n');
    });`;
  const client = await nativeHost({
    origin: 'https://example.com', token: 'test', cwd: tmpdir(),
    spawnHost: (_command, _args, options) => spawn(process.execPath, ['-e', stub], options) as unknown as ReturnType<SpawnHost>,
  });
  const reply = await client.call('tendril_guide') as { toFile: boolean; text: string };
  assert.deepEqual([reply.toFile, reply.text.length], [true, 400_000]);
  await client.close();
});
