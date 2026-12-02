import { execFile, execFileSync } from 'node:child_process';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { createAgentWorkspace } from './agent-workspace';
import { claim, OWNER, SERVICE, signInFixture } from './local-helpers';

const execute = promisify(execFile);

test('a clean Project Hub starter approves one launch in the selected checkout and displays failures', async ({ browser }) => {
  test.setTimeout(240_000);
  const ws = await createAgentWorkspace('e2e-hub-launch-');
  const ids: string[] = [];
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: ws.app, stdio: 'pipe' });
    git('init', '-b', 'main');
    git('-c', 'user.name=Hub fixture', '-c', 'user.email=hub@example.test', 'commit', '--allow-empty', '-m', 'Initial checkout');
    const selected = join(ws.dir, 'selected checkout');
    git('worktree', 'add', '-b', 'review/selected', selected);
    await ws.tendril('workspace', 'init', '--service', SERVICE, '--owner', OWNER, '--handle', `hub-${Date.now().toString(36)}`);
    const created = await ws.tendril('hub', 'init', '--handle', 'project-hub-test', '--name', 'Launch verification', '--no-auto-agent');
    ids.push(created.id);
    const config = JSON.parse(await readFile(join(ws.app, '.tendriller', 'hub.json'), 'utf8'));
    expect(config.repos[0].path).toBe('.');
    const reopened = await ws.tendril('hub', 'init', '--repo', selected, '--no-auto-agent');
    expect(reopened).toMatchObject({ resumed: true, id: created.id });
    const pageUrl = await ws.patchPageUrl(created.id);
    // The local Worker fixture serves pages on a non-default HTTPS port.
    await ws.tendril('page', 'publish', created.slug);
    await signInFixture(context);
    await claim(context, { page_url: pageUrl });
    ws.startAgent();
    await ws.waitFor(e => e.page === created.id && e.canAuthor === true, 'hub CLI can author', 90_000);

    const bin = join(ws.dir, 'fixture-bin');
    const launches = join(ws.dir, 'launches');
    await mkdir(bin);
    await writeFile(join(bin, 'codex'), `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
appendFileSync(${JSON.stringify(launches)}, JSON.stringify(process.cwd()) + '\\n');
execFileSync(process.execPath, ${JSON.stringify(['--import', ws.preload, ws.cli, 'hub', 'join', '--no-auto-agent'])}, { stdio: 'inherit' });
`, { mode: 0o700 });
    await writeFile(join(bin, 'claude'), `#!${process.execPath}\nprocess.exit(37);\n`, { mode: 0o700 });
    const run = async () => {
      const { stdout } = await execute(process.execPath, ['--import', ws.preload, ws.cli, 'hub', 'runner', '--once'], {
        cwd: ws.app, timeout: 90_000, env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
      });
      return JSON.parse(stdout);
    };
    const { machine } = await run();
    const page = await context.newPage();
    await page.goto(pageUrl);
    await expect(page.getByRole('heading', { name: 'Active coding agents' })).toBeVisible({ timeout: 25_000 });
    await expect(page.getByRole('button', { name: 'Copy tendril hub join --handle my-task' })).toBeVisible();
    const launchRequests = page.locator('#launch-requests');
    const hostAction = async (id: string) => {
      const { view } = await ws.tendril('hub', 'show', '--no-auto-agent');
      return view.hostActions.find(action => action.id === id);
    };
    const request = async (target: string, handle: string, harness = 'codex') => {
      const proposal = await ws.tendril('hub', 'review', target, '--handle', handle, '--harness', harness, '--machine', machine, '--no-auto-agent');
      expect(proposal.awaitingHumanApproval).toBe(true);
      expect((await hostAction(proposal.actionId)).status).toBe('awaiting_approval');
      await page.getByRole('button', { name: 'Approve', exact: true }).click({ timeout: 25_000 });
      await expect.poll(async () => (await hostAction(proposal.actionId))?.status, { timeout: 15_000 }).toBe('queued');
      return proposal.actionId;
    };

    const approved = await request('review/selected', 'selected-review');
    await expect(launchRequests).toContainText('Queued');
    await Promise.all([run(), run()]);
    await expect(launchRequests).toContainText('Session connected', { timeout: 20_000 });
    const result = await hostAction(approved);
    expect(result.result.sessionId).toBeTruthy();
    expect(result.result.branch).toBe('review/selected');
    expect((await readFile(launches, 'utf8')).trim().split('\n').map(line => JSON.parse(line))).toEqual([await realpath(selected)]);

    const crashed = await request('review/selected', 'crashed-review', 'claude-code');
    await run();
    await expect.poll(async () => (await hostAction(crashed))?.result.code).toBe('exited_before_check_in');
    await expect(launchRequests).toContainText('Coding harness exited before checking in (exit 37).');

    const unavailable = await request('no-such-branch', 'missing-review');
    await run();
    await expect.poll(async () => (await hostAction(unavailable))?.result.code).toBe('worktree_unavailable');
    await expect(launchRequests).toContainText('Select a branch checked out on this runner');
    expect((await readFile(launches, 'utf8')).trim().split('\n')).toHaveLength(1);
  } finally {
    await context.close();
    await ws.cleanup(ids);
  }
});
