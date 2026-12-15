import test from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { Agent, request } from 'node:http';
import { createNodeLogServiceServer } from '../../server/node-service.mjs';

/** `promise`, or a failure naming `what` after `ms`: a hang fails here, not at the suite's timeout. */
const within = (promise, ms, what) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what} still pending after ${ms} ms`)), ms).unref())]);

const opened = async port => {
  const socket = connect(port, '127.0.0.1');
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  const ended = new Promise(resolve => socket.once('close', resolve));
  return { socket, ended };
};

test('closing the Node service ends a connection no request has arrived on (a browser\'s spare connection) instead of waiting for its client', async () => {
  const server = await createNodeLogServiceServer({ port: 0, host: '127.0.0.1' });
  // A connection that has served a request and waits for the next (keep-alive), and one that never sent a byte
  const agent = new Agent({ keepAlive: true });
  const status = await new Promise((resolve, reject) => request(`${server.url}/log/capabilities`, { agent }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject).end());
  assert.equal(status, 200);
  const silent = await opened(server.port);
  try {
    // Let the server register it
    await new Promise(resolve => setTimeout(resolve, 50));
    await within(server.close(), 3_000, 'close()');
    await within(silent.ended, 1_000, 'the silent connection');
    assert.equal(silent.socket.bytesRead, 0);
  } finally {
    // A failed close leaves the server open: let the test process end
    silent.socket.destroy();
    agent.destroy();
  }
});

test('a connection opened during close is refused, and close resolves', async () => {
  const server = await createNodeLogServiceServer({ port: 0, host: '127.0.0.1' });
  const closing = server.close();
  await assert.rejects(opened(server.port), { code: 'ECONNREFUSED' });
  await within(closing, 3_000, 'close()');
});
