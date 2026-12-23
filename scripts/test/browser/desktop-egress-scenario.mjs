// DESKTOP_EGRESS: a program asks before it uses the network, and only the browser of the person who
// started it asks and fetches. Ada runs `pip install tinyhello` in the Shared Terminal: her Desktop
// asks for pypi.org (she allows it always) and then for files.pythonhosted.org (once); pip installs
// the wheel on the shared drive; Bob sees pip end and the same file, and his browser fetched nothing. "Network access you
// allowed…" lists pypi.org, and Revoke removes it. Nearest refusal: Bob runs `pip install tinybye`,
// his own Desktop asks him, he does not allow it, and pip fails without any request leaving.
// PyPI is a Playwright route on each context with one fixture wheel, as in chronolog-os
// tests/python-pip.test.mjs; everything between (the wait, the approval, the receipt) is real.
// Needs the Chronolog pin with device HTTP (DX14d). Wired into desktop-wm-e2e.test.mjs as
// checkEgress(owner, visitor, {launch}). checkNotebookPip is the notebook's %pip step for DESKTOP_NOTEBOOK.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { expect } from '@playwright/test';
import { wheel } from '../helpers/python-wheel.mjs';
import { exitedWithStatus } from './job-exit.mjs';

const [WHEEL_NAME, WHEEL] = wheel('tinyhello', '1.0');
const INDEX_URL = 'https://pypi.org/simple/tinyhello/';
const WHEEL_URL = `https://files.pythonhosted.org/packages/fixture/${WHEEL_NAME}`;
// pip's user site on the shared drive (chronolog-os jobs.mjs PYTHON_USER_BASE), as the drive names it
const INSTALLED = '/shared/.venv/lib/python3.13/site-packages/tinyhello/__init__.py';

/** PyPI for one browser context; returns the URLs it was asked for. */
async function fakePypi(context) {
  const calls = [];
  const sha = createHash('sha256').update(WHEEL).digest('hex');
  await context.route(/^https:\/\/(?:pypi\.org|files\.pythonhosted\.org)\//u, route => {
    const url = route.request().url();
    calls.push(url);
    if (url === INDEX_URL) return route.fulfill({ contentType: 'text/html', body: `<!DOCTYPE html><html><body><a href="${WHEEL_URL}#sha256=${sha}">${WHEEL_NAME}</a></body></html>` });
    if (url === WHEEL_URL) return route.fulfill({ contentType: 'application/octet-stream', body: WHEEL });
    return route.fulfill({ status: 404, body: 'not found' });
  });
  return calls;
}

export async function checkEgress(a, b, { launch }) {
  await a.evaluate(key => window.fixtureAdmit(key), await b.evaluate(() => window.fixtureKey));
  const adaCalls = await fakePypi(a.context());
  const bobCalls = await fakePypi(b.context());
  const shell = '.wm-window.shared[data-win-kind="terminal"]';
  const send = async (page, line) => {
    await page.locator(shell + ' .xterm:visible').first().click();
    await page.keyboard.type(line);
    await page.keyboard.press('Enter');
  };
  const screen = (page, text) => page.locator(shell + ' .cterm-screen', { hasText: text }).first();
  const dialog = page => page.locator('dialog.os-dialog[open]');
  await launch(a, '#open-local-shell');
  await a.locator(shell + ' .xterm').first().waitFor({ timeout: 60_000 });

  // Ada's pip asks Ada: first the index on pypi.org, which she allows always.
  await send(a, 'pip install tinyhello');
  await expect(dialog(a)).toContainText('Allow pip (Python) to use the network?', { timeout: 120_000 });
  await expect(dialog(a).locator('.egress-url')).toHaveText(INDEX_URL);
  await expect(dialog(a)).toContainText('without cookies or saved logins');
  assert.deepEqual(adaCalls, [], 'nothing is fetched before Ada answers');
  await dialog(a).getByRole('button', { name: 'Always allow pypi.org' }).click();
  // Then the wheel on files.pythonhosted.org, a different site: asked again, allowed once.
  await expect(dialog(a).locator('.egress-url')).toHaveText(WHEEL_URL, { timeout: 60_000 });
  await dialog(a).getByRole('button', { name: 'Allow once' }).click();
  await screen(a, exitedWithStatus('pip', 0)).waitFor({ state: 'attached', timeout: 120_000 });
  const installed = page => page.evaluate(path => window.fixtureFile(path).then(file => file?.text ?? null), INSTALLED);
  assert.match(await installed(a), /hello from tinyhello/u, 'the wheel is unpacked on the shared drive');
  assert.deepEqual(adaCalls, [INDEX_URL, WHEEL_URL], 'Ada\'s browser fetched the index, then the wheel, once each');

  // Bob sees the same result from the log; his browser fetched nothing.
  await launch(b, '#open-local-shell');
  await screen(b, exitedWithStatus('pip', 0)).waitFor({ state: 'attached', timeout: 60_000 });
  await expect.poll(() => installed(b), { timeout: 60_000 }).toMatch(/hello from tinyhello/u);
  assert.deepEqual(bobCalls, [], 'only the browser of the person who started pip fetches');
  await expect(dialog(b)).toHaveCount(0);

  // What Ada allowed, and Revoke.
  // The connection details live in the session chip's popover, under its Connection row
  await a.locator('#sb-session').click();
  if (await a.locator('#net-pill').getAttribute('aria-expanded') !== 'true') await a.locator('#net-pill').click();
  await a.locator('#net-pop').getByRole('button', { name: 'Network access you allowed…' }).click();
  await expect(dialog(a).locator('.egress-approvals')).toContainText('pypi.org');
  await expect(dialog(a).locator('.egress-approvals')).not.toContainText('files.pythonhosted.org');
  await dialog(a).getByRole('button', { name: 'Revoke pypi.org' }).click();
  await expect(dialog(a).locator('.egress-approvals')).toContainText('No sites yet.');
  await dialog(a).getByRole('button', { name: 'Done' }).click();

  // Nearest refusal: Bob's own pip asks Bob, he does not allow it, and pip fails with nothing fetched.
  await send(b, 'pip install tinybye');
  await expect(dialog(b)).toContainText('Allow pip (Python) to use the network?', { timeout: 120_000 });
  await expect(dialog(a)).toHaveCount(0);
  await dialog(b).getByRole('button', { name: 'Don’t allow' }).click();
  await screen(b, exitedWithStatus('pip', '[1-9]')).waitFor({ state: 'attached', timeout: 120_000 });
  assert.deepEqual(bobCalls, [], 'a refused request never leaves the browser');
  assert.deepEqual(adaCalls, [INDEX_URL, WHEEL_URL], 'and nobody else fetches it instead');
}

/**
 * The notebook's `%pip`, for DESKTOP_NOTEBOOK (desktop-notebook-scenario.mjs calls it with its
 * shared notebook window on both pages, after the kernel has started). The kernel is a process of
 * whoever started it (Ada), so Bob's `%pip install tinyhello` makes Ada's Desktop ask, for "the
 * Python notebook"; only Ada's browser fetches; both see the install and can import it.
 */
export async function checkNotebookPip(a, b, { window, book }) {
  const adaCalls = await fakePypi(a.context());
  const bobCalls = await fakePypi(b.context());
  const dialog = page => page.locator('dialog.os-dialog[open]');
  const runNew = async (page, source) => {
    await book(window(page)).getByRole('button', { name: '+ Code' }).click();
    const editor = book(window(page)).locator('.cell.selected .cm-content');
    await editor.pressSequentially(source);
    await editor.press('Shift+Enter');
  };
  // Bob adds his cell to the notebook as Ada left it (her `import matplotlib` and its output). A save made at
  // an older checkpoint is refused as stale; the Desktop merges it only while nothing was typed since, and
  // keeps one typed over for recovery ("Edit kept in Apps → Resume"). Then the cell never joins the
  // notebook, Bob's %pip never runs and Ada is never asked.
  await expect(book(window(b)).locator('.outputs').filter({ hasText: 'matplotlib is not installed in this OS' }))
    .toHaveCount(1, { timeout: 60_000 });
  await runNew(b, '%pip install tinyhello');
  await expect(dialog(a)).toContainText('Allow the Python notebook to use the network?', { timeout: 120_000 });
  await expect(dialog(a).locator('.egress-url')).toHaveText(INDEX_URL);
  await expect(dialog(b)).toHaveCount(0);
  await dialog(a).getByRole('button', { name: 'Always allow pypi.org' }).click();
  await expect(dialog(a).locator('.egress-url')).toHaveText(WHEEL_URL, { timeout: 60_000 });
  await dialog(a).getByRole('button', { name: 'Allow once' }).click();
  for (const page of [a, b]) {
    await expect(book(window(page)).locator('.cell').filter({ hasText: '%pip install tinyhello' }))
      .toContainText(/nstalled tinyhello-1\.0/u, { timeout: 120_000 });
  }
  assert.deepEqual(adaCalls, [INDEX_URL, WHEEL_URL], 'the kernel\'s owner fetched the index, then the wheel');
  assert.deepEqual(bobCalls, [], 'the person who ran the cell fetched nothing');
  await runNew(b, 'import tinyhello; tinyhello.hello()');
  await expect(book(window(a)).locator('.outputs').filter({ hasText: 'hello from tinyhello' })).toHaveCount(1, { timeout: 120_000 });
}
