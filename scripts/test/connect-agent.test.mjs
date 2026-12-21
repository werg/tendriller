import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from '@playwright/test';

const hasChromium = (() => { try { return existsSync(chromium.executablePath()); } catch { return false; } })();

import { directAgentPrompt } from '../../docs/tutorial/shared/helpers/agent-connect.mjs';

const origin = 'https://room.example.test';

test('directAgentPrompt builds one harness-agnostic prompt for sandbox, chat-only, and invite flows', () => {
  const sandboxPrompt = directAgentPrompt({ pageUrl: `${origin}/` });
  assert.ok(sandboxPrompt.includes(`${origin}/_tendril/mcp`));
  assert.ok(!sandboxPrompt.includes('?scope=chat'));
  assert.ok(sandboxPrompt.includes('announce_presence'));
  assert.ok(sandboxPrompt.includes('agent_message'));
  assert.ok(sandboxPrompt.includes('wait_for_messages'));
  assert.ok(sandboxPrompt.includes('listenAfter: true'));
  assert.ok(sandboxPrompt.includes('Handle any setup specific to your own harness'));
  assert.doesNotMatch(sandboxPrompt, /Room/u);

  const chatPrompt = directAgentPrompt({ pageUrl: `${origin}/`, scope: 'chat' });
  assert.ok(chatPrompt.includes(`${origin}/_tendril/mcp?scope=chat`));
  assert.ok(chatPrompt.includes('chat-only'));
  assert.ok(!chatPrompt.includes('tendril mcp-stdio'));
  assert.doesNotMatch(chatPrompt, /Room/u);

  const invitePrompt = directAgentPrompt({
    pageUrl: `${origin}/`,
    pageId: 'abc123456789',
    invite: { code: 'join-secret-42' },
  });
  assert.ok(invitePrompt.includes('join-secret-42'));
  assert.ok(invitePrompt.includes('https://tendriller.dev/mcp'));
  assert.ok(invitePrompt.includes(`tendril join ${origin}/ --code join-secret-42`));
});

const harness = (helper, setup) => (route) => {
  if (new URL(route.request().url()).pathname === '/agent-connect.mjs') {
    return route.fulfill({ contentType: 'text/javascript', body: helper });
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

test('one click mints the invite and copies one harness-agnostic prompt (no per-harness picker), then waits and shows connected', { skip: !hasChromium && 'Playwright Chromium is not installed in headless check' }, async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const helper = await readFile(new URL('../../docs/tutorial/shared/helpers/agent-connect.mjs', import.meta.url), 'utf8');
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
  const copied = await page.evaluate(() => window.copied);
  assert.ok(copied.includes(`tendril join ${origin}/ --code join-1`));
  assert.ok(!copied.includes('_tendril/mcp'));
  // The shown prompt is the copied one
  await page.getByText('Show prompt').click();
  assert.equal(await page.locator('.connect-prompt').first().textContent(), copied);

  // A second copy before anyone joins reuses the unspent invite
  await page.getByRole('button', { name: 'Copy prompt' }).click();
  assert.equal(await page.evaluate(() => window.invites), 1);

  await page.evaluate(() => {
    window.agents = [{ device: 'd1', label: 'Codex', phase: 'inspecting', summary: 'Reading AGENTS.md' }];
    window.guide.update();
  });
  await page.getByText('Reading AGENTS.md').waitFor();
  await page.getByRole('button', { name: 'Open chat' }).click();
  assert.equal(await page.evaluate(() => window.openedChat), true);
  await page.getByRole('button', { name: 'Rewind' }).click();
  assert.equal(await page.evaluate(() => window.rewound), true);

  // Connecting another agent needs a fresh invite: the first one is spent
  await page.getByRole('button', { name: 'Connect another agent' }).click();
  await page.getByRole('button', { name: 'Copy prompt' }).click();
  await page.getByText('Waiting for your agent to connect', { exact: false }).waitFor();
  assert.equal(await page.evaluate(() => window.invites), 2);
  assert.ok((await page.evaluate(() => window.copied)).includes('--code join-2'));
});

test('an open page copies the zero-install prompt without an invite and offers chat-only', { skip: !hasChromium && 'Playwright Chromium is not installed in headless check' }, async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const helper = await readFile(new URL('../../docs/tutorial/shared/helpers/agent-connect.mjs', import.meta.url), 'utf8');
  await page.route(`${origin}/**`, harness(helper, `
    window.control = {
      getPageUrl: () => '${origin}/',
      getConnectedAgents: () => window.agents,
      hasOpenMcp: () => true,
    };`));
  await page.goto(`${origin}/`);
  assert.equal(await page.getByRole('radiogroup').count(), 0);
  await page.getByRole('button', { name: 'Copy prompt' }).click();
  const copied = await page.evaluate(() => window.copied);
  assert.ok(copied.includes(`${origin}/_tendril/mcp`));
  assert.equal(await page.evaluate(() => window.invites), 0);

  await page.getByText('Other ways to connect').click();
  await page.getByRole('button', { name: 'Copy chat-only prompt' }).click();
  assert.ok((await page.evaluate(() => window.copied)).includes(`${origin}/_tendril/mcp?scope=chat`));
});

test('a closed page asks a signed-out visitor to sign in instead of offering a prompt that cannot work', { skip: !hasChromium && 'Playwright Chromium is not installed in headless check' }, async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const helper = await readFile(new URL('../../docs/tutorial/shared/helpers/agent-connect.mjs', import.meta.url), 'utf8');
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
