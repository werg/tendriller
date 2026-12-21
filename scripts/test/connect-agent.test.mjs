import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from '@playwright/test';

const hasChromium = (() => { try { return existsSync(chromium.executablePath()); } catch { return false; } })();

import { roomAgentSetup, ROOM_AGENT_PROMPT } from '../../docs/tutorial/shared/helpers/agent-connect.mjs';

const origin = 'https://room.example.test';
const pairingCode = '54321.00112233445566778899aabbccddeeff';

test('setup targets only the current origin and uses the dedicated room MCP server', () => {
  const page = `${origin}/desktop?account=ignored#invite=ignored`;
  assert.equal(
    roomAgentSetup('claude', page).text,
    `claude mcp add --scope local --transport stdio chronolog-room -- tendril room-mcp --origin '${origin}'`,
  );
  assert.equal(
    roomAgentSetup('codex', page).text,
    `codex mcp add chronolog-room -- tendril room-mcp --origin '${origin}'`,
  );
  assert.deepEqual(JSON.parse(roomAgentSetup('cursor', page).text).mcpServers['chronolog-room'], {
    command: 'tendril',
    args: ['room-mcp', '--origin', origin],
  });
  assert.equal(roomAgentSetup('stdio', 'javascript:alert(1)'), null);
  assert.equal(roomAgentSetup('stdio', 'null'), null);
  for (const tool of ['room_pair', 'room_requests', 'room_reply'])
    assert.ok(ROOM_AGENT_PROMPT.includes(tool));
});

test('connection guide copies setup, reports rejected codes and pairs a tab', { skip: !hasChromium && 'Playwright Chromium is not installed in headless check' }, async (t) => {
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
        window.attempts = [];
        Object.defineProperty(navigator, 'clipboard', {
          value: { async writeText(text) { window.copied = text; } },
        });
        let paired = false;
        document.body.append(createAgentConnectGuide({
          document,
          roomAgent: {
            async onPair(code) {
              window.attempts.push(code);
              if (window.attempts.length === 1) throw Error(code);
              paired = true;
            },
            onDisconnect() { paired = false; },
            isPaired: () => paired,
          },
        }).element);
      </script>`,
    });
  });
  await page.goto(`${origin}/`);
  await page.getByLabel('Agent client').selectOption('codex');
  await page.getByRole('button', { name: 'Copy command' }).click();
  assert.equal(await page.evaluate(() => window.copied), roomAgentSetup('codex', origin).text);
  await page.getByRole('button', { name: 'Copy prompt' }).click();
  assert.equal(await page.evaluate(() => window.copied), ROOM_AGENT_PROMPT);

  const input = page.getByRole('textbox', { name: 'Pairing code' });
  await input.fill('bad code');
  await page.getByRole('button', { name: 'Pair agent', exact: true }).click();
  await page.getByText('Enter the complete pairing code from your agent.').waitFor();
  assert.deepEqual(await page.evaluate(() => window.attempts), []);

  await input.fill(pairingCode);
  await page.getByRole('button', { name: 'Pair agent', exact: true }).click();
  await page.getByText('Pairing failed.', { exact: false }).waitFor();
  assert.ok(!(await page.getByRole('status').textContent()).includes(pairingCode));
  await page.getByRole('button', { name: 'Pair agent', exact: true }).click();
  await page.getByText('Agent paired to this tab.').waitFor();
  await page.getByText('The agent sees your new @local requests', { exact: false }).waitFor();
  assert.equal(await input.isVisible(), false);
  assert.deepEqual(await page.evaluate(() => window.attempts), [pairingCode, pairingCode]);

  await page.getByRole('button', { name: 'Disconnect agent' }).click();
  await page.getByText('Agent disconnected.').waitFor();
  assert.equal(await input.inputValue(), '');
});

test(
  'installed room-mcp pairs with the browser, accepts a reviewed proposal and exposes no workspace tools',
  { timeout: 30000, skip: !hasChromium && 'Playwright Chromium is not installed in headless check' },
  async (t) => {
    const { spawn } = await import('node:child_process');
    const { createInterface } = await import('node:readline');
    const { fileURLToPath } = await import('node:url');
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL('../../dist/tools/bin/tendril.mjs', import.meta.url)),
        'room-mcp',
        '--origin',
        origin,
      ],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    );
    t.after(async () => {
      if (child.exitCode !== null) return;
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.stdin.end();
      assert.equal(await exited, 0);
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 0;
    async function rpc(method, params = {}) {
      child.stdin.write(JSON.stringify({ id: ++id, jsonrpc: '2.0', method, params }) + '\n');
      const line = await lines.next();
      assert.equal(line.done, false);
      return JSON.parse(line.value);
    }
    const call = (name, args) =>
      rpc('tools/call', { name, arguments: args }).then((x) => x.result?.structuredContent);
    assert.equal((await rpc('initialize')).result.serverInfo.name, 'tendril-room');
    assert.deepEqual(
      (await rpc('tools/list')).result.tools.map((t) => t.name),
      ['room_pair', 'room_requests', 'room_reply'],
    );
    assert.equal((await rpc('tools/call', { name: 'page_publish' })).error.code, -32601);
    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.context().grantPermissions(['local-network-access'], { origin });
    await page.route(origin + '/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (['/agent-connect.mjs', '/room-agents.mjs', '/page-api.mjs'].includes(path))
        return route.fulfill({
          contentType: 'text/javascript',
          body: await readFile(new URL('../../docs/tutorial/shared/helpers' + path, import.meta.url)),
        });
      return route.fulfill({
        contentType: 'text/html',
        body: '<body><script type="module">import {roomAgents} from "./room-agents.mjs";import {createAgentConnectGuide} from "./agent-connect.mjs";window.agent=roomAgents();document.body.append(createAgentConnectGuide({document,roomAgent:agent}).element);</script>',
      });
    });
    await page.goto(origin);
    const { code } = await call('room_pair');
    await page.getByLabel('Pairing code').fill(code);
    await page.getByRole('button', { name: 'Pair agent', exact: true }).click();
    await page.getByText('Agent paired to this tab.').waitFor({ timeout: 8000 });
    const requestId = crypto.randomUUID();
    await page.evaluate((requestId) => {
      window.reply = agent.request('local', { text: '@local show a greeting', requestId });
    }, requestId);
    const { requests } = await call('room_requests');
    assert.deepEqual(requests, [{ requestId, text: '@local show a greeting' }]);
    const answer = {
      requestId,
      answer: 'Here is a greeting.',
      file: { name: 'hello.py', content: 'print("hello")' },
      listenAfter: false,
    };
    assert.equal((await call('room_reply', answer)).queued, true);
    // The relay answer the page posts to the conversation (the request id stays with the request)
    assert.deepEqual(await page.evaluate(() => window.reply), { answer: answer.answer, file: answer.file });
    await page.getByRole('button', { name: 'Disconnect agent' }).click();
    await page.getByText('Agent disconnected.').waitFor();
  },
);
