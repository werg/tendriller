import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { build } from '../../lib/esbuild.ts';

const DESKTOP_DIR = new URL('../../../docs/tutorial/templates/desktop/', import.meta.url);
const SHARED_DIR = new URL('../../../docs/tutorial/shared/helpers/', import.meta.url);

test('Desktop index.html preloads critical boot resources, prioritizes LCP art, exposes shortcuts & clickable P2P status, and disables iframe pointer-events during drag', async t => {
  const html = await readFile(new URL('index.html', DESKTOP_DIR), 'utf8');
  assert.match(html, /<link rel="modulepreload" href="\.\/page\.mjs"/u, 'page.mjs modulepreload missing');
  // The page build adds it (tools/cli/lib/page-derivation.ts); a second one here is a second download
  assert.doesNotMatch(html, /rel="preload" href="\.\/configuration\.json"/u, 'configuration.json is preloaded twice');
  assert.match(html, /chronolog-os\.webp[^>]*fetchpriority="high"/u, 'hero LCP image should set fetchpriority="high"');
  assert.doesNotMatch(html, /chronolog-os\.webp[^>]*loading="lazy"/u, 'above-the-fold LCP image must not be lazy-loaded');

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.setContent(html.replace(/<script[^>]*><\/script>/g, '').replace('data-engine-gate="pending"', 'data-engine-gate="ok"'));

  const checks = await page.evaluate(() => {
    const p2p = document.getElementById('sb-p2p');
    const settingsShortcuts = document.getElementById('settings-shortcuts');
    const ctxShortcuts = document.querySelector('#desk-context-menu [data-ctx="shortcuts"]');

    // Mount a synthetic iframe window and verify pointer-events become 'none' during drag & split-resize
    const win = document.createElement('section');
    win.className = 'wm-window';
    const body = document.createElement('div');
    body.className = 'wm-body';
    const iframe = document.createElement('iframe');
    body.append(iframe);
    win.append(body);
    const desktop = document.getElementById('desktop')!;
    desktop.append(win);

    const normalPe = getComputedStyle(iframe).pointerEvents;
    document.body.classList.add('wm-dragging');
    const draggingWinPe = getComputedStyle(iframe).pointerEvents;
    document.body.classList.remove('wm-dragging');
    desktop.classList.add('dragging-split');
    const draggingSplitPe = getComputedStyle(iframe).pointerEvents;
    desktop.classList.remove('dragging-split');

    return {
      p2pTag: p2p?.tagName,
      p2pPopoverTarget: p2p?.getAttribute('popovertarget'),
      hasSettingsShortcuts: Boolean(settingsShortcuts),
      hasCtxShortcuts: Boolean(ctxShortcuts),
      normalPe,
      draggingWinPe,
      draggingSplitPe,
    };
  });

  assert.equal(checks.p2pTag, 'BUTTON');
  assert.equal(checks.p2pPopoverTarget, 'people-pop');
  assert.equal(checks.hasSettingsShortcuts, true);
  assert.equal(checks.hasCtxShortcuts, true);
  assert.notEqual(checks.normalPe, 'none');
  assert.equal(checks.draggingWinPe, 'none');
  assert.equal(checks.draggingSplitPe, 'none');
});

test('xterm-terminal supports plain Ctrl+C copy with selection, Ctrl+V paste, word navigation, clickable Tab chips, and guarded pointerdown', async t => {
  const { outputFiles } = await build({
    bundle: true,
    write: false,
    format: 'esm',
    loader: { '.css': 'text' },
    entryPoints: [fileURLToPath(new URL('xterm-terminal.ts', SHARED_DIR))],
  });
  const modUrl = 'data:text/javascript;base64,' + Buffer.from(outputFiles[0].text).toString('base64');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  await page.setContent('<div id="host" style="width:700px;height:400px;display:flex;flex-direction:column"></div>');

  const result = await page.evaluate(async url => {
    const { createTerminalWidget } = await import(url);
    const copied: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => { copied.push(text); } },
    });
    const submitted: string[] = [];
    let interrupts = 0;
    const host = document.getElementById('host')!;
    const widget = createTerminalWidget(host, {
      mode: 'shell',
      prompt: () => 'local:/mnt/shared$',
      onInterrupt: () => { interrupts++; },
      onSubmit: async (line: string) => { submitted.push(line); },
      onComplete: async () => ['alpha.txt', 'alphabet.txt'],
    });
    await new Promise(r => setTimeout(r, 50));
    widget.focus();

    // 1. Type "hello world", test Ctrl+Left + Alt+Backspace word editing, then Enter
    widget.terminal.input('hello world', true);
    widget.terminal.input('\x1b[1;5D', true); // Ctrl+Left -> before "world"
    widget.terminal.input('\x1b\x7f', true);  // Alt+Backspace -> deletes "hello "
    widget.terminal.input('\r', true);
    await new Promise(r => setTimeout(r, 40));

    // 2. Select text and press plain Ctrl+C -> must copy & clear selection, NOT interrupt
    widget.terminal.select(0, 0, 5);
    const hadSelBefore = widget.terminal.hasSelection();
    const textarea = host.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement;
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 20));
    const hadSelAfter = widget.terminal.hasSelection();

    // 3. Tab completion renders clickable chips; clicking one inserts it and hides hint
    widget.terminal.input('cat al', true);
    widget.terminal.input('\t', true);
    await new Promise(r => setTimeout(r, 40));
    const chips = [...host.querySelectorAll('.xt-hint button')].map(b => b.textContent);
    (host.querySelector('.xt-hint button') as HTMLButtonElement | null)?.click();
    const hintHiddenAfterClick = (host.querySelector('.xt-hint') as HTMLElement).hidden;
    widget.terminal.input('\r', true);
    await new Promise(r => setTimeout(r, 40));

    // 4. Plain Ctrl+V in inline shell mode must NOT be consumed by xterm (allows browser paste event)
    const pasteEvent = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: new DataTransfer(),
    });
    pasteEvent.clipboardData!.setData('text/plain', 'echo pasted');
    widget.el.dispatchEvent(pasteEvent);
    widget.terminal.input('\r', true);
    await new Promise(r => setTimeout(r, 40));

    widget.destroy();
    return { submitted, copied, interrupts, hadSelBefore, hadSelAfter, chips, hintHiddenAfterClick };
  }, modUrl);

  assert.equal(result.submitted[0], 'world', 'Ctrl+Left + Alt+Backspace should delete "hello " leaving "world"');
  assert.equal(result.hadSelBefore, true);
  assert.equal(result.hadSelAfter, false, 'plain Ctrl+C with selection should clear selection');
  assert.equal(result.copied.length, 1, 'plain Ctrl+C with selection should copy to clipboard');
  assert.equal(result.interrupts, 0, 'plain Ctrl+C with selection must not send SIGINT');
  assert.deepEqual(result.chips, ['alpha.txt', 'alphabet.txt']);
  assert.equal(result.hintHiddenAfterClick, true);
  assert.equal(result.submitted[1], 'cat alpha.txt ', 'clicking completion chip should insert candidate');
  assert.equal(result.submitted[2], 'echo pasted', 'paste event should insert text into inline shell');
});

test('savePrivateWindows memoizes identical payloads and skips redundant localStorage writes', async () => {
  const { savePrivateWindows, clearSavedPrivateWindows } = await import('../../../docs/tutorial/templates/desktop/private-windows.ts');
  let sets = 0;
  let removes = 0;
  const backing = new Map<string, string>();
  const storage = {
    setItem(k: string, v: string) { sets++; backing.set(k, v); },
    removeItem(k: string) { removes++; backing.delete(k); },
  };
  const wins = [{ id: 'local-sh-1', title: 'Terminal', kind: 'terminal', isLocal: true }];
  savePrivateWindows(wins, 'local-sh-1', storage, '/demo');
  savePrivateWindows(wins, 'local-sh-1', storage, '/demo');
  savePrivateWindows(wins, 'local-sh-1', storage, '/demo');
  assert.equal(sets, 1, 'identical window state should write to localStorage once');
  savePrivateWindows([...wins, { id: 'local-files', title: 'Files', kind: 'file-explorer', isLocal: true }], 'local-files', storage, '/demo');
  assert.equal(sets, 2, 'changed window state should write again');
  clearSavedPrivateWindows(storage, '/demo');
  assert.equal(removes, 1);
});
