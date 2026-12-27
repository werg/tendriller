// End-to-end Self-Hosted Git DX (`git-remote-tendril`) + Published Branch Views (`P/~<branch>/`)
// in real Chromium against the live local Worker:
// 1. Initialize workspace & page, seed source commit, `git clone tendril://<slug>` via `git-remote-tendril`.
// 2. Edit `index.html`, commit, and `git push -o publish origin main` -> real Chromium renders the Git-pushed UI.
// 3. Create branch `review`, edit UI with a distinct banner, `git push origin HEAD:review` + `tendril source publish --branch review`
//    -> real Chromium opens `P/~review/` and renders the branch UI over the SAME Chronolog state!
import { test, expect } from '@playwright/test';
import { execFile } from 'node:child_process';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createAgentWorkspace } from './agent-workspace';
import { claim, OTHER_OWNER, OTHER_TOKEN, OWNER, OWNER_TOKEN, SERVICE, signInFixture } from './local-helpers';

const execute = promisify(execFile);

test('self-hosted Git DX (git clone tendril:// + git push -o publish) updates main and P/~review/ live in Chromium', async ({ browser }) => {
  test.setTimeout(240_000);
  const ws = await createAgentWorkspace('e2e-git-dx-');
  const pageIds: string[] = [];
  const ownerCtx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
  await ownerCtx.addInitScript(() => {
    const define = Object.defineProperty;
    Object.defineProperty = function <T>(target: T, key: PropertyKey, descriptor: PropertyDescriptor & ThisType<unknown>): T {
      if (target === (window as unknown) && key === 'tendril' && descriptor?.value?.transport?.install) {
        Object.defineProperty = define;
        const api = descriptor.value as { transport: { install(session: unknown): unknown } };
        const transport = api.transport;
        const wrapped = Object.freeze({ ...transport, install(session: unknown) { (window as unknown as { __e2eSession?: unknown }).__e2eSession = session; return transport.install(session); } });
        const copy = Object.create(Object.getPrototypeOf(api), { ...Object.getOwnPropertyDescriptors(api), transport: { value: wrapped, enumerable: true } });
        descriptor = { ...descriptor, value: Object.freeze(copy) };
      }
      return define.call(Object, target, key, descriptor) as T;
    };
  });
  const guestCtx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } });
  try {
    const handle = `gitdx-${Date.now().toString(36).slice(-6)}`;
    await ws.tendril('workspace', 'init', '--service', SERVICE, '--owner', OWNER, '--handle', handle);

    const created = await ws.tendril('page', 'new', 'gitapp', '--template', 'notes', '--handle', 'git-dx-pilot',
      '--param', 'title=Git DX Notes', '--no-publish');
    const pageId: string = created.id ?? created.page?.id;
    pageIds.push(pageId);
    const pageUrl = await ws.patchPageUrl(pageId);

    // Eject page so it has a real local source tree, then publish initial main commit to the source topic.
    await ws.tendril('page', 'eject', 'gitapp');
    await ws.tendril('page', 'publish', 'gitapp');

    await signInFixture(ownerCtx, OWNER_TOKEN);
    await claim(ownerCtx, { page_url: pageUrl });
    ws.startAgent();
    await ws.waitFor(e => e.page === pageId && e.canAuthor === true, 'gitapp page can author', 90_000);

    // Seed initial source commit into `chronolog/source` and seed a note in state.
    await ws.tendril('source', 'publish', 'gitapp', '--branch', 'main', '--from-dir', '--publication', 'public', '--message', 'Initial main source', '--timeout', '105');
    await ws.tendril('command', 'putNote', JSON.stringify({ noteId: 'git-note-1', text: 'State shared across Git branches' }),
      '--operation', 'git-dx-seed-1', '--page', 'gitapp', '--wait', 'materialized');

    // Expose `git-remote-tendril` on PATH (mirroring real npm install .bin layout) and set local TLS preload for child Node helpers.
    const binDir = join(ws.app, 'node_modules/.bin');
    await mkdir(binDir, { recursive: true });
    const helperTarget = join(ws.app, 'node_modules/@tendriller/tools/bin/git-remote-tendril.mjs');
    const helperBin = join(binDir, 'git-remote-tendril');
    await chmod(helperTarget, 0o755);
    await symlink(helperTarget, helperBin).catch(() => {});

    const gitEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      TENDRIL_WORKSPACE: ws.app,
      NODE_OPTIONS: `--import=${ws.preload}`,
      GIT_AUTHOR_NAME: 'E2E Coder',
      GIT_AUTHOR_EMAIL: 'coder@example.test',
      GIT_COMMITTER_NAME: 'E2E Coder',
      GIT_COMMITTER_EMAIL: 'coder@example.test',
    };
    const git = (args: string[], cwd: string) =>
      execute('git', args, { cwd, env: gitEnv, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });

    // 1. Real `git clone tendril://gitapp` via `git-remote-tendril`!
    const cloneDir = join(ws.dir, 'cloned-gitapp');
    await git(['clone', 'tendril://gitapp', cloneDir], ws.dir);

    const clonedHtmlPath = join(cloneDir, 'index.html');
    const origHtml = await readFile(clonedHtmlPath, 'utf8');

    // 2. Edit main in the Git clone and run `git push -o publish origin main`
    await writeFile(clonedHtmlPath, origHtml.replace('<body>', '<body><p id="git-banner">GIT_PUSH_MAIN_V2</p>'));
    await git(['add', 'index.html'], cloneDir);
    await git(['commit', '-m', 'Update main banner via Git DX'], cloneDir);
    await git(['push', '-o', 'publish', 'origin', 'HEAD:main'], cloneDir);

    // 3. Create `review` branch in Git, push via `git-remote-tendril`, and publish public branch view `P/~review/`.
    await git(['checkout', '-b', 'review'], cloneDir);
    await writeFile(clonedHtmlPath, origHtml.replace('<body>', '<body><p id="git-banner">GIT_PUSH_REVIEW_BRANCH</p>'));
    await git(['add', 'index.html'], cloneDir);
    await git(['commit', '-m', 'Add review branch UI via Git DX'], cloneDir);
    await git(['push', '-o', 'publish', 'origin', 'HEAD:review'], cloneDir);
    await ws.tendril('source', 'publish', 'gitapp', '--branch', 'review', '--publication', 'public', '--timeout', '105');

    // 4. Verify real Chromium loads the Git-pushed main UI + P/~review/ for the owner.
    const mainPage = await ownerCtx.newPage();
    await mainPage.goto(pageUrl);
    await expect(mainPage.locator('#git-banner')).toHaveText('GIT_PUSH_MAIN_V2', { timeout: 90_000 });
    await expect(mainPage.locator('#notes')).toContainText('State shared across Git branches', { timeout: 60_000 });

    const reviewUrl = pageUrl.replace(/\/+$/, '') + '/~review/';
    const reviewPage = await ownerCtx.newPage();
    await reviewPage.goto(reviewUrl);
    await expect(reviewPage.locator('#git-banner')).toHaveText('GIT_PUSH_REVIEW_BRANCH', { timeout: 90_000 });
    await expect(reviewPage.locator('#notes')).toContainText('State shared across Git branches', { timeout: 60_000 });

    // 5. Post-claim security check: the agent is an admin (not owner) and must be refused public
    //    branch routing (`branch_admin_required`), while the human owner's browser creates the
    //    restricted hidden branch invite atomically.
    await expect(
      ws.tendril('page', 'invite', 'gitapp', '--email', OTHER_OWNER, '--role', 'writer', '--branch', 'review', '--restricted', '--hidden'),
    ).rejects.toThrow(/branch_admin_required/u);

    const invite = await mainPage.evaluate(async ({ email, service, id }) => {
      const ext = (window as unknown as { __e2eSession: { extensions: { call(name: string, args: unknown[]): Promise<Record<string, unknown>> } } }).__e2eSession.extensions;
      const created = await ext.call('admission.invite', [{ role: 'writer', binding: { kind: 'email', email } }]) as { inviteId: string; fragment?: string; link?: string };
      const routed = await ext.call('branches.inviteRoute', [{ branch: 'review', inviteId: created.inviteId, restricted: true, hidden: true }]) as { branch: string; restricted: boolean; hidden: boolean };
      return {
        inviteId: created.inviteId,
        routed,
        link: created.link ?? `${new URL(`/invite/${id}/${created.inviteId}`, service).href}#${created.fragment ?? ''}`,
      };
    }, { email: OTHER_OWNER, service: SERVICE, id: pageId });
    expect(invite.routed.branch).toBe('review');
    expect(invite.routed.restricted).toBe(true);
    expect(invite.routed.hidden).toBe(true);
    expect(invite.link).toContain('/invite/');

    // 6. Invited collaborator (OTHER_OWNER) redeems the restricted hidden invite at phone width (390px),
    //    lands automatically on `GIT_PUSH_REVIEW_BRANCH` with shared state, zero horizontal overflow,
    //    and persists across reload.
    await signInFixture(guestCtx, OTHER_TOKEN);
    const guestPage = await guestCtx.newPage();
    await guestPage.goto(invite.link);
    await expect(guestPage.locator('#git-banner')).toHaveText('GIT_PUSH_REVIEW_BRANCH', { timeout: 60_000 });
    const joinBtn = guestPage.getByRole('button', { name: 'Join this page' });
    await expect(joinBtn).toBeVisible({ timeout: 30_000 });
    await joinBtn.click();
    await expect(guestPage.locator('#notes')).toContainText('State shared across Git branches', { timeout: 60_000 });
    const phoneOverflow = await guestPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(phoneOverflow).toBeLessThanOrEqual(4);
    await guestPage.reload();
    await expect(guestPage.locator('#git-banner')).toHaveText('GIT_PUSH_REVIEW_BRANCH', { timeout: 60_000 });
    await expect(guestPage.locator('#notes')).toContainText('State shared across Git branches', { timeout: 60_000 });
  } finally {
    await guestCtx.close();
    await ownerCtx.close();
    await ws.cleanup(pageIds);
  }
});
