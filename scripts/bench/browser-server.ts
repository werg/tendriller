// The bench's browser server, in its own process: Playwright's server side (each request's body,
// its dispatchers and the pages' network records) stays out of the process the bench measures,
// whose memory is then the host's (the packed host, Miniflare and the HTTP/2 front).
//
// Started by `launchBrowser` (browser.ts) with the launch options as JSON in argv[2]; prints one
// line `{"wsEndpoint": ...}` once the server listens, and exits when its parent goes away
// (stdin closes) or on SIGTERM.
import { chromium } from '@playwright/test';
import type { LaunchOptions } from '@playwright/test';

const server = await chromium.launchServer(JSON.parse(process.argv[2] ?? '{}') as LaunchOptions);
process.stdout.write(JSON.stringify({ wsEndpoint: server.wsEndpoint(), pid: process.pid }) + '\n');
let closing: Promise<void> | null = null;
const close = (): Promise<void> => (closing ??= server.close().catch(() => {}).finally(() => process.exit(0)));
process.stdin.on('end', close);
process.stdin.on('close', close);
process.stdin.resume();
process.on('SIGTERM', close);
process.on('SIGINT', close);
