import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from '@playwright/test';

const hasChromium = (() => { try { return existsSync(chromium.executablePath()); } catch { return false; } })();

import { directAgentPrompt } from '../../docs/tutorial/shared/helpers/agent-connect.mjs';

const origin = 'https://room.example.test';

test('directAgentPrompt builds zero-install sandbox and chat-only HTTP MCP prompts', () => {
  const sandboxPrompt = directAgentPrompt({ pageUrl: `${origin}/` });
  assert.ok(sandboxPrompt.includes(`${origin}/_tendril/mcp`));
  assert.ok(!sandboxPrompt.includes('?scope=chat'));
  assert.ok(sandboxPrompt.includes('announce_presence'));
  assert.ok(sandboxPrompt.includes('agent_message'));
  assert.ok(sandboxPrompt.includes('wait_for_messages'));
  assert.ok(sandboxPrompt.includes('listenAfter: true'));

  const chatPrompt = directAgentPrompt({ pageUrl: `${origin}/`, scope: 'chat' });
  assert.ok(chatPrompt.includes(`${origin}/_tendril/mcp?scope=chat`));
  assert.ok(chatPrompt.includes('chat-only'));
  assert.ok(!chatPrompt.includes('tendril mcp-stdio'));

  const invitePrompt = directAgentPrompt({
    pageUrl: `${origin}/`,
    pageId: 'abc123456789',
    invite: { code: 'join-secret-42' },
  });
  assert.ok(invitePrompt.includes('join-secret-42'));
  assert.ok(invitePrompt.includes('https://tendriller.dev/mcp'));
});

test('connection guide copies prompt, toggles chat-only scope, and shows live connected agents', { skip: !hasChromium && 'Playwright Chromium is not installed in headless check' }, async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const helper = await readFile(
    new URL('../../docs/tutorial/shared/helpers/agent-connect.mjs', import.meta.url),
    'utf8',
  );
  await page.route(`${origin}/**`, (route) => {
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
        window.guide = createAgentConnectGuide({
          document,
          directControl: {
            getPageUrl: () => '${origin}/',
            getConnectedAgents: () => window.agents,
          },
          onOpenChat: () => { window.openedChat = true; },
        });
        document.body.append(window.guide.element);
      </script>`,
    });
  });
  await page.goto(`${origin}/`);
  await page.getByText('Waiting for an agent to connect', { exact: false }).waitFor();

  await page.getByRole('button', { name: 'Copy prompt' }).click();
  const copiedSandbox = await page.evaluate(() => window.copied);
  assert.ok(copiedSandbox.includes(`${origin}/_tendril/mcp`));
  assert.ok(!copiedSandbox.includes('?scope=chat'));

  await page.getByLabel('Chat only (no VM writes)').check();
  await page.getByRole('button', { name: 'Copy prompt' }).click();
  const copiedChat = await page.evaluate(() => window.copied);
  assert.ok(copiedChat.includes(`${origin}/_tendril/mcp?scope=chat`));

  await page.evaluate(() => {
    window.agents = [{ label: 'Claude Code', phase: 'listening' }];
    window.guide.update();
  });
  await page.getByText('Connected: Claude Code (listening)', { exact: false }).waitFor();
  await page.getByRole('button', { name: 'Open Room Chat' }).click();
  assert.equal(await page.evaluate(() => window.openedChat), true);
});
