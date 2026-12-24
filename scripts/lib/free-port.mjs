import { createServer } from 'node:net';

/**
 * A port of 127.0.0.1 nobody listens on, so tests and whole runs can go side by side. Between 20000
 * and 32000: below what systems give outgoing connections, so none of those takes it before the
 * caller listens.
 * @returns {Promise<number>}
 */
export async function freePort() {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 12_000), server = createServer();
    if (await new Promise(done => { server.once('error', () => done(false)).listen(port, '127.0.0.1', () => server.close(() => done(true))); })) return port;
  }
}
