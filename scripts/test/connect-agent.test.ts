import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import test, { type TestContext } from 'node:test';
import { chromium, type Route } from '@playwright/test';
import { directAgentPrompt } from '../../docs/tutorial/shared/helpers/agent-connect.ts';

interface TestWindow {
  copied?: string;
  invites?: number;
  openedChat?: boolean;
  rewound?: boolean;
  agents?: { device: string; label: string; phase: string; summary: string }[];
  guide?: { update(): void };
}

const hasChromium = (() => { try { return existsSync(chromium.executablePath()); } catch { return false; } })();

const origin = 'https://room.example.test';

// The one case CI's test shards, which have no browser, can run
test('the agent prompt carries the invite it was given, and a chat-only prompt opens the chat-only address', () => {
  assert.ok(directAgentPrompt({ pageUrl: `${origin}/`, invite: { code: 'join-42' } }).includes(`tendril join ${origin}/ --code join-42`));
  assert.ok(directAgentPrompt({ pageUrl: `${origin}/`, scope: 'chat' }).includes(`${origin}/_tendril/mcp?scope=chat`));
});

const harness = (helper: string, setup: string) => (route: Route) => {
  if (new URL(route.request().url()).pathname === '/agent-connect.mjs') {
    return route.fulfill({ contentType: 'text/javascript', body: stripTypeScriptTypes(helper, { mode: 'strip' }) });
  }
  return route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><meta charset="utf-8"><script type="module">
      import { createAgentConnectGuide } from './agent-connect.mjs';
      Object.defineProperty(navigator, 'clipboard', {
        value: { async writeText(text) { window.copied = text; } },
      });
      window.agents = [];
      window.invites = 0;
      ${setup}
      window.guide = createAgentConnectGuide({
        document,
        directControl: window.control,
        onOpenChat: () => { window.openedChat = true; },
        onRewind: () => { window.rewound = true; },
      });
      document.body.append(window.guide.element);
    </script>`,
  });
};

test('one click mints the invite and copies one harness-agnostic prompt (no per-harness picker), then waits and shows connected', { skip: !hasChromium && 'Playwright Chromium is not installed in headless check' }, async (t: TestContext) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const helper = await readFile(new URL('../../docs/tutorial/shared/helpers/agent-connect.ts', import.meta.url), 'utf8');
  await page.route(`${origin}/**`, harness(helper, `
    window.control = {
      getPageUrl: () => '${origin}/',
      getConnectedAgents: () => window.agents,
      isSignedIn: () => true,
      hasOpenMcp: () => false,
      onCreateAgentInvite: async () => ({ code: 'join-' + (++window.invites), role: 'owner' }),
    };`));
  await page.goto(`${origin}/`);
  await page.getByRole('heading', { name: 'Connect an agent' }).waitFor();
  // No per-harness picker and no ownership/Pi/Remix clutter
  assert.equal(await page.getByRole('radiogroup').count(), 0);
  assert.equal(await page.getByRole('radio').count(), 0);
  assert.equal(await page.getByText(/\bClaim\b|Permanent|\bPi\b|Remix/u).count(), 0);

  await page.getByRole('button', { name: 'Copy prompt' }).click();
  await page.getByText('Waiting for your agent to connect', { exact: false }).waitFor();
  const copied = await page.evaluate(() => (window as unknown as TestWindow).copied ?? '');
  assert.ok(copied.includes(`tendril join ${origin}/ --code join-1`));
  assert.ok(!copied.includes('_tendril/mcp'));
  // The shown prompt is the copied one
  await page.getByText('Show prompt').click();
  assert.equal(await page.locator('.connect-prompt').first().textContent(), copied);

  // A second copy before anyone joins reuses the unspent invite
  await page.getByRole('button', { name: 'Copy prompt' }).click();
  assert.equal(await page.evaluate(() => (window as unknown as TestWindow).invites), 1);

  await page.evaluate(() => {
    const w = window as unknown as TestWindow;
    w.agents = [{ device: 'd1', label: 'Codex', phase: 'inspecting', summary: 'Reading AGENTS.md' }];
    w.guide?.update();
  });
  await page.getByText('Reading AGENTS.md').waitFor();
  await page.getByRole('button', { name: 'Open chat' }).click();
  assert.equal(await page.evaluate(() => (window as unknown as TestWindow).openedChat), true);
  await page.getByRole('button', { name: 'Rewind' }).click();
  assert.equal(await page.evaluate(() => (window as unknown as TestWindow).rewound), true);

  // Connecting another agent needs a fresh invite: the first one is spent
  await page.getByRole('button', { name: 'Connect another agent' }).click();
  await page.getByRole('button', { name: 'Copy prompt' }).click();
  await page.getByText('Waiting for your agent to connect', { exact: false }).waitFor();
  assert.equal(await page.evaluate(() => (window as unknown as TestWindow).invites), 2);
  assert.ok((await page.evaluate(() => (window as unknown as TestWindow).copied ?? '')).includes('--code join-2'));
});

test('an open page copies the zero-install prompt without an invite and offers chat-only', { skip: !hasChromium && 'Playwright Chromium is not installed in headless check' }, async (t: TestContext) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const helper = await readFile(new URL('../../docs/tutorial/shared/helpers/agent-connect.ts', import.meta.url), 'utf8');
  await page.route(`${origin}/**`, harness(helper, `
    window.control = {
      getPageUrl: () => '${origin}/',
      getConnectedAgents: () => window.agents,
      hasOpenMcp: () => true,
    };`));
  await page.goto(`${origin}/`);
  assert.equal(await page.getByRole('radiogroup').count(), 0);
  await page.getByRole('button', { name: 'Copy prompt' }).click();
  const copied = await page.evaluate(() => (window as unknown as TestWindow).copied ?? '');
  assert.ok(copied.includes(`${origin}/_tendril/mcp`));
  assert.equal(await page.evaluate(() => (window as unknown as TestWindow).invites), 0);

  await page.getByText('Other ways to connect').click();
  await page.getByRole('button', { name: 'Copy chat-only prompt' }).click();
  assert.ok((await page.evaluate(() => (window as unknown as TestWindow).copied ?? '')).includes(`${origin}/_tendril/mcp?scope=chat`));
});

test('a closed page asks a signed-out visitor to sign in instead of offering a prompt that cannot work', { skip: !hasChromium && 'Playwright Chromium is not installed in headless check' }, async (t: TestContext) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const helper = await readFile(new URL('../../docs/tutorial/shared/helpers/agent-connect.ts', import.meta.url), 'utf8');
  await page.route(`${origin}/**`, harness(helper, `
    window.control = {
      getPageUrl: () => '${origin}/',
      getConnectedAgents: () => window.agents,
      hasOpenMcp: () => false,
      isSignedIn: () => false,
      getSignInUrl: () => '${origin}/signin',
      onCreateAgentInvite: async () => ({ code: 'never' }),
    };`));
  await page.goto(`${origin}/`);
  const signIn = page.getByRole('link', { name: 'Sign in to connect' });
  await signIn.waitFor();
  assert.equal(await signIn.getAttribute('href'), `${origin}/signin`);
  assert.equal(await page.getByRole('button', { name: /Copy prompt/u }).count(), 0);
  assert.equal(await page.getByText('Other ways to connect').isVisible(), false);
});
