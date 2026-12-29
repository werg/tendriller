import { createServer, type Server } from "node:http";
import { build } from "../../scripts/lib/esbuild.ts";
import { test, expect } from "@playwright/test";

let origin: string, server: Server;

test.beforeAll(async () => {
  const [utility, agents] = await Promise.all([
    build({
      entryPoints: [new URL('../src/utility.ts', import.meta.url).pathname],
      bundle: true, format: 'esm', platform: 'browser', write: false,
    }),
    build({
      entryPoints: [new URL('../src/agents.ts', import.meta.url).pathname],
      bundle: true, format: 'esm', platform: 'browser', write: false,
    }),
  ]);

  server = createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/utility.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(utility.outputFiles[0].text); return; }
    if (url === '/agents.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(agents.outputFiles[0].text); return; }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Multi-agent UX qualification</title>
      <style>body{margin:0;padding:1rem;font-family:system-ui}</style>
      <main id="app"><h1>Multi-agent fixture</h1></main>
      <script type="module">
        import { mountUtility } from '/utility.js';
        import { createAgentsStore } from '/agents.js';

        window.sent = [];
        window.primaryChanges = [];
        window.bannerActions = [];
        window.bannerDismissed = 0;
        window.mcpConnectCalls = [];
        window.mcpDisconnected = [];
        let primaryId = 'ag_atlas';
        let mcpConnected = false;
        // ?member: a signed-in member who does not manage the page, bringing their own agent
        const member = new URL(location.href).searchParams.has('member');
        let allowMemberAgents = !new URL(location.href).searchParams.has('noMemberAgents');
        let scoutGranted = false;
        window.grantPosts = [];
        window.joinPosts = [];
        window.policyPuts = [];
        window.copiedTexts = [];
        const baseAgentsList = () => [
          { id: 'ag_atlas', handle: 'atlas', bio: 'Primary workspace planner', public_key: 'a'.repeat(64), kind: 'workspace', is_primary: primaryId === 'ag_atlas', granted_at: 1 },
          { id: 'ag_reviewer', handle: 'reviewer', bio: 'Code & data auditor', public_key: 'b'.repeat(64), kind: 'workspace', is_primary: primaryId === 'ag_reviewer', granted_at: 2 },
          ...(mcpConnected ? [{ id: 'mcp:og_1', handle: 'chatgpt', bio: 'Hosted MCP (ChatGPT)', public_key: 'c'.repeat(64), kind: 'hosted-mcp', is_primary: primaryId === 'mcp:og_1', granted_at: 3 }] : []),
          ...(scoutGranted ? [{ id: 'ag_scout', handle: 'scout', bio: 'My research agent', public_key: 'f'.repeat(64), kind: 'workspace', is_primary: false, granted_at: 4, granted_by: 'member:acct_bob', sponsor: 'acct_bob' }] : []),
          ...(window.extraJoinedAgent ? [window.extraJoinedAgent] : []),
        ];
        const baseAgents = baseAgentsList;
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async text => { window.copiedTexts.push(text); } },
        });

        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init = {}) => {
          const href = String(input);
          if (href.endsWith('_tendril/links')) {
            return Response.json({ name: 'Notes', links: [] });
          }
          if (href.endsWith('_tendril/agents') && (!init.method || init.method === 'GET')) {
            return Response.json({
              primary_agent_id: primaryId,
              agents: baseAgents(),
              can_manage: !member,
              can_invite_agent: !member || allowMemberAgents,
              allow_member_agents: allowMemberAgents,
              page_id: 'pg_multi_test',
              page_name: 'Notes',
              page_url: 'https://notes.pages.test/',
              origin: 'https://service.test',
              dashboard: '/dashboard#agents',
              connections: '/connections',
              account_agents: member
                ? [{ id: 'ag_scout', handle: 'scout', bio: 'My research agent', public_key: 'f'.repeat(64), granted: scoutGranted, role: scoutGranted ? 'sponsored' : null }]
                : [
                    { id: 'ag_atlas', handle: 'atlas', bio: 'Primary workspace planner', public_key: 'a'.repeat(64), granted: true, role: 'participant' },
                    { id: 'ag_reviewer', handle: 'reviewer', bio: 'Code & data auditor', public_key: 'b'.repeat(64), granted: true, role: 'collaborator' },
                  ],
            });
          }
          if (href.endsWith('_tendril/agents/policy') && init.method === 'PUT') {
            const body = JSON.parse(init.body || '{}');
            allowMemberAgents = Boolean(body.allow_member_agents);
            window.policyPuts.push(allowMemberAgents);
            return Response.json({ allow_member_agents: allowMemberAgents });
          }
          if (href.endsWith('_tendril/agents/join') && init.method === 'POST') {
            const body = JSON.parse(init.body || '{}');
            window.joinPosts.push(body);
            const role = member ? 'sponsored' : (body.role || 'participant');
            const code = 'tj_' + 'a'.repeat(26);
            return Response.json({
              code,
              expires_at: Date.now() + 600_000,
              role,
              page_id: 'pg_multi_test',
              page_name: 'Notes',
              page_url: 'https://notes.pages.test/',
              origin: 'https://service.test',
              command: 'tendril join https://notes.pages.test/ --code ' + code + ' --handle <distinct-handle>',
              blurb: 'Please join my running Tendriller page: "Notes"\\n- Role: ' + role + '\\n- Code: ' + code,
            }, { status: 201 });
          }
          if (href.endsWith('_tendril/agents') && init.method === 'POST') {
            const body = JSON.parse(init.body);
            window.grantPosts.push(body);
            if (body.agent === 'ag_scout') scoutGranted = body.granted;
            return Response.json({ agent: body.agent, granted: body.granted, roster: { primary_agent_id: primaryId, agents: baseAgents() } });
          }
          if (href.endsWith('_tendril/agents/primary') && init.method === 'PUT') {
            const body = JSON.parse(init.body);
            primaryId = body.agent_id;
            window.primaryChanges.push(primaryId);
            return Response.json({ primary_agent_id: primaryId, agents: baseAgents() });
          }
          if (href.endsWith('_tendril/mcp/grants')) {
            return Response.json({
              configured: true,
              connector: 'https://service.test/mcp',
              manage: 'https://service.test/oauth/connections',
              grants: window.assistants ?? [{ id: 'og_1', client_id: 'chatgpt', client_name: 'ChatGPT', handle: 'chatgpt', wrap_public_key: 'd'.repeat(64), access: mcpConnected ? 'picked' : null, taken_off: false }],
              connections: mcpConnected ? [{ grant_id: 'og_1', handle: 'chatgpt', label: 'Notes' }] : [],
            });
          }
          if (href.includes('_tendril/mcp/og_1') && init.method === 'DELETE') {
            mcpConnected = false;
            window.mcpDisconnected.push('og_1');
            if (window.assistants) window.assistants = window.assistants.map(a => a.id === 'og_1' ? { ...a, access: null, taken_off: true } : a);
            return Response.json({ disconnected: true, grant_id: 'og_1' });
          }
          return origFetch(input, init);
        };

        const store = createAgentsStore({
          id: 'pg_multi_test',
          base: '/',
          version: 1,
          documentPath: null,
          application: { id: 'e'.repeat(64) },
          features: { speech: null, shared_by: 'Owner' },
        });
        window.agentsStore = store;
        store.api.registerMcpConnector(async input => {
          window.mcpConnectCalls.push(input);
          mcpConnected = true;
          await store.api.refresh();
          return { connected: true };
        });
        // As the page app does on an administrator device: sign the removal, then the host forgets the grant.
        const registerDisconnector = () => store.api.registerMcpDisconnector(async ({ grantId }) => {
          await fetch('/_tendril/mcp/' + grantId, { method: 'DELETE' });
          await store.api.refresh();
          return { disconnected: true };
        });
        window.mcpDisconnector = { off: registerDisconnector(), on() { this.off = registerDisconnector(); } };

        const listeners = new Map();
        const runtime = window.runtime = {
          identity: { page: 'pg_multi_test', base: location.origin + '/', version: 1, publication: null, documentPath: null, managementUrl: location.origin + '/_tendril/manage' },
          agents: store.api,
          installation: { status: () => ({ state: 'unavailable', platform: 'desktop' }), on: () => () => {}, prompt: async () => 'unavailable' },
          publication: { pinned: false, policy: 'live', updateAvailable: false, onUpdate: () => () => {}, hold: () => () => {}, update() {}, saveOffline: async () => {} },
          sensors: { status: () => ({ active: [], pending: [] }), on: () => () => {}, stopAll: () => 0, wakeLock: async () => { throw Error('unavailable'); } },
          capabilities: () => ({}),
          errors: { list: () => [], clear() {} },
          transport: { installed: false, on: () => () => {}, onChange: () => () => {}, report: () => null, refresh: async () => null },
          on(type, fn) { let s = listeners.get(type); if (!s) listeners.set(type, s = new Set()); s.add(fn); return () => s.delete(fn); },
        };

        mountUtility(runtime);
        await store.api.refresh();

        window.ready = true;
      </script></html>`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error('No fixture server address');
  origin = `http://127.0.0.1:${addr.port}`;
});

test.afterAll(async () => {
  if (!server) return;
  const closed = new Promise<void>(resolve => server.close(() => resolve()));
  server.closeAllConnections();
  await closed;
});

interface AgentsModalAgent {
  id: string;
  handle: string;
  bio: string;
  public_key: string;
  kind: string;
  is_primary: boolean;
  granted_at: number;
}
interface AgentsModalWindow extends Window {
  ready?: boolean;
  grantPosts?: Array<{ agent: string; granted: boolean }>;
  joinPosts?: Array<{ role: string }>;
  policyPuts?: boolean[];
  copiedTexts?: string[];
  primaryChanges?: string[];
  mcpConnectCalls?: Array<{ grantId: string; handle: string }>;
  mcpDisconnected?: string[];
  assistants?: object[];
  extraJoinedAgent?: AgentsModalAgent;
  agentsStore?: { api: { refresh: () => Promise<void> } };
  mcpDisconnector?: { off: () => void; on: () => void };
}

test('a member who does not manage the page brings their own agent into the conversation and can remove it', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(String(err)));
  await page.goto(`${origin}/?member`);
  await page.waitForFunction(() => (window as AgentsModalWindow).ready || false, null, { timeout: 5000 }).catch(e => { throw Error(`Boot failed: ${pageErrors.join('; ') || e.message}`); });

  await page.getByRole('button', { name: 'Page options' }).click();
  await page.getByRole('button', { name: /Agents & MCP/ }).click();
  await page.getByRole('tab', { name: 'Add agent' }).click();
  await expect(page.getByText('Bring your agent', { exact: true })).toBeVisible();
  await expect(page.getByText(/joins this page's conversation as a writer, listed under your name/)).toBeVisible();
  // A member chooses no role: a sponsored agent is always a writer
  await expect(page.getByLabel('Access role for @scout')).toBeHidden();
  await expect(page.getByText('Connect your own agent', { exact: true })).toBeHidden();

  await page.getByLabel('@scout', { exact: true }).check();
  await expect(page.getByText('@scout joined this page\'s conversation as your agent.')).toBeVisible();
  expect(await page.evaluate(() => (window as AgentsModalWindow).grantPosts)).toEqual([{ agent: 'ag_scout', granted: true }]);

  await page.getByLabel('@scout', { exact: true }).uncheck();
  await expect(page.getByText('@scout left this page.')).toBeVisible();
  expect(await page.evaluate(() => (window as AgentsModalWindow).grantPosts?.at(-1))).toEqual({ agent: 'ag_scout', granted: false });

  // Non-owner signed-in member ALSO gets one-click pasteable agent invite (locked to sponsored writer, no role picker).
  await expect(page.getByText('Invite your agent to this page', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Invite access level')).toBeHidden();
  await page.getByRole('button', { name: 'Generate & copy agent invite' }).click();
  await expect(page.locator('.code-box')).toContainText('Please join my running Tendriller page: "Notes"');
  await expect(page.locator('.code-box')).toContainText('tj_aaaaaaaaaaaaaaaaaaaaaaaaaa');
  expect(await page.evaluate(() => (window as AgentsModalWindow).copiedTexts?.at(-1))).toContain('tj_aaaaaaaaaaaaaaaaaaaaaaaaaa');
  expect(pageErrors).toEqual([]);
});

test('owner chooses access tier, generates and auto-copies pasteable agent invite, sees live arrival, and can jump from Share & invite', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(String(err)));
  await page.goto(origin);
  await page.waitForFunction(() => (window as AgentsModalWindow).ready || false, null, { timeout: 5000 });

  // Share & invite -> Invite person offers a direct jump to Agents & MCP
  await page.getByRole('button', { name: 'Page options' }).click();
  await page.getByRole('button', { name: /Share & invite/ }).click();
  await page.getByRole('tab', { name: 'Invite person' }).click();
  await page.getByRole('button', { name: 'Open Agents & MCP' }).click();

  // Lands straight on Add agent tab with 3-tier access selector
  const roleSelect = page.getByLabel('Invite access level');
  await expect(roleSelect).toBeVisible();
  await roleSelect.selectOption('collaborator');
  await page.getByRole('button', { name: 'Generate & copy agent invite' }).click();

  expect(await page.evaluate(() => (window as AgentsModalWindow).joinPosts?.at(-1))).toEqual({ role: 'collaborator' });
  await expect(page.locator('.code-box')).toContainText('Role: collaborator');
  await expect(page.locator('.code-box')).toContainText('tj_aaaaaaaaaaaaaaaaaaaaaaaaaa');
  expect(await page.evaluate(() => (window as AgentsModalWindow).copiedTexts?.at(-1))).toContain('tj_aaaaaaaaaaaaaaaaaaaaaaaaaa');

  // Existing granted agent has one-click Copy prompt handoff button
  await page.getByRole('button', { name: 'Copy setup prompt for @reviewer' }).click();
  expect(await page.evaluate(() => (window as AgentsModalWindow).copiedTexts?.at(-1))).toContain('tendril join ');

  // When the invited agent joins, live roster update automatically confirms arrival in the modal
  await page.evaluate(async () => {
    const w = window as AgentsModalWindow;
    w.extraJoinedAgent = {
      id: 'ag_newbot', handle: 'newbot', bio: 'Freshly invited', public_key: '9'.repeat(64),
      kind: 'workspace', is_primary: false, granted_at: 99,
    };
    await w.agentsStore?.api.refresh();
  });
  await expect(page.getByText(/@newbot joined this page automatically!/)).toBeVisible();

  // Owner controls whether non-owner members can invite their own agents (checked by default)
  const memberPolicyToggle = page.getByLabel('Allow members to invite their own agents');
  await expect(memberPolicyToggle).toBeChecked();
  await memberPolicyToggle.uncheck();
  await expect(page.getByText('Only the page owner can invite or add new agents.')).toBeVisible();
  expect(await page.evaluate(() => (window as AgentsModalWindow).policyPuts)).toEqual([false]);
  expect(pageErrors).toEqual([]);
});

test('non-owner member sees invite generator hidden when owner disables member agent invites', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(String(err)));
  await page.goto(`${origin}/?member&noMemberAgents`);
  await page.waitForFunction(() => (window as AgentsModalWindow).ready || false, null, { timeout: 5000 });

  await page.getByRole('button', { name: 'Page options' }).click();
  await page.getByRole('button', { name: /Agents & MCP/ }).click();
  await page.getByRole('tab', { name: 'Add agent' }).click();
  await expect(page.getByRole('button', { name: 'Generate & copy agent invite' })).toBeHidden();
  await expect(page.getByText('Connect your own agent', { exact: true })).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('Page options -> Agents & MCP supports primary selection and one-click Hosted MCP connect/disconnect', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(String(err)));
  await page.goto(origin);
  await page.waitForFunction(() => (window as AgentsModalWindow).ready || false, null, { timeout: 5000 }).catch(e => { throw Error(`Boot failed: ${pageErrors.join('; ') || e.message}`); });

  await page.getByRole('button', { name: 'Page options' }).click();
  await page.getByRole('button', { name: /Agents & MCP/ }).click();

  // Roster appears on default tab
  await expect(page.locator('.agent-roster').first()).toContainText('@atlas');
  await expect(page.locator('.agent-roster').first()).toContainText('@reviewer');

  // Switch to Hosted MCP tab and connect
  await page.getByRole('tab', { name: 'Hosted MCP' }).click();
  const mcpBox = page.locator('.agent-mcp-box');
  await expect(mcpBox).toBeVisible();
  await expect(mcpBox).toContainText('ChatGPT');

  // One-click connect seals keys via registered connector and adds @chatgpt to roster
  await mcpBox.getByRole('button', { name: 'Connect to this page' }).click();
  await expect(mcpBox).toContainText('Connected as @chatgpt');
  expect(await page.evaluate(() => (window as AgentsModalWindow).mcpConnectCalls)).toEqual([
    expect.objectContaining({ grantId: 'og_1', handle: 'chatgpt' }),
  ]);

  // Switch back to On this page tab: @chatgpt is in roster and can be promoted to primary
  await page.getByRole('tab', { name: 'On this page' }).click();
  await expect(page.locator('.agent-roster').first()).toContainText('@chatgpt');
  await expect(page.locator('.agent-roster').first()).toContainText('Hosted MCP');

  const primarySelect = page.getByLabel('Primary agent');
  await primarySelect.selectOption('mcp:og_1');
  expect(await page.evaluate(() => (window as AgentsModalWindow).primaryChanges?.at(-1))).toBe('mcp:og_1');

  // Without the page app's administrator session, the panel says so instead of offering a no-op.
  await page.getByRole('tab', { name: 'Hosted MCP' }).click();
  await page.evaluate(() => (window as AgentsModalWindow).mcpDisconnector?.off());
  await expect(mcpBox).toContainText('Disconnect needs an administrator device');
  await expect(mcpBox.getByRole('button', { name: 'Disconnect' })).toHaveCount(0);

  // Owner can disconnect immediately from Hosted MCP tab
  await page.evaluate(() => (window as AgentsModalWindow).mcpDisconnector?.on());
  await mcpBox.getByRole('button', { name: 'Disconnect' }).click();
  await expect(mcpBox).toContainText('Not connected');
  expect(await page.evaluate(() => (window as AgentsModalWindow).mcpDisconnected)).toEqual(['og_1']);
});

test('Hosted MCP says why each assistant can use the page, and how to add one', async ({ page }) => {
  await page.goto(origin);
  await page.waitForFunction(() => (window as AgentsModalWindow).ready || false, null, { timeout: 5000 });
  await page.evaluate(() => {
    const assistant = (id: string, client_name: string, access: string | null) => ({ id, client_id: client_name, client_name, wrap_public_key: 'd'.repeat(64), access, taken_off: false });
    (window as AgentsModalWindow).assistants = [assistant('og_1', 'ChatGPT', 'all_pages'), assistant('og_2', 'Claude', 'made_by_assistant'), assistant('og_3', 'https://claude.ai/oauth', null)];
  });
  await page.getByRole('button', { name: 'Page options' }).click();
  await page.getByRole('button', { name: /Agents & MCP/ }).click();
  await page.getByRole('tab', { name: 'Hosted MCP' }).click();
  const box = page.locator('.agent-mcp-box'), cards = box.locator('li.agent-card');
  await expect(cards.nth(0)).toContainText('Can use this page');
  await expect(cards.nth(0)).toContainText('You let it use all your pages.');
  await expect(cards.nth(1)).toContainText('An assistant made this page, so all your assistants can use it.');
  await expect(cards.nth(2)).toContainText('Not connected');
  await expect(box).toContainText('This list has the assistants signed in to your Tendriller account.');
  await expect(box.getByText('https://service.test/mcp', { exact: true })).toBeVisible();
  await expect(box.getByRole('link', { name: 'Choose pages for each assistant' })).toHaveAttribute('href', 'https://service.test/oauth/connections');

  await cards.nth(0).getByRole('button', { name: 'Take off this page' }).click();
  await expect(cards.nth(0)).toContainText('You took it off this page.');
  await expect(cards.nth(0).getByRole('button', { name: 'Connect to this page' })).toBeVisible();
});

test('Hosted MCP keeps the typed handle when the roster re-renders the cards before Connect', async ({ page }) => {
  // Regression: staging qualification typed a handle, a roster/grants refresh rebuilt the cards,
  // and Connect then sent the default handle, so "Connected as @<typed>" never appeared.
  await page.goto(origin);
  await page.waitForFunction(() => (window as AgentsModalWindow).ready || false, null, { timeout: 5000 });
  await page.getByRole('button', { name: 'Page options' }).click();
  await page.getByRole('button', { name: /Agents & MCP/ }).click();
  await page.getByRole('tab', { name: 'Hosted MCP' }).click();
  const card = page.locator('.agent-mcp-box li.agent-card').first();
  await card.getByRole('textbox').fill('reviewer');
  // Any roster change (a host notice, the modal's own refresh) rebuilds every card.
  await page.evaluate(() => (window as AgentsModalWindow).agentsStore?.api.refresh());
  await expect(card.getByRole('textbox')).toHaveValue('reviewer');
  await card.getByRole('button', { name: 'Connect to this page', exact: true }).click();
  await expect(card).toContainText('Connected as @chatgpt');
  expect(await page.evaluate(() => (window as AgentsModalWindow).mcpConnectCalls)).toEqual([
    expect.objectContaining({ grantId: 'og_1', handle: 'reviewer' }),
  ]);
});
