// Scale harness world: the bench's isolated packed host + downloaded starter workspace with one
// published notes page (`scale`), whose data the owner's first browser creates (browser-first, as
// in production). The world is persisted in `directory` (host storage, workspace, `world.json`),
// so a later run reopens it on the same storage instead of seeding again.
//
// `openScaleWorld({ root, directory, port, frontPort })` returns
//   { host, service, app, preload, page: { slug, id, page_url, applicationId }, cookie, origin, front, reopened }
// `cookie` is the owner's page-origin session cookie (`name=value`), taken from the owner browser,
// so Node peers authenticate on the page origin exactly like a signed-in browser of the owner account.
import { readFile, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { startPackedHost } from '../../first-app-fixture.mjs';
import { benchConfigRoot, benchProxyWorker } from '../host.mjs';
import { prepareWorld } from '../workspace.mjs';
import { launchBrowser, newProfile } from '../browser.mjs';

const exists = path => stat(path).then(() => true, () => false);

/** Start the HTTP/2 front browsers reach the host through (as they reach Cloudflare). */
export async function startFront({ port, frontPort }) {
  const { startH2Front } = await import('../../harness/h2-front.mjs');
  return startH2Front({ upstreamPort: port, port: frontPort ?? 0 });
}

export async function openScaleWorld({ root, directory, port, frontPort, log = console.log, slug = 'scale', frames = false }) {
  const descriptor = join(directory, 'world.json');
  if (await exists(descriptor)) {
    const saved = JSON.parse(await readFile(descriptor, 'utf8'));
    log(`scale: reopen world ${directory} (host storage kept)`);
    const host = await startPackedHost({ root: await benchConfigRoot({ root, directory }), engine: join(directory, 'engine'), directory, port,
      seed: false, proxyScript: benchProxyWorker({ frames }) });
    const front = await startFront({ port, frontPort });
    return { ...saved, host, front, reopened: true };
  }
  const world = await prepareWorld({ root, directory, port, pages: [slug], log, frames });
  const front = await startFront({ port, frontPort });
  // The owner's first browser creates the page data (genesis, data keys) and signs in on the page
  // origin; the Node peers reuse that page session cookie.
  const browser = await launchBrowser({ certificatePin: front.certificatePin, port, frontPort: front.port });
  let saved;
  try {
    const owner = await newProfile(browser, { label: 'owner' });
    const tab = await owner.context.newPage();
    const pageUrl = world.pages[slug].page_url;
    await tab.goto(pageUrl);
    await tab.waitForFunction(() => window.__bench?.marks.canAuthor !== undefined, null, { timeout: 120_000 });
    const applicationId = await tab.evaluate(() => window.tendril.application.backend.applicationId);
    const origin = new URL(pageUrl).origin;
    const cookies = (await owner.context.cookies(origin)).filter(item => new URL(origin).hostname.endsWith(item.domain.replace(/^\./, '')));
    if (!cookies.length) throw Error('scale: the owner browser holds no page-origin session cookie');
    saved = { service: world.service, app: world.app, preload: world.preload, cli: world.cli, origin,
      page: { ...world.pages[slug], applicationId }, cookie: cookies.map(item => `${item.name}=${item.value}`).join('; '),
      // The owner browser's storage, so a later run can reopen it as the creating device.
      ownerState: await owner.context.storageState() };
    await writeFile(descriptor, JSON.stringify(saved, null, 2));
    // Keep the creating tab open until the first Node admin is admitted (the caller does that
    // through `ownerTab`); closing the browser is the caller's job.
    return { ...saved, host: world.host, front, reopened: false, browser, ownerTab: tab };
  } catch (error) {
    await browser.close().catch(() => {});
    await world.host.dispose().catch(() => {});
    await front.close().catch(() => {});
    throw error;
  }
}
