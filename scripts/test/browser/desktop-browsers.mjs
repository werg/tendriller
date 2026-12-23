// DESKTOP_BROWSER=chromium|firefox|webkit: the browser a Desktop scenario runs in. Chromium maps
// *.localhost to the local host and pins its certificate with flags. Firefox and WebKit have no
// such flags: they accept the local certificate per context (ignoreHTTPSErrors), Firefox
// resolves *.localhost to 127.0.0.1 by preference, and WebKit resolves it to ::1, so a forwarder
// on [::1]:port carries its connections to the host on 127.0.0.1:port.
import { createServer, connect } from 'node:net';
import { chromium, firefox, webkit } from '@playwright/test';

export const DESKTOP_BROWSER = process.env.DESKTOP_BROWSER || 'chromium';

function forwardIpv6(port) {
  const open = new Set();
  const server = createServer(socket => {
    const upstream = connect({ host: '127.0.0.1', port });
    socket.pipe(upstream).pipe(socket);
    const close = () => { socket.destroy(); upstream.destroy(); open.delete(close); };
    open.add(close);
    socket.on('close', close);
    socket.on('error', close);
    upstream.on('error', close);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    // A closed browser can leave a connection open: the server would wait for it
    server.listen({ host: '::1', port, ipv6Only: true }, () => resolve({ close: () => { server.close(); for (const close of open) close(); } }));
  });
}

/** `{ browser, contextOptions, close }` for the chosen browser (or `name`); `chromiumOptions` as for chromium.launch. */
export async function launchDesktopBrowser({ port, chromiumOptions, name = DESKTOP_BROWSER }) {
  if (name === 'chromium') {
    const browser = await chromium.launch(chromiumOptions);
    return { browser, name: 'chromium', contextOptions: {}, close: () => browser.close() };
  }
  if (name !== 'firefox' && name !== 'webkit') throw Error(`the browser must be chromium, firefox or webkit, not ${name}`);
  const forwarder = await forwardIpv6(port);
  const browser = name === 'firefox'
    ? await firefox.launch({ firefoxUserPrefs: { 'network.dns.forceResolve': '127.0.0.1', 'network.dns.disableIPv6': false } })
    : await webkit.launch();
  return {
    browser, name, contextOptions: { ignoreHTTPSErrors: true },
    close: async () => { await browser.close(); forwarder.close(); },
  };
}
