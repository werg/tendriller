import { createServer } from 'node:net';

// Below what systems give to outgoing connections (Linux from 32768): a port from there may be taken again before the host has it
const FIRST = 10_240, EACH = 8, PROCESSES = 2_720;
let asked = 0;

/** Whether nobody listens on this loopback port. @param {number} port @returns {Promise<boolean>} */
const isFree = port => new Promise(done => {
  const server = createServer().once('error', () => done(false));
  server.listen(port, '127.0.0.1', () => server.close(() => done(true)));
});

/** A loopback port nobody listens on. Processes that run side by side look in places of their own, so their hosts never meet on one. @returns {Promise<number>} */
export async function freePort() {
  for (let tries = 0; tries < EACH * PROCESSES; tries++) {
    // Its own places first, then those of others
    const at = asked++, port = FIRST + ((process.pid + Math.floor(at / EACH)) % PROCESSES) * EACH + at % EACH;
    if (await isFree(port)) return port;
  }
  throw new Error('No free loopback port');
}
