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
import { crc32 } from 'node:zlib';
import { expect } from '@playwright/test';
import { exitedWithStatus } from './job-exit.mjs';

// A stored zip with a RECORD, as a build backend writes a pure wheel.
function zip(entries) {
  const local = [], central = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const path = Buffer.from(name), crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x21, 12);
    head.writeUInt32LE(crc, 14); head.writeUInt32LE(data.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(path.length, 26);
    local.push(head, path, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(0x21, 14);
    entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(path.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, path);
    offset += 30 + path.length + data.length;
  }
  const size = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(size, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}
function wheel(name, version) {
  const info = `${name}-${version}.dist-info`;
  const files = [
    [`${name}/__init__.py`, Buffer.from(`def hello():\n    return "hello from ${name}"\n`)],
    [`${info}/METADATA`, Buffer.from(`Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`)],
    [`${info}/WHEEL`, Buffer.from('Wheel-Version: 1.0\nGenerator: chronolog-test\nRoot-Is-Purelib: true\nTag: py3-none-any\n')],
  ];
  const hash = data => 'sha256=' + createHash('sha256').update(data).digest('base64url');
  const record = files.map(([path, data]) => `${path},${hash(data)},${data.length}\n`).join('') + `${info}/RECORD,,\n`;
  return [`${name}-${version}-py3-none-any.whl`, zip([...files, [`${info}/RECORD`, Buffer.from(record)]])];
}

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
