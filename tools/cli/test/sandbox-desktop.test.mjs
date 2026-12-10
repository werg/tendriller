// A participant's desktop through the page's E2EE tunnel: the linux-sandbox host serves
// chronolog-os desktops (`serveDesktopsOverHttp`) behind `serveLocalTunnel({ authorHeader })`, and
// each tunneled WebSocket reaches the X session of the requester's own guest account.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTunnelClient, serveLocalTunnel } from '../../../session/tunnel.mjs';

const CHRONOLOG_OS = process.env.TENDRIL_SANDBOX_ROOT || resolve(import.meta.dirname, '../../../../chronolog-os');
const DESKTOP_INITRD = 'alpine-riscv64-desktop-initramfs.cpio';
const HAS_DESKTOP = existsSync(join(CHRONOLOG_OS, 'packages/sandbox/src/desktop-http.mjs'))
  && existsSync(join(CHRONOLOG_OS, 'artifacts/linux', DESKTOP_INITRD));

function createInMemorySignalBus(members) {
  const subs = new Set();
  const makeSession = publicKey => {
    const ac = new AbortController();
    return {
      identity: { publicKey },
      signal: ac.signal,
      // The page log's authority, as `session.can(capability, principal)` answers it
      can(capability, author) {
        const entry = members[author];
        if (!entry || entry.removed) return false;
        return capability === 'write' ? Boolean(entry.writer || entry.administrator) : capability === 'read' ? Boolean(entry.reader || entry.writer) : false;
      },
      signals: {
        async send(topic, payload, { ttlMs = 20_000 } = {}) {
          const frame = { topic, payload: structuredClone(payload), authorId: publicKey, ttlMs };
          queueMicrotask(() => {
            for (const sub of [...subs]) {
              if (sub.topics.includes(topic)) sub.push(frame);
            }
          });
        },
        subscribe({ topics, signal } = {}) {
          const queue = [];
          const wakes = [];
          const entry = {
            topics: Array.isArray(topics) ? topics : [topics],
            push(frame) {
              queue.push(frame);
              wakes.splice(0).forEach(fn => fn());
            },
          };
          subs.add(entry);
          const merged = signal ? AbortSignal.any([ac.signal, signal]) : ac.signal;
          const cleanup = () => {
            subs.delete(entry);
            wakes.splice(0).forEach(fn => fn());
          };
          merged.addEventListener('abort', cleanup, { once: true });
          return {
            async *[Symbol.asyncIterator]() {
              try {
                while (!merged.aborted) {
                  if (queue.length) { yield queue.shift(); continue; }
                  await new Promise(resolve => {
                    wakes.push(resolve);
                  });
                }
              } finally {
                cleanup();
              }
            },
          };
        },
      },
      close() { ac.abort(); },
    };
  };
  return { makeSession };
}

/** A tunneled WebSocket as the byte stream chronolog-os's `RfbClient` reads. */
function tunneledStream(client, EventEmitter) {
  const stream = new EventEmitter();
  let opened, closed;
  stream.opened = new Promise(r => { opened = r; });
  stream.closed = new Promise(r => { closed = r; });
  const handle = client.openWebSocket('/websockify', ['binary'], {
    onOpen: () => opened(),
    onMessage: ({ data }) => stream.emit('data', Buffer.from(data)),
    onClose: info => { closed(info); stream.emit('close'); },
  });
  stream.write = bytes => { void handle.send(new Uint8Array(bytes)); return true; };
  stream.close = () => void handle.close();
  return stream;
}

test('linux-sandbox desktops: each tunneled viewer gets the desktop of their own guest account', { skip: !HAS_DESKTOP && 'needs chronolog-os with the desktop image', timeout: 600_000 }, async t => {
  const rt = await import(pathToFileURL(join(CHRONOLOG_OS, 'packages/sandbox/src/index.mjs')).href);
  const { createOsTestSession } = await import(pathToFileURL(join(CHRONOLOG_OS, 'tests/helpers.mjs')).href);
  const { EventEmitter } = await import('node:events');
  const hostKey = 'a'.repeat(3904), adaKey = 'b'.repeat(3904), readerKey = 'c'.repeat(3904);
  const bus = createInMemorySignalBus({
    [hostKey]: { reader: true, writer: true, administrator: true },
    [adaKey]: { reader: true, writer: true },
    [readerKey]: { reader: true },
  });
  const hostSess = bus.makeSession(hostKey), adaSess = bus.makeSession(adaKey), readerSess = bus.makeSession(readerKey);
  t.after(() => { hostSess.close(); adaSess.close(); readerSess.close(); });

  const { app } = await createOsTestSession();
  const vm = new rt.TendrilMachine({ id: 'tendriller-desktop', app, initrdFile: DESKTOP_INITRD, ramSize: 512 * 1024 * 1024 });
  const desktops = await rt.serveDesktopsOverHttp({
    machine: vm,
    guestUser: rt.participantGuestUser({ machine: vm, describe: async actor => (actor === adaKey ? { accountId: 'acct-ada', displayName: 'Ada' } : null) }),
  });
  const tunnel = serveLocalTunnel(hostSess, { tunnelId: 'desktop', port: desktops.port, authorHeader: 'x-tendril-author', announceIntervalMs: 60_000 });
  t.after(async () => { await tunnel.close(); await desktops.close(); await vm.close(); await app.close(); });
  await vm.start();

  // The viewer page arrives through the tunnel.
  const ada = createTunnelClient(adaSess, { tunnelId: 'desktop', peer: hostKey });
  t.after(() => ada.close());
  const page = await ada.fetch({ path: '/' });
  assert.equal(page.status, 200);
  assert.match(new TextDecoder().decode(page.body), /novnc\/core\/rfb\.js/);

  // A reader is not let through to any desktop.
  const reader = createTunnelClient(readerSess, { tunnelId: 'desktop', peer: hostKey });
  t.after(() => reader.close());
  const refused = tunneledStream(reader, EventEmitter);
  assert.equal((await refused.closed).code, 4403);

  // Ada gets her own account's desktop, whatever she claims to be.
  const stream = tunneledStream(ada, EventEmitter);
  await stream.opened;
  const rfb = new rt.RfbClient(stream);
  const started = Date.now();
  const info = await rfb.connect();
  assert.deepEqual(info, { width: 1280, height: 800, name: 'ada' });
  const xtermUp = () => rfb.pixel(100, 200).join() === '255,255,255' && rfb.pixel(900, 700).join() === '32,48,96';
  for (const end = Date.now() + 300_000; !xtermUp() && Date.now() < end;) await rfb.nextUpdate({ timeoutMs: 3000 }).catch(() => {});
  assert.ok(xtermUp(), 'her session\'s xterm arrived through the tunnel');
  t.diagnostic(`desktop drawn through the tunnel after ${Date.now() - started} ms`);

  rfb.pointer(300, 200);
  rfb.typeText('echo $USER through the tunnel > tunnel-note\n');
  let note = '';
  for (const end = Date.now() + 60_000; !note.includes('through') && Date.now() < end;) {
    note = (await vm.exec({ cmd: 'cat /home/ada/tunnel-note 2>/dev/null' })).stdout;
    if (!note) await new Promise(r => setTimeout(r, 500));
  }
  assert.equal(note, 'ada through the tunnel\n');
  rfb.close();
});
