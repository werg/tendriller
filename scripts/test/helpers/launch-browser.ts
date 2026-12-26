// Launches one of the three browsers against the packed host. Chromium maps *.localhost to the
// local host and pins its certificate with flags. Firefox and WebKit have no such flags: they
// accept the local certificate per context (ignoreHTTPSErrors). Firefox resolves *.localhost to
// 127.0.0.1 by preference. WebKit resolves it to ::1, where the packed host doesn't listen, so a
// forwarder on [::1]:port carries its connections to 127.0.0.1:port.
import { createServer, connect } from 'node:net';
import { chromium, firefox, webkit, type Browser, type BrowserContextOptions, type LaunchOptions } from '@playwright/test';

export type BrowserName = 'chromium' | 'firefox' | 'webkit';

export interface LaunchBrowserOptions {
  name: BrowserName;
  port: number;
  chromiumOptions?: LaunchOptions;
}

export interface LaunchedBrowser {
  browser: Browser;
  contextOptions: BrowserContextOptions;
  close(): Promise<void>;
}

function forwardIpv6(port: number): Promise<{ close(): void }> {
  const open = new Set<() => void>();
  const server = createServer(socket => {
    const upstream = connect({ host: '127.0.0.1', port });
    socket.pipe(upstream).pipe(socket);
    const close = (): void => { socket.destroy(); upstream.destroy(); open.delete(close); };
    open.add(close);
    socket.on('close', close);
    socket.on('error', close);
    upstream.on('error', close);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    // A closed browser can leave a connection open: the server would wait for it
    server.listen({ host: '::1', port, ipv6Only: true }, () => resolve({
      close: () => {
        server.close();
        for (const close of open) close();
      },
    }));
  });
}

/** `{ browser, contextOptions, close }` for `name` (chromium, firefox or webkit); `chromiumOptions` as for chromium.launch. */
export async function launchBrowser({ name, port, chromiumOptions }: LaunchBrowserOptions): Promise<LaunchedBrowser> {
  if (name === 'chromium') {
    const browser = await chromium.launch(chromiumOptions);
    return { browser, contextOptions: {}, close: () => browser.close() };
  }
  const forwarder = name === 'webkit' ? await forwardIpv6(port) : null;
  const browser = name === 'webkit'
    ? await webkit.launch()
    : await firefox.launch({ firefoxUserPrefs: { 'network.dns.forceResolve': '127.0.0.1', 'network.dns.disableIPv6': false } });
  return {
    browser,
    contextOptions: { ignoreHTTPSErrors: true },
    close: async () => { await browser.close(); forwarder?.close(); },
  };
}
