// Page lifecycle round trip (issue #168) through the real agent workspace and CLI: an agent-first
// page with data written by the agent, archived, its host copy deleted by the owner, then
// `tendril page restore` while `tendril agent run` holds the workspace's local copy. The page is its
// owner's, so the agent gives back the page's files and says whom the data waits for: the owner opens
// the page in the browser they used before, which gives the log back from its whole verified history,
// and the agent is online again. A fresh browser then reads the data. No host data survives the
// deletion except the tombstone and the page's sequencer key.
import { test, expect, type BrowserContext } from '@playwright/test';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, copyFile, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { TUTORIAL_FILES } from '../../scripts/onboarding.ts';
import { startAgentProgram, writeLocalNetworkPreload } from '../../scripts/first-app-fixture.ts';
import { claim, localPageUrl, requester, signInFixture, OWNER, OWNER_TOKEN, SERVICE } from './local-helpers';
import { ownedTempDir } from '../../scripts/test/helpers/temp-dir.ts';

const execute = promisify(execFile);
const SLUG = 'notes', NOTE = 'Kept on the agent through archive, host deletion and restore';

test('an archived page whose host copy was deleted comes back from its running agent and its owner\'s device', async ({ browser }) => {
  test.setTimeout(300_000);
  const directory = ownedTempDir('page-restore-'), app = join(directory, 'workspace');
  const preload = await writeLocalNetworkPreload(join(directory, 'local-network.mjs'));
  const cli = join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs');
  const tendril = async (...args: string[]) => {
    const { stdout } = await execute(process.execPath, ['--import', preload, cli, ...args], { cwd: app, timeout: 120_000, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, TENDRIL_SESSION: '', CLAUDE_CODE_SESSION_ID: '' } });
    return JSON.parse(stdout);
  };
  const events: Array<Record<string, unknown>> = [];
  // A failed wait names what the agent program last reported.
  const waitFor = (match: (event: Record<string, unknown>) => boolean, label: string, timeoutMs: number) => program!.waitFor(match, label, timeoutMs)
    .catch((error: Error) => { throw Error(`${error.message.split('\n')[0]}\nLast agent events: ${JSON.stringify(events.slice(-20))}`); });
  let program: ReturnType<typeof startAgentProgram> | undefined, token: string | undefined, pageId: string | undefined, owners: BrowserContext | undefined;
  try {
    // The public starter workspace with the built public packages (as a downloaded kit installs them).
    for (const path of TUTORIAL_FILES.filter(path => !path.startsWith('deploy/'))) {
      const target = join(app, path); await mkdir(dirname(target), { recursive: true });
      await copyFile(resolve('docs/tutorial', path), target);
    }
    const modules = join(app, 'node_modules');
    // The pinned Chronolog packages and the bundler with their whole (hoisted) dependency closure.
    const closure = new Set<string>(), pending = ['@chronolog/peer-session', '@chronolog/pack', 'ws', 'esbuild', `@esbuild/${process.platform}-${process.arch}`];
    for (let name; (name = pending.pop());) {
      if (closure.has(name)) continue;
      closure.add(name);
      const manifest = JSON.parse(await readFile(resolve('node_modules', name, 'package.json'), 'utf8'));
      pending.push(...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.optionalDependencies ?? {}).filter(dep => existsSync(resolve('node_modules', dep))));
    }
    for (const name of closure) await cp(resolve('node_modules', name), join(modules, name), { recursive: true, dereference: true });
    await cp(resolve('dist/sdk'), join(modules, '@tendriller/core'), { recursive: true, dereference: true });
    await cp(resolve('dist/kit'), join(modules, '@tendriller/kit'), { recursive: true, dereference: true });
    await cp(resolve('dist/tools'), join(modules, '@tendriller/tools'), { recursive: true, dereference: true });

    await tendril('workspace', 'init', '--service', SERVICE, '--owner', OWNER, '--handle', `restore-${Date.now().toString(36)}`);
    token = JSON.parse(await readFile(join(app, '.tendriller/agent/credential.json'), 'utf8')).token;
    // Agent-first: the agent creates the data keys, so its local copy is the page's whole history.
    const created = await tendril('page', 'new', SLUG, '--template', 'notes', '--param', 'title=Restore round trip', '--no-publish');
    pageId = created.id ?? created.page?.id;
    expect(pageId).toMatch(/^[a-z0-9]{12}$/);
    const record = join(app, '.tendriller/pages', pageId!, 'page.json'), saved = JSON.parse(await readFile(record, 'utf8'));
    await writeFile(record, JSON.stringify({ ...saved, page_url: localPageUrl(saved) }), { mode: 0o600 });
    const pageUrl = localPageUrl(saved);
    const published = await tendril('page', 'publish', SLUG);
    expect(JSON.stringify(published)).toMatch(/[a-f0-9]{64}/);

    // The owner claims the page (which makes this agent and its page theirs) and opens it.
    owners = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
    await signInFixture(owners); await claim(owners, { page_url: pageUrl });

    program = startAgentProgram({ cwd: app, preload, cli, events, env: { TENDRIL_SESSION: '', CLAUDE_CODE_SESSION_ID: '' } });
    await waitFor(e => e.page === pageId && e.canAuthor === true, 'the page session can author data', 90_000);
    await tendril('command', 'putNote', JSON.stringify({ noteId: 'kept', text: NOTE }), '--operation', 'restore-round-trip-note', '--page', SLUG, '--wait', 'materialized');

    const theirs = await owners.newPage();
    await theirs.goto(pageUrl);
    await expect(theirs.locator('#notes')).toContainText(NOTE, { timeout: 90_000 });
    await theirs.close();

    // Archive frees the active slot; the agent program closes the page and keeps its local copy.
    program.from = events.length;
    const archived = await tendril('page', 'archive', SLUG);
    expect(archived.lifecycle).toBe('archived');
    await waitFor(e => e.page === pageId && e.state === 'closed', 'the archived page closes', 30_000);

    // The owner deletes the host copy from the dashboard API.
    const http = await requester(), owner = { Cookie: `__Host-tendriller=${OWNER_TOKEN}`, Origin: SERVICE };
    const deleted = await (await http.post(`${SERVICE}/api/account/pages/bulk`, { headers: owner, data: { action: 'delete_host_data', ids: [pageId] } })).json();
    expect(deleted.results).toEqual([{ id: pageId, ok: true, lifecycle: 'host_data_deleted' }]);
    const tombstones = await tendril('pages', '--state', 'host_data_deleted');
    expect(tombstones.pages.map((page: { id: string; local: boolean }) => [page.id, page.local])).toEqual([[pageId, true]]);
    // The host has nothing left to serve: no publication and no page data.
    const listed = await (await http.get(`${SERVICE}/api/account/pages?state=host_data_deleted&search=${encodeURIComponent('Restore round trip')}`, { headers: owner })).json();
    expect(listed.pages).toEqual([expect.objectContaining({ id: pageId, bytes: 0 })]);

    // Restore from the agent: it sends the files back, and the command names who gives the data back.
    program.from = events.length;
    const restored = await tendril('page', 'restore', SLUG).catch((error: Error) => {
      const timeline = events.slice(program!.from).map(({ state, code, restore, reseed, hub }) => ({ state, code, restore, reseed, hub }));
      throw Error(`${error.message.split('\n')[0]}\nAgent restore events ${JSON.stringify(timeline.slice(-20))}`);
    });
    expect(restored).toMatchObject({ lifecycle: 'restoring', awaiting: 'log' });
    expect(restored.next).toContain('once an owner of the page opens it');
    await waitFor(e => e.page === pageId && e.state === 'reseed_waiting' && e.republished === true, 'the publication is re-sent', 60_000);

    // The owner opens the page where they had it open before: that device gives the log back.
    program.from = events.length;
    const again = await owners.newPage();
    await again.goto(pageUrl);
    await expect(again.locator('#notes')).toContainText(NOTE, { timeout: 90_000 });
    await waitFor(e => e.page === pageId && e.state === 'running', 'the agent is online on the page again', 60_000);
    expect((await tendril('pages')).pages.find((page: { id: string }) => page.id === pageId)).toMatchObject({ lifecycle: 'active' });
    await tendril('command', 'putNote', JSON.stringify({ noteId: 'after', text: 'Written after the restore' }), '--operation', 'after-restore-note', '--page', SLUG, '--wait', 'materialized');
    await expect(again.locator('#notes')).toContainText('Written after the restore', { timeout: 60_000 });

    // A fresh browser profile of the owner opens the page and reads the agent's data.
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
    try {
      await signInFixture(context);
      await claim(context, { page_url: pageUrl });
      const page = await context.newPage();
      await page.goto(pageUrl);
      await expect(page.locator('#notes')).toContainText(NOTE, { timeout: 90_000 });
      await expect(page.locator('#count')).toContainText('2 notes');
    } finally { await context.close(); }
  } finally {
    await owners?.close().catch(() => {});
    await program?.stop().catch(() => {});
    if (token) {
      const http = await requester(), headers = { Authorization: `Bearer ${token}` };
      if (pageId) await http.delete(`${SERVICE}/api/agent/pages/${pageId}`, { headers }).catch(() => {});
      await http.delete(`${SERVICE}/api/agent`, { headers }).catch(() => {});
    }
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
});
