import assert from 'node:assert/strict';
import dgram, { type Socket, type SocketType } from 'node:dgram';

export interface UdpProbeHandle {
  echoes: () => Promise<boolean>;
  close: () => void;
}

export async function udpProbe(
  type: SocketType,
  address: string,
  createSocket: (type: SocketType) => Socket = dgram.createSocket,
): Promise<UdpProbeHandle> {
  let server: Socket | undefined;
  let client: Socket | undefined;
  try {
    server = createSocket(type);
    client = createSocket(type);
    server.on('message', (bytes, remote) => server!.send(bytes, remote.port, remote.address));
    await bind(server, address);
    await bind(client, address);
    return {
      async echoes(): Promise<boolean> {
        return await new Promise<boolean>((resolve, reject) => {
          const timer = setTimeout(() => { client!.off('message', received); resolve(false); }, 400);
          const received = (bytes: Buffer): void => { clearTimeout(timer); assert.equal(bytes.toString(), 'probe'); resolve(true); };
          client!.once('message', received);
          client!.send(Buffer.from('probe'), server!.address().port, address, error => {
            if (error) {
              clearTimeout(timer); client!.off('message', received);
              // Local OUTPUT DROP can reject sendmsg immediately instead of
              // silently timing out. It is not a successful echo.
              if ((error as NodeJS.ErrnoException).code === 'EPERM') resolve(false); else reject(error);
            }
          });
        });
      },
      close(): void { closeSockets([server, client]); },
    };
  } catch (error) {
    try { closeSockets([server, client]); }
    catch (cleanup) { throw new AggregateError([error, cleanup], 'NETWORK_LAB_UDP_CLEANUP_FAILED'); }
    throw error;
  }
}

export async function openUdpProbes(factory: typeof udpProbe = udpProbe): Promise<UdpProbeHandle[]> {
  const probes: UdpProbeHandle[] = [];
  try {
    probes.push(await factory('udp4', '127.0.0.1'));
    probes.push(await factory('udp6', '::1'));
    return probes;
  } catch (error) {
    try { closeSockets(probes); }
    catch (cleanup) { throw new AggregateError([error, cleanup], 'NETWORK_LAB_UDP_CLEANUP_FAILED'); }
    throw error;
  }
}

async function bind(socket: Socket, address: string): Promise<void> {
  // Register before binding, including for injected synchronous failures.
  let listening: (() => void) | undefined;
  let failed: ((err: Error) => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      listening = resolve; failed = reject;
      socket.once('listening', listening);
      socket.once('error', failed);
      socket.bind(0, address);
    });
  } finally {
    if (listening) socket.off('listening', listening);
    if (failed) socket.off('error', failed);
  }
}

function closeSockets(sockets: Array<{ close: () => void } | undefined>): void {
  const errors: unknown[] = [];
  for (const socket of sockets) {
    try { socket?.close(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ERR_SOCKET_DGRAM_NOT_RUNNING') errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, 'NETWORK_LAB_UDP_CLEANUP_FAILED');
}
