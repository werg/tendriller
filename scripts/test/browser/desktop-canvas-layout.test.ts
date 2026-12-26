import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { chromium, expect } from '@playwright/test';
import { build } from '../../lib/esbuild.ts';

interface TaskbarWindow extends Window {
  draw: (reconnecting: boolean) => void;
  choice?: string;
  created?: boolean;
}

interface MenuItem {
  id: string;
  text: string;
  shortcut?: { label: string; aria: string };
  run: () => void;
}

interface MenuWindow extends Window {
  ran: string[];
  applies: boolean;
  offShare: (() => void) | null;
  addShare: () => void;
  refresh: () => void;
}

interface NanoPromptView {
  rendered: () => void;
  input: (key: string) => void;
  reset: () => void;
}

interface NanoWindow extends Window {
  ExitChoice: {
    nanoExit: (host: Element | null, terminal: unknown, send: (key: string) => void) => NanoPromptView;
  };
  sent: string[];
  promptView: NanoPromptView;
  frame: (prompt: string, yes: string, no: string) => void;
}

interface FilesWindow extends Window {
  Files: {
    createFileExplorer: (host: Element | null, options: unknown) => { openPath: (path: string) => void };
  };
  writes: [string, number][];
  stats: number;
  release: () => void;
  files: { openPath: (path: string) => void };
  axe?: {
    run: (
      root: Element | null,
      options: { runOnly: { type: string; values: string[] } },
    ) => Promise<{ violations: { id: string; nodes: { target: string[] }[] }[] }>;
  };
}

interface GameWindow extends Window {
  Game: {
    simulations: { id: string }[];
    keyControls: (canvas: HTMLCanvasElement, app: { id: string }, notify: () => void) => {
      sample: () => number[];
      setTouch: (state: { stick: [number, number]; held: unknown[] }) => void;
      close: () => void;
    };
  };
  canvas: HTMLCanvasElement;
  controls: {
    sample: () => number[];
    setTouch: (state: { stick: [number, number]; held: unknown[] }) => void;
    close: () => void;
  };
}

test('phone taskbar keeps its one row (no scope switch: each window has its own) clear of chat and the status buttons reachable', async t => {
  const html = await readFile(new URL('../../../docs/tutorial/templates/desktop/index.html', import.meta.url), 'utf8');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });
  await page.setContent(html.replace(/<script[^>]*><\/script>/g, ''));
  await page.evaluate(() => {
    document.documentElement.style.setProperty('--ds-font', 'system-ui');
    document.documentElement.style.setProperty('--tendril-utility-width', '146px');
    document.querySelector<HTMLElement>('#sb-refused')!.hidden = false;
    // The session chip (people, invite, connection), the agent chip and the trust shield share the bar
    document.querySelector<HTMLElement>('#sb-agent')!.hidden = false;
    document.querySelector<HTMLElement>('#sb-session')!.dataset.net = 'warn';
    document.querySelector('#sb-settings')!.insertAdjacentHTML('beforebegin',
      '<button class="os-btn ghost sm" id="sb-browser-work" aria-label="Verified locally"><svg viewBox="0 0 24 24"><path d="M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3z"/></svg></button>');
    document.querySelector('#window-tabs')!.innerHTML = '<button class="wtab"><span class="app-icon"></span><span>Terminal</span></button>';
    document.body.insertAdjacentHTML('beforeend',
      '<div id="chat" style="position:fixed;bottom:12px;right:12px;width:var(--tendril-utility-width);height:54px;z-index:2147483647"></div>');
  });
  for (const width of [390, 320, 360, 430, 520, 600]) {
    await page.setViewportSize({ width, height: 844 });
    const covered = await page.evaluate(() => {
      const chat = document.querySelector('#chat')!.getBoundingClientRect();
      return ['#dock-toggle', '#window-tabs .wtab',
        '#sb-browser-work', '#sb-refused', '#sb-session', '#sb-agent', '#sb-settings'].filter(selector => {
        const el = document.querySelector(selector)!;
        const r = el.getBoundingClientRect();
        return r.left < 0 || r.right > innerWidth || r.width < 24 || r.height < 24 ||
          (r.bottom > chat.top && r.right > chat.left) ||
          !el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      });
    });
    assert.deepEqual(covered, [], width + 'px');
  }
});

test('revealing terminal history never takes rows away from the foreground job', async t => {
  const html = await readFile(new URL('../../../docs/tutorial/templates/desktop/index.html', import.meta.url), 'utf8');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(html.match(/<style>[\s\S]*?<\/style>/)![0] + `
    <section class="wm-window" data-win-kind="terminal">
      <div style="display:flex;flex-direction:column;height:554px;width:650px">
        <div id="tty" style="flex:1"></div>
        <div class="scrubber-bar" hidden><span></span><input type="range"><button>Back to Live</button></div>
      </div>
    </section>`);
  const bar = page.locator('.scrubber-bar');
  assert.equal(await bar.isVisible(), false);
  const height = (): Promise<number> => page.locator('#tty').evaluate(el => el.clientHeight);
  const before = await height();
  await bar.evaluate((el: HTMLElement) => {
    el.querySelector('button')!.hidden = true;
    el.querySelector('span')!.textContent = 'Live · Step 2';
    el.hidden = false;
  });
  assert.equal(await bar.isVisible(), true);
  assert.ok(before > 0);
  assert.equal(await height(), before, 'a resize caused by showing history can hide the Nano save prompt');
});

test('reconnecting and live taskbars use identical buttons and resolve the selected terminal', async t => {
  const dir = new URL('../../../docs/tutorial/templates/desktop/', import.meta.url);
  const html = await readFile(new URL('index.html', dir), 'utf8');
  // The taskbar module with its imports (icons, a11y and what they import), as one ES module
  const { outputFiles } = await build({
    bundle: true,
    write: false,
    format: 'esm',
    entryPoints: [fileURLToPath(new URL('task-stacks.mjs', dir))],
  });
  const tasks = 'data:text/javascript;base64,' + Buffer.from(outputFiles[0].text).toString('base64');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(html.replace(/<script[^>]*><\/script>/g, ''));
  await page.evaluate(async url => {
    const { renderTasks } = await import(url) as {
      renderTasks: (host: Element | null, windows: unknown[], options: unknown) => void;
    };
    const w = window as unknown as TaskbarWindow;
    const windows: { id: string; kind: string; title: string; appName?: string }[] =
      Array.from({ length: 13 }, (_, i) => ({ id: 'term' + i, kind: 'terminal', title: 'Terminal' }));
    windows.splice(4, 0, { id: 'play', kind: 'gui', appName: 'freedoom', title: 'Freedoom' });
    w.draw = reconnecting => renderTasks(document.querySelector('#window-tabs'), windows, {
      reconnecting,
      focused: w.choice,
      visibleIds: new Set(),
      minimized: new Set(),
      running: () => false,
      bindDrag: (el: HTMLElement) => { el.draggable = true; },
      select: (id: string) => { w.choice = id; },
      sharedScope: () => true,
      createTerminal: (shared: boolean) => { w.created = shared; },
    });
    w.draw(true);
  }, tasks);
  const tabs = page.locator('#window-tabs .wtab');
  const shape = () => tabs.evaluateAll(items => items.map(item => {
    const el = item as HTMLElement;
    const icon = el.querySelector<HTMLElement>('.app-icon');
    return [el.textContent, icon?.dataset.icon, el.offsetWidth] as const;
  }));
  const before = await shape();
  assert.equal(before.length, 2);
  assert.equal(before[0][0], '13Terminal');
  // One button per app: the running Terminal is its pin (task-stacks.mjs), idle pins stay icons
  assert.equal(await page.locator('#window-tabs .wtab .app-icon').count(), 2);
  assert.equal(await tabs.first().getAttribute('data-launch'), 'open-local-shell');
  await tabs.first().click();
  assert.equal(await page.locator('[data-new-terminal]').count(), 0);
  await page.locator('#window-stack [data-tab-win-id=term8]').click();
  assert.equal(await page.evaluate(() => (window as unknown as TaskbarWindow).choice), 'term8');
  await page.evaluate(() => (window as unknown as TaskbarWindow).draw(false));
  assert.deepEqual(await shape(), before);
  assert.equal(await tabs.first().getAttribute('data-tab-win-id'), 'term8');
  await tabs.first().click();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#window-stack').isVisible(), false);
  assert.equal(await page.evaluate(() => (window as unknown as TaskbarWindow).created), undefined);
  await page.locator('.tb-pinned [data-launch=open-local-shell]').click();
  await page.locator('[data-new-terminal]').click();
  assert.equal(await page.evaluate(() => (window as unknown as TaskbarWindow).created), true);
  // In a Shared VM the terminal stack also opens a private terminal: scope is chosen per window
  await page.locator('.tb-pinned [data-launch=open-local-shell]').click();
  await expect(page.locator('[data-new-private-terminal]')).toHaveText('+ New private terminal');
  await page.locator('[data-new-private-terminal]').click();
  assert.equal(await page.evaluate(() => (window as unknown as TaskbarWindow).created), false);
});

test('a window\'s ⋯ menu shows once an item applies, runs items from the keyboard and returns focus', async t => {
  const dir = new URL('../../../docs/tutorial/templates/desktop/', import.meta.url);
  const moduleUrl = (source: string): string => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
  const design = moduleUrl(await readFile(new URL('desktop-design.mjs', dir), 'utf8'));
  const menu = moduleUrl((await readFile(new URL('window-menu.mjs', dir), 'utf8')).replace('./desktop-design.mjs', design));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<div id="bar"></div>');
  await page.evaluate(async url => {
    const m = await import(url) as {
      addWindowMenuItem: (provider: (win: { id: string }) => MenuItem | null) => () => void;
      refreshWindowMenus: () => void;
      windowMenuButton: (win: { id: string }) => HTMLElement;
    };
    const w = window as unknown as MenuWindow;
    w.ran = [];
    w.applies = false;
    m.addWindowMenuItem(win => win.id === 'a' ? { id: 'history', text: 'History', run: () => w.ran.push('history') } : null);
    m.addWindowMenuItem(win => win.id === 'a' && w.applies
      ? {
        id: 'undo-edit',
        text: 'Undo my edit',
        shortcut: { label: 'Ctrl+Z', aria: 'Control+Z Meta+Z' },
        run: () => w.ran.push('undo'),
      }
      : null);
    w.offShare = null;
    w.addShare = () => {
      w.offShare = m.addWindowMenuItem(win => win.id === 'b' ? { id: 'share-copy', text: 'Share a copy', run: () => w.ran.push('share') } : null);
    };
    w.refresh = m.refreshWindowMenus;
    for (const id of ['a', 'b']) {
      const b = m.windowMenuButton({ id });
      b.id = 'menu-' + id;
      document.querySelector('#bar')!.append(b);
    }
  }, menu);
  // A window with no item has no ⋯ until one applies to it, and loses it when that item goes
  assert.equal(await page.locator('#menu-a').isVisible(), true);
  assert.equal(await page.locator('#menu-b').isVisible(), false);
  await page.evaluate(() => (window as unknown as MenuWindow).addShare());
  assert.equal(await page.locator('#menu-b').isVisible(), true);
  await page.evaluate(() => (window as unknown as MenuWindow).offShare!());
  assert.equal(await page.locator('#menu-b').isVisible(), false);
  // The items are read when the menu opens: Undo my edit appears once it applies, with its shortcut
  await page.locator('#menu-a').click();
  await expect(page.locator('.wm-menu [role=menuitem]')).toHaveText(['History']);
  await page.keyboard.press('Escape');
  await expect(page.locator('.wm-menu')).toHaveCount(0);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'menu-a');
  await page.evaluate(() => { (window as unknown as MenuWindow).applies = true; });
  await page.locator('#menu-a').click();
  await expect(page.locator('.wm-menu [role=menuitem]')).toHaveText(['History', 'Undo my editCtrl+Z']);
  await expect(page.locator('.wm-menu [data-item="undo-edit"]')).toHaveAttribute('aria-keyshortcuts', 'Control+Z Meta+Z');
  assert.equal(await page.locator('#menu-a').getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page.locator('.wm-menu')).toHaveCount(0);
  assert.deepEqual(await page.evaluate(() => (window as unknown as MenuWindow).ran), ['undo']);
  assert.equal(await page.locator('#menu-a').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'menu-a');
});

test('Nano can cancel a local question before a worker reply and never answers an unrelated prompt', async t => {
  const { outputFiles } = await build({
    bundle: true,
    write: false,
    globalName: 'ExitChoice',
    entryPoints: [fileURLToPath(new URL('../../../docs/tutorial/templates/desktop/nano-exit.mjs', import.meta.url))],
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<main></main>');
  await page.addScriptTag({ content: outputFiles[0].text });
  await page.evaluate(() => {
    const w = window as unknown as NanoWindow;
    const lines = ['GNU nano 9.3  a.txt', 'hello', '', '', '[ New File ]', '^G Help', '^X Exit'];
    const host = document.querySelector('main');
    const terminal = {
      rows: 7,
      focus() {},
      write(_: string, callback: () => void) { callback(); },
      buffer: { active: { cursorY: 1, baseY: 0, getLine: (i: number) => ({ translateToString: () => lines[i] }) } },
    };
    w.sent = [];
    w.promptView = w.ExitChoice.nanoExit(host, terminal, key => w.sent.push(key));
    w.frame = (prompt, yes, no) => {
      lines.splice(4, 3, prompt, yes, no);
      w.promptView.rendered();
    };
    w.promptView.input('hello');
    w.promptView.input('\x18');
  });
  const panel = page.locator('.nano-exit');
  assert.equal(await panel.isVisible(), true);
  await page.getByText('^C · Cancel').click();
  assert.equal(await panel.isVisible(), false);
  assert.deepEqual(await page.evaluate(() => (window as unknown as NanoWindow).sent), []);
  await page.evaluate(() => (window as unknown as NanoWindow).promptView.input('\x18'));
  await page.getByText('Y · Yes').click();
  assert.deepEqual(await page.evaluate(() => (window as unknown as NanoWindow).sent), []);
  assert.match(await panel.innerText(), /Write to File: a\.txt/u);
  await page.evaluate(() => (window as unknown as NanoWindow).promptView.input('\x03'));
  assert.deepEqual(await page.evaluate(() => (window as unknown as NanoWindow).sent), []);
  await page.evaluate(() => {
    const w = window as unknown as NanoWindow;
    w.promptView.input('\x18');
    w.promptView.input('y');
    w.promptView.input('\r');
  });
  await page.evaluate(() => (window as unknown as NanoWindow).frame('Search:', 'Y Yes', 'N No'));
  assert.equal(await panel.isVisible(), false);
  assert.deepEqual(await page.evaluate(() => (window as unknown as NanoWindow).sent), ['\x18']);
  await page.evaluate(() => {
    const w = window as unknown as NanoWindow;
    w.promptView.reset();
    w.frame('Save modified buffer?', 'Y Yes', 'N No');
  });
  assert.deepEqual(await page.evaluate(() => (window as unknown as NanoWindow).sent), ['\x18']);
  await page.evaluate(() => {
    const w = window as unknown as NanoWindow;
    w.frame('', '^G Help', '^X Exit');
    w.promptView.input('x');
    w.promptView.input('\x18');
    w.promptView.input('n');
    w.frame('Save modified buffer?', 'Y Yes', 'N No');
    w.frame('Save modified buffer?', 'Y Yes', 'N No');
  });
  assert.deepEqual(await page.evaluate(() => (window as unknown as NanoWindow).sent), ['\x18', '\x18', 'n']);
  for (const name of ['other.txt', 'a.txt']) {
    await page.evaluate(n => {
      const w = window as unknown as NanoWindow;
      w.sent.length = 0;
      w.frame('', '^G Help', '^X Exit');
      for (const key of ['x', '\x18', 'y', '\r']) w.promptView.input(key);
      w.frame('Save modified buffer?', 'Y Yes', 'N No');
      w.frame('Write to File: ' + n, '^G Help', '^C Cancel');
    }, name);
    assert.deepEqual(await page.evaluate(() => (window as unknown as NanoWindow).sent), name === 'a.txt' ? ['\x18', 'y', '\r'] : ['\x18', 'y']);
    assert.equal(await panel.isVisible(), false);
  }
});

// The list beside the open file, as in a window: only then Files opens a file by itself
const FILES_PAGE = '<style>.fe-left{width:240px}</style><main></main>';

test('Files opens text from one snapshot and queues only the last requested save behind a slow write', async t => {
  const { outputFiles } = await build({
    bundle: true,
    write: false,
    globalName: 'Files',
    alias: Object.fromEntries(['code-editor', 'interaction'].map(name => ['@tendriller/kit/helpers/' + name,
      fileURLToPath(new URL('../../../docs/tutorial/shared/helpers/' + name + '.mjs', import.meta.url))])),
    entryPoints: [fileURLToPath(new URL('../../../docs/tutorial/templates/desktop/workspace-apps.mjs', import.meta.url))],
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const refused of [false, true]) {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    await page.setContent(FILES_PAGE);
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.evaluate(isRefused => {
      const w = window as unknown as FilesWindow;
      w.writes = [];
      w.stats = 0;
      const file = {
        readSnapshot: async () => ({ text: '', expectedVersion: 1 }),
        stat: async () => { w.stats++; return { version: w.writes.length + 1, opId: String(w.writes.length) }; },
        async writeText(text: string, guard: { expectedVersion: number }) {
          w.writes.push([text, guard.expectedVersion]);
          if (w.writes.length === 1) await new Promise<void>(resolve => { w.release = resolve; });
          if (isRefused) throw Error('vfs:stale_read');
          return { version: w.writes.length + 1, opId: String(w.writes.length) };
        },
      };
      w.Files.createFileExplorer(document.querySelector('main'), {
        os: {
          file: () => file,
          tree: () => ({ walk: async () => [{ path: '/shared/notes.txt', kind: 'file', name: 'notes.txt' }] }),
        },
      });
    }, refused);
    await page.locator('.cm-content').click();
    for (const c of 'abc') {
      await page.keyboard.type(c);
      await page.keyboard.press('Control+s');
    }
    assert.deepEqual(await page.evaluate(() => (window as unknown as FilesWindow).writes), [['a', 1]]);
    await page.evaluate(() => (window as unknown as FilesWindow).release());
    await page.locator('.fe-file-sub', { hasText: refused ? 'Save failed' : 'Saved' }).waitFor();
    assert.deepEqual(await page.evaluate(() => (window as unknown as FilesWindow).writes), refused ? [['a', 1]] : [['a', 1], ['abc', 2]]);
    assert.equal(await page.evaluate(() => (window as unknown as FilesWindow).stats), refused ? 0 : 2);
    assert.equal(await page.locator('.cm-content').innerText(), 'abc');
    await page.close();
  }
});

test('Files shows a folder whose path it is asked to open, and still opens a file', async t => {
  const { outputFiles } = await build({
    bundle: true,
    write: false,
    globalName: 'Files',
    alias: Object.fromEntries(['code-editor', 'interaction'].map(name => ['@tendriller/kit/helpers/' + name,
      fileURLToPath(new URL('../../../docs/tutorial/shared/helpers/' + name + '.mjs', import.meta.url))])),
    entryPoints: [fileURLToPath(new URL('../../../docs/tutorial/templates/desktop/workspace-apps.mjs', import.meta.url))],
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  await page.setContent(FILES_PAGE);
  await page.addScriptTag({ content: outputFiles[0].text });
  await page.evaluate(() => {
    const w = window as unknown as FilesWindow;
    const file = (path: string) => ({
      readSnapshot: async () => {
        if (!path.endsWith('.txt')) throw Error('vfs:unreadable_file:' + path);
        return { text: 'in ' + path, expectedVersion: 1 };
      },
      stat: async () => ({ version: 1, opId: '1' }),
    });
    w.files = w.Files.createFileExplorer(document.querySelector('main'), {
      os: {
        file,
        tree: () => ({
          walk: async () => [
            { path: '/shared', kind: 'dir', name: 'shared' },
            { path: '/shared/chaos', kind: 'dir', name: 'chaos' },
            { path: '/shared/chaos/a.txt', kind: 'file', name: 'a.txt' },
            { path: '/shared/notes.txt', kind: 'file', name: 'notes.txt' },
          ],
        }),
      },
    });
  });
  await page.locator('.cm-content', { hasText: 'in /shared/notes.txt' }).waitFor();
  await page.evaluate(() => (window as unknown as FilesWindow).files.openPath('/mnt/shared/chaos'));
  assert.equal(await page.locator('[data-fe-path="/shared/chaos"]').getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('.fe-file-sub', { hasText: 'Open failed' }).count(), 0);
  await page.evaluate(() => (window as unknown as FilesWindow).files.openPath('/shared/chaos/a.txt'));
  await page.locator('.cm-content', { hasText: 'in /shared/chaos/a.txt' }).waitFor();
});

test('Files has a valid tree when loading, empty and full, and names its editor', async t => {
  const { outputFiles } = await build({
    bundle: true,
    write: false,
    globalName: 'Files',
    alias: Object.fromEntries(['code-editor', 'interaction'].map(name => ['@tendriller/kit/helpers/' + name,
      fileURLToPath(new URL('../../../docs/tutorial/shared/helpers/' + name + '.mjs', import.meta.url))])),
    entryPoints: [fileURLToPath(new URL('../../../docs/tutorial/templates/desktop/workspace-apps.mjs', import.meta.url))],
  });
  const axe = await readFile(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  await page.setContent(FILES_PAGE);
  await page.addScriptTag({ content: outputFiles[0].text });
  await page.addScriptTag({ content: axe });
  const findings = (): Promise<string[]> => page.evaluate(async () =>
    (await (window as unknown as FilesWindow).axe!.run(document.querySelector('main'), {
      runOnly: {
        type: 'rule',
        values: ['aria-required-children', 'aria-required-parent', 'aria-allowed-attr', 'aria-allowed-role',
          'aria-prohibited-attr', 'aria-input-field-name', 'scrollable-region-focusable'],
      },
    })).violations.map(v => v.id + ' ' + v.nodes.map(n => n.target.join(' ')).join(', ')));
  const open = (entries: { path: string; kind: string; name: string }[] | null) => page.evaluate(items => {
    (window as unknown as FilesWindow).Files.createFileExplorer(document.querySelector('main'), {
      os: {
        file: () => ({ readSnapshot: async () => ({ text: 'line\n'.repeat(100), expectedVersion: 1 }) }),
        tree: () => ({ walk: () => items ? Promise.resolve(items) : new Promise(() => {}) }),
      },
    });
  }, entries);
  await open(null);
  assert.equal(await page.getByRole('tree').count(), 0, 'loading');
  assert.deepEqual(await findings(), []);
  await open([]);
  await page.locator('.fe-empty-tree').waitFor();
  assert.equal(await page.getByRole('tree').count(), 0, 'empty');
  assert.deepEqual(await findings(), []);
  await open([{ path: '/shared', kind: 'dir', name: 'shared' }, { path: '/shared/notes.txt', kind: 'file', name: 'notes.txt' }]);
  await page.getByRole('textbox', { name: 'Edit /shared/notes.txt' }).waitFor();
  assert.equal(await page.locator('.cm-content').getAttribute('tabindex'), '0');
  assert.equal(await page.getByRole('tree', { name: 'Files' }).getByRole('treeitem').count(), 2);
  assert.equal(await page.getByRole('treeitem', { name: /notes\.txt/u, selected: true }).getAttribute('aria-level'), '2');
  // One Tab stop; the arrow keys move, and a folder that opens or closes keeps the focus
  const row = (name: RegExp) => page.getByRole('treeitem', { name });
  await row(/shared/u).focus();
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.getByRole('treeitem').count(), 1, 'Left closes the folder');
  assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.fePath), '/shared', 'which keeps the focus');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.fePath), '/shared/notes.txt', 'Right opens it, then goes in');
  assert.equal(await page.locator('.fe-node[tabindex="0"]').count(), 1, 'one Tab stop');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.fePath), '/shared', 'Left goes to its folder');
  await page.addStyleTag({ content: '.cm-scroller{height:100px;overflow:auto}' });
  assert.deepEqual(await findings(), []);
});

test('Freedoom accepts short movement taps only when playing and releases controls on blur', async t => {
  const desktop = new URL('../../../docs/tutorial/templates/desktop/', import.meta.url);
  const helpers = new URL('../../shared/helpers/', desktop);
  const { outputFiles } = await build({
    bundle: true,
    write: false,
    format: 'esm',
    stdin: {
      resolveDir: fileURLToPath(desktop),
      contents: "import {keyControls} from './simulation-view.mjs'; import {simulations} from './simulation-catalog.mjs'; window.Game={keyControls,simulations};",
    },
    plugins: [{
      name: 'kit',
      setup(b) {
        b.onResolve({ filter: /^@tendriller\/kit\/helpers\// }, args => ({ path: fileURLToPath(new URL(args.path.split('/').pop() + '.mjs', helpers)) }));
      },
    }],
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<canvas tabindex="0" data-input="off"></canvas><button>Other window</button>');
  await page.addScriptTag({ type: 'module', content: outputFiles[0].text });
  await page.evaluate(() => {
    const w = window as unknown as GameWindow;
    w.canvas = document.querySelector('canvas')!;
    const app = w.Game.simulations.find(item => item.id === 'freedoom')!;
    w.controls = w.Game.keyControls(w.canvas, app, () => {});
    w.canvas.focus();
  });
  const sample = () => page.evaluate(() => (window as unknown as GameWindow).controls.sample().slice(0, 3));
  await page.keyboard.press('w');
  await page.evaluate(() => { (window as unknown as GameWindow).canvas.dataset.input = 'on'; });
  assert.deepEqual(await sample(), [0, 0, 0], 'spectator taps must not replay on taking a seat');
  await page.keyboard.press('w');
  assert.deepEqual(await sample(), [25, 0, 0]);
  assert.deepEqual(await sample(), [0, 0, 0]);
  await page.keyboard.press('Control+a');
  assert.deepEqual(await sample(), [0, 0, 0], 'browser shortcuts must not move the player');
  await page.keyboard.down('d');
  assert.deepEqual(await sample(), [0, 24, 0]);
  await page.getByText('Other window').focus();
  assert.deepEqual(await sample(), [0, 0, 0]);
  await page.keyboard.up('d');
  await page.evaluate(() => {
    (window as unknown as GameWindow).controls.setTouch({ stick: [0, -1], held: [] });
    window.dispatchEvent(new Event('blur'));
  });
  assert.deepEqual(await sample(), [0, 0, 0]);
  await page.evaluate(() => (window as unknown as GameWindow).controls.close());
});
