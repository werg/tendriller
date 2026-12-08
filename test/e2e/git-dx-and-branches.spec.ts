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
import { claim, OWNER, OWNER_TOKEN, SERVICE, signInFixture } from './local-helpers';

const execute = promisify(execFile);

// Source publication and published branch views are not on the page log yet (docs/design/CUTOVER.md)
test.fixme('self-hosted Git DX (git clone tendril:// + git push -o publish) updates main and P/~review/ live in Chromium', async ({ browser }) => {
  test.setTimeout(240_000);
  const ws = await createAgentWorkspace('e2e-git-dx-');
  const pageIds: string[] = [];
  const ownerCtx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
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

    // Verify real Chromium loads the Git-pushed main UI + shared note!
    const mainPage = await ownerCtx.newPage();
    await mainPage.goto(pageUrl);
    await expect(mainPage.locator('#git-banner')).toHaveText('GIT_PUSH_MAIN_V2', { timeout: 90_000 });
    await expect(mainPage.locator('#notes')).toContainText('State shared across Git branches', { timeout: 60_000 });

    // 3. Create `review` branch in Git and push via `git-remote-tendril`, then publish public branch view `P/~review/`!
    await git(['checkout', '-b', 'review'], cloneDir);
    await writeFile(clonedHtmlPath, origHtml.replace('<body>', '<body><p id="git-banner">GIT_PUSH_REVIEW_BRANCH</p>'));
    await git(['add', 'index.html'], cloneDir);
    await git(['commit', '-m', 'Add review branch UI via Git DX'], cloneDir);
    await git(['push', '-o', 'publish', 'origin', 'HEAD:review'], cloneDir);

    // Explicitly publish the Git-pushed `review` ref as a public branch view at `P/~review/`
    await ws.tendril('source', 'publish', 'gitapp', '--branch', 'review', '--publication', 'public', '--timeout', '105');

    const reviewUrl = pageUrl.replace(/\/+$/, '') + '/~review/';
    const reviewPage = await ownerCtx.newPage();
    await reviewPage.goto(reviewUrl);
    await expect(reviewPage.locator('#git-banner')).toHaveText('GIT_PUSH_REVIEW_BRANCH', { timeout: 90_000 });
    await expect(reviewPage.locator('#notes')).toContainText('State shared across Git branches', { timeout: 60_000 });
  } finally {
    await ownerCtx.close();
    await ws.cleanup(pageIds);
  }
});
