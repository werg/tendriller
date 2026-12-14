// DESKTOP_BROWSER=chromium|firefox|webkit: the browser a Desktop scenario runs in. Chromium maps
// *.localhost to the local host and pins its certificate with flags. Firefox and WebKit have no
// such flags: they accept the local certificate per context (ignoreHTTPSErrors), Firefox
// resolves *.localhost to 127.0.0.1 by preference, and WebKit resolves it to ::1, so a forwarder
// on [::1]:port carries its connections to the host on 127.0.0.1:port.
import { createServer, connect } from 'node:net';
import { chromium, firefox, webkit } from '@playwright/test';

export const DESKTOP_BROWSER = process.env.DESKTOP_BROWSER || 'chromium';

function forwardIpv6(port) {
  const server = createServer(socket => {
    const upstream = connect({ host: '127.0.0.1', port });
    socket.pipe(upstream).pipe(socket);
    const close = () => { socket.destroy(); upstream.destroy(); };
    socket.on('error', close);
    upstream.on('error', close);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '::1', port, ipv6Only: true }, () => resolve(server));
  });
}

/** `{ browser, contextOptions, close }` for the chosen browser; `chromiumOptions` as for chromium.launch. */
export async function launchDesktopBrowser({ port, chromiumOptions }) {
  if (DESKTOP_BROWSER === 'chromium') {
    const browser = await chromium.launch(chromiumOptions);
    return { browser, name: 'chromium', contextOptions: {}, close: () => browser.close() };
  }
  if (DESKTOP_BROWSER !== 'firefox' && DESKTOP_BROWSER !== 'webkit') throw Error(`DESKTOP_BROWSER must be chromium, firefox or webkit, not ${DESKTOP_BROWSER}`);
  const forwarder = await forwardIpv6(port);
  const browser = DESKTOP_BROWSER === 'firefox'
    ? await firefox.launch({ firefoxUserPrefs: { 'network.dns.forceResolve': '127.0.0.1', 'network.dns.disableIPv6': false } })
    : await webkit.launch();
  return {
    browser, name: DESKTOP_BROWSER, contextOptions: { ignoreHTTPSErrors: true },
    close: async () => { await browser.close(); await new Promise(resolve => forwarder.close(resolve)); },
  };
}
