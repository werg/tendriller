// DESKTOP_A11Y, second half: axe-core (pinned dev dependency) over the Desktop with a Terminal,
// Life, Chess, the Notebook and the puzzles open, in the dark and light themes, including inside
// the app frames; then the chrome at 200% zoom and in forced colours, where every visible control
// must be on screen and not covered by another. Wired into desktop-wm-e2e.test.ts after checkA11y.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { expect, type Frame, type Page } from '@playwright/test';

const require = createRequire(import.meta.url);
const AXE = await readFile(require.resolve('axe-core/axe.min.js'), 'utf8');

type AxeTarget = Page | Frame;

interface AxeCheck {
  id: string;
  data?: {
    fgColor?: string;
    bgColor?: string;
    contrastRatio?: number | string;
    expectedContrastRatio?: number | string;
  };
}

interface AxeNodeResult {
  target: string[];
  impact?: string | null;
  html: string;
  checks: AxeCheck[];
}

interface AxeViolation {
  id: string;
  impact?: string | null;
  help: string;
  nodes: AxeNodeResult[];
}

export interface AxeFinding extends AxeNodeResult {
  where: string;
  rule: string;
  impact?: string | null;
  help: string;
}

export interface LayoutProblem {
  problem: string;
  control: string;
  rect?: number[];
  by?: string;
  label?: string;
}

interface AxeWindow extends Window {
  axe?: {
    run: (
      doc: Document,
      options: {
        resultTypes: string[];
        iframes: boolean;
        runOnly: { type: string; values: string[] };
      },
    ) => Promise<{
      violations: {
        id: string;
        impact?: string | null;
        help: string;
        nodes: {
          target: unknown[];
          impact?: string | null;
          html: string;
          any: AxeCheck[];
          all: AxeCheck[];
          none: AxeCheck[];
        }[];
      }[];
    }>;
  };
}

interface AuditOptions {
  launch: (page: Page, selector: string) => Promise<void>;
}

/**
 * Waits for `target` (a page or frame) to stop moving: the animations and transitions that end (a window
 * opening or closing, a theme change) finish, up to 5 s, and two frames are painted. axe works a text
 * colour out through every layer above it, and a window still fading is partly transparent, so a check
 * taken then reads a contrast nobody sees. Animations that never end (a spinner) are left running.
 * Returns what it waited for and how many ending animations were still running when it gave up.
 */
export const settle = (target: AxeTarget): Promise<{ waited: string[]; left: number }> => target.evaluate(async () => {
  const ending = (): Animation[] =>
    document.getAnimations().filter(animation => (animation.playState === 'running' || animation.pending) &&
      Number.isFinite(animation.effect?.getComputedTiming().endTime));
  const name = (animation: Animation): string => {
    const effect = animation.effect as KeyframeEffect | null;
    const element = effect?.target as (Element & { className?: unknown }) | null;
    const rawCls = element?.className;
    const cls = typeof rawCls === 'string' ? rawCls : (rawCls as { baseVal?: string } | undefined)?.baseVal ?? '';
    const anim = animation as Animation & { animationName?: string; transitionProperty?: string };
    return `${anim.animationName ?? `transition ${anim.transitionProperty}`} on ${cls || element?.tagName}`;
  };
  const waited = new Set<string>();
  const deadline = performance.now() + 5000;
  for (let left = ending(); left.length && performance.now() < deadline; left = ending()) {
    left.forEach(animation => waited.add(name(animation)));
    await Promise.race([
      Promise.allSettled(left.map(animation => animation.finished)),
      new Promise(resolve => setTimeout(resolve, 250)),
    ]);
  }
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  return { waited: [...waited], left: ending().length };
});

/** What axe measured for a contrast finding, so a failing run says which colours it read: " · #9ea298 on #17251f = 6.13:1, needs 4.5". */
export function contrastNote(finding: Pick<AxeFinding, 'checks'>): string {
  const data = finding.checks?.find(check => check.id === 'color-contrast')?.data;
  if (!data) return '';
  return ` · ${data.fgColor} on ${data.bgColor} = ${Number(data.contrastRatio).toFixed(2)}:1, needs ${data.expectedContrastRatio}`;
}

/** Run axe in `target` (a page or frame) once it has stopped moving; returns the serious/critical findings. */
export async function axeFindings(target: AxeTarget, name: string): Promise<AxeFinding[]> {
  const { waited, left } = await settle(target);
  if (waited.length) console.log('DESKTOP_A11Y settled', name, 'after', waited.join(', '), left ? `(${left} still running)` : '');
  if (!await target.evaluate(() => typeof (window as AxeWindow).axe === 'object').catch(() => false)) {
    // Inline scripts are allowed in the app frames; the top page takes the source by evaluation
    await target.addScriptTag({ content: AXE }).catch(() => {});
    if (!await target.evaluate(() => typeof (window as AxeWindow).axe === 'object').catch(() => false)) {
      await target.evaluate(AXE);
    }
  }
  const result = await target.evaluate(async (): Promise<AxeViolation[]> => {
    const axe = (window as AxeWindow).axe!;
    const r = await axe.run(document, {
      resultTypes: ['violations'],
      iframes: false,
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] },
    });
    return r.violations.map(v => ({
      id: v.id,
      impact: v.impact,
      help: v.help,
      nodes: v.nodes.map(n => ({
        target: n.target.map(String),
        impact: n.impact,
        html: n.html.slice(0, 160),
        checks: [...n.any, ...n.all, ...n.none].map(c => ({ id: c.id, data: c.data })),
      })),
    }));
  });
  const all: AxeFinding[] = result.flatMap(v =>
    v.nodes.map(node => ({ where: name, rule: v.id, impact: node.impact ?? v.impact, help: v.help, ...node })));
  for (const f of all) {
    console.log('DESKTOP_A11Y axe', f.impact, f.where, f.rule, f.target.join(' '), '·', f.help + contrastNote(f));
  }
  return all.filter(f => (f.impact === 'serious' || f.impact === 'critical'));
}

/** Visible controls of the chrome that are off screen, covered at their centre by something else, cut off, or whose icon has no size. */
export const layoutProblems = (page: Page): Promise<LayoutProblem[]> => page.evaluate((): LayoutProblem[] => {
  const controls = document.querySelectorAll('#computer-chassis :is(button, a[href], input, select, textarea, [role=button], [role=tab], [role=separator][tabindex])');
  const out: LayoutProblem[] = [];
  const name = (el: Element): string =>
    (el.getAttribute('aria-label') || el.textContent || el.id || el.getAttribute('class') || el.tagName).trim().slice(0, 40);
  for (const el of controls) {
    if (el.closest('[inert], iframe, .os-sr-only, .os-skip, [hidden]')) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || getComputedStyle(el).visibility === 'hidden') continue;
    // Inside something that scrolls, being outside the scrollport is fine: it can be scrolled to
    let scroller = el.parentElement;
    while (scroller && !/(auto|scroll)/u.test(getComputedStyle(scroller).overflowX + getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement;
    }
    const box = scroller ? scroller.getBoundingClientRect() : { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    const x = Math.min(Math.max(r.left + r.width / 2, box.left + 1), box.right - 1);
    const y = Math.min(Math.max(r.top + r.height / 2, box.top + 1), box.bottom - 1);
    if (!scroller && (r.right > innerWidth + 1 || r.bottom > innerHeight + 1 || r.left < -1 || r.top < -1)) {
      out.push({ problem: 'off screen', control: name(el), rect: [r.left, r.top, r.right, r.bottom].map(Math.round) });
      continue;
    }
    if (scroller && (r.right < box.left || r.left > box.right || r.bottom < box.top || r.top > box.bottom)) continue;
    // At the middle of what its scroller shows of it
    const hit = document.elementFromPoint(x, y);
    if (hit && !el.contains(hit) && !hit.contains(el) && !hit.closest('dialog[open], [popover]:popover-open, .os-toast, #sidebar.dock-open')) {
      out.push({ problem: 'covered', control: name(el), by: name(hit) });
    }
    // An icon is a masked ::before; inline, it has no size and the control is blank
    const icon = getComputedStyle(el, '::before');
    if (icon.maskImage !== 'none' && icon.content !== 'none' && icon.display === 'inline') {
      out.push({ problem: 'blank', control: name(el) });
    }
    // Text cut off without an ellipsis
    const style = getComputedStyle(el);
    if (el.scrollWidth > el.clientWidth + 2 && style.overflowX === 'hidden' && style.textOverflow !== 'ellipsis' && !el.querySelector('input, textarea')) {
      out.push({ problem: 'clipped', control: name(el) });
    }
  }
  return out;
});

async function theme(page: Page, value: string): Promise<void> {
  await page.locator('#sb-settings').click();
  // It opens on the tab it was left on
  await page.locator('#tab-customize').click();
  await page.getByRole('radio', { name: value }).check();
  await page.keyboard.press('Escape');
  await expect(page.locator('html')).toHaveAttribute('data-theme', value.toLowerCase());
}

const frameOf = async (page: Page, title: string): Promise<Frame> => {
  const handle = await page.locator(`iframe[title="${title}"]:not([inert])`).first().elementHandle({ timeout: 90_000 });
  const frame = await handle?.contentFrame();
  if (!frame) throw new Error(`Missing iframe contentFrame for ${title}`);
  return frame;
};

export async function auditA11y(a: Page, { launch }: AuditOptions): Promise<void> {
  const findings: AxeFinding[] = [];
  const top = async (label: string): Promise<void> => {
    findings.push(...await axeFindings(a, `desktop (${label})`));
  };

  // A Terminal and Life side by side
  await launch(a, '#open-local-shell');
  await a.locator('.wm-window[data-win-kind="terminal"] .cterm-screen').first().waitFor({ timeout: 60_000 });
  await launch(a, '#open-life');
  await a.locator('.wm-window[data-app-name="life"] .sim-view').first().waitFor({ timeout: 60_000 });
  await expect(a.locator('.wm-window[data-app-name="life"] canvas.sim-live').first()).toHaveAttribute('aria-describedby', /\S/u, { timeout: 15_000 });
  await top('terminal and Life');

  // Chess, the Notebook and a puzzle (Fifteen, from the Puzzles picker), with axe inside their frames too
  for (const [button, title] of [['#open-chess', 'Chess'], ['#open-notebook', 'Notebook'], ['#open-puzzles', 'Fifteen']] as const) {
    await launch(a, button);
    if (button === '#open-puzzles') await a.locator('button[data-puzzle="fifteen"]').first().click();
    const frame = await frameOf(a, title);
    await frame.waitForLoadState('load');
    // The bridge has labelled the document and the Desktop has named the frame
    await expect.poll(() => frame.evaluate(() => document.documentElement.lang), { timeout: 30_000 }).not.toBe('');
    await expect(a.locator(`iframe[title="${title}"]:not([inert])`).first()).toHaveAttribute('aria-label', /\S/u, { timeout: 30_000 });
    findings.push(...await axeFindings(frame, title));
    await top(title);
  }

  // Both themes for the chrome
  for (const value of ['Light', 'Dark']) {
    await theme(a, value);
    await top(`${value.toLowerCase()} theme`);
  }

  // 200% zoom (half the CSS viewport) and forced colours: nothing off screen or covered
  const layout: LayoutProblem[] = [];
  const size = a.viewportSize()!;
  const modes: [string, { width: number; height: number }, 'none' | 'active'][] = [
    ['normal', size, 'none'],
    ['zoom-200', { width: Math.round(size.width / 2), height: Math.round(size.height / 2) }, 'none'],
    ['forced-colors', size, 'active'],
    ['forced-colors-zoom-200', { width: Math.round(size.width / 2), height: Math.round(size.height / 2) }, 'active'],
  ];
  for (const [label, viewport, forcedColors] of modes) {
    await a.setViewportSize(viewport);
    await a.emulateMedia({ forcedColors });
    await a.waitForTimeout(400);
    const problems = await layoutProblems(a);
    for (const p of problems) console.log('DESKTOP_A11Y layout', label, JSON.stringify(p));
    layout.push(...problems.map(p => ({ label, ...p })));
    if (label === 'zoom-200') {
      // More windows than the taskbar holds: a mouse wheel alone reaches the last one
      const strip = a.locator('#window-tabs');
      const last = strip.locator('.wtab').last();
      await expect(last).not.toBeInViewport({ ratio: 1 });
      await strip.hover();
      await a.mouse.wheel(0, 2000);
      await expect(last).toBeInViewport({ ratio: 0.99 });
    }
    // The shortcut help and Settings at this size
    await a.keyboard.press('Alt+Shift+Slash');
    await expect(a.locator('dialog.os-dialog[open]')).toBeVisible();
    await a.keyboard.press('Escape');
    await a.locator('#sb-settings').click();
    await a.keyboard.press('Escape');
  }
  await a.setViewportSize(size);
  await a.emulateMedia({ forcedColors: 'none' });

  assert.deepEqual(findings.map(f => `${f.where}: ${f.rule} (${f.impact}) at ${f.target.join(' ')}`), [],
    'serious or critical axe findings');
  assert.deepEqual(layout.map(p => `${p.label}: ${p.problem} ${p.control}${p.by ? ' by ' + p.by : ''}`), [],
    'controls off screen, covered, cut off or blank');
}
