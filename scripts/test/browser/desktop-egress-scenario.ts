// A program asks before it uses the network, and only the browser of the person who started it asks
// and fetches: the notebook's `%pip install`, for DESKTOP_NOTEBOOK. PyPI is a Playwright route on
// each context with one fixture wheel; everything between (the wait, the approval, the receipt) is real.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { expect, type BrowserContext, type FrameLocator, type Locator, type Page } from '@playwright/test';
import { wheel } from '../helpers/python-wheel.ts';

const [WHEEL_NAME, WHEEL] = wheel('tinyhello', '1.0');
const INDEX_URL = 'https://pypi.org/simple/tinyhello/';
const WHEEL_URL = `https://files.pythonhosted.org/packages/fixture/${WHEEL_NAME}`;

/** PyPI for one browser context; returns the URLs it was asked for. */
async function fakePypi(context: BrowserContext): Promise<string[]> {
  const calls: string[] = [];
  const sha = createHash('sha256').update(WHEEL).digest('hex');
  await context.route(/^https:\/\/(?:pypi\.org|files\.pythonhosted\.org)\//u, route => {
    const url = route.request().url();
    calls.push(url);
    if (url === INDEX_URL) {
      return route.fulfill({ contentType: 'text/html', body: `<!DOCTYPE html><html><body><a href="${WHEEL_URL}#sha256=${sha}">${WHEEL_NAME}</a></body></html>` });
    }
    if (url === WHEEL_URL) return route.fulfill({ contentType: 'application/octet-stream', body: WHEEL });
    return route.fulfill({ status: 404, body: 'not found' });
  });
  return calls;
}

interface NotebookPipOptions {
  window: (page: Page) => Locator;
  book: (win: Locator) => FrameLocator;
}

/**
 * The notebook's `%pip`, for DESKTOP_NOTEBOOK (desktop-notebook-scenario.ts calls it with its
 * shared notebook window on both pages, after the kernel has started). The kernel is a process of
 * whoever started it (Ada), so Bob's `%pip install tinyhello` makes Ada's Desktop ask, for "the
 * Python notebook"; only Ada's browser fetches; both see the install and can import it.
 */
export async function checkNotebookPip(a: Page, b: Page, { window, book }: NotebookPipOptions): Promise<void> {
  const adaCalls = await fakePypi(a.context());
  const bobCalls = await fakePypi(b.context());
  const dialog = (page: Page): Locator => page.locator('dialog.os-dialog[open]');
  const runNew = async (page: Page, source: string): Promise<void> => {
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
