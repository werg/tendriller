import { createServer } from 'node:net';

/** A loopback port nobody listens on: hosts that tests start side by side never meet on one. @returns {Promise<number>} */
export const freePort = () => new Promise((done, fail) => {
  const server = createServer().once('error', fail);
  server.listen(0, '127.0.0.1', () => { const { port } = /** @type {import('node:net').AddressInfo} */ (server.address()); server.close(() => done(port)); });
});
