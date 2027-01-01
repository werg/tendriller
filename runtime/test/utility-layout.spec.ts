import { test, expect, type Page } from '@playwright/test';
import { build } from '../../scripts/lib/esbuild.ts';

// Exercise the real utility/voice presentation in a browser. No microphone,
// installation or application transport is opened by this layout fixture.
const compiled = await build({
  stdin: { contents: "export {mountUtility} from './runtime/src/utility.ts';export {createTransportBinding} from './runtime/src/transport.ts';export {createChatStore} from './runtime/src/chat.ts';export {createAgentsStore} from './runtime/src/agents.ts';export {mountVoiceControls} from './runtime/src/voice/controls.ts';",
    resolveDir: new URL('../..', import.meta.url).pathname, loader: 'ts' },
  bundle: true, format: 'iife', globalName: 'Layout', platform: 'browser', write: false,
  plugins: [{ name: 'inert-voice', setup(build) {
    build.onResolve({ filter: /^\.\/index$/ }, args => args.importer.endsWith('/voice/controls.ts')
      ? { path: 'inert-voice', namespace: 'inert-voice' } : undefined);
    build.onLoad({ filter: /.*/, namespace: 'inert-voice' }, () => ({ contents:
      "export function createVoice(){return {settings:{wakePhrase:'Listen computer',language:'en-US'},microphoneActive:false,stop(){},dispose(){}}}", loader: 'js' }));
  } }],
});

interface LayoutSensorState {
  active: string[];
  pending: string[];
  resources?: Array<{ kind: string; state: string; label: string }>;
}
interface LayoutPipeMessage {
  author: string;
  operationId: string;
  channel?: string;
  to?: string[];
  text: string;
  atMs: number;
  room?: string;
  inReplyTo?: { author: string; operationId: string };
  attachments?: unknown[];
  data?: string;
}
interface LayoutPipeRow {
  id: string;
  role: string;
  senderHandle?: string;
  senderRole?: string;
  isSelf?: boolean;
  isPrimary?: boolean;
  text: string;
  replyTo?: string;
}
interface LayoutBroadcast {
  id: string;
  seq: number;
  kind: string;
  severity: string;
  title: string;
  summary: string;
  dismissible: boolean;
}
interface LayoutSubmittedOp {
  name: string;
  payload: Record<string, unknown>;
  operationId?: string;
}
interface LayoutVoiceEvent {
  type: string;
  engine?: string;
  text?: string;
  mode?: string;
}
interface LayoutGlobal {
  mountUtility: typeof import('../src/utility.ts').mountUtility;
  createTransportBinding: typeof import('../src/transport.ts').createTransportBinding;
  createChatStore: typeof import('../src/chat.ts').createChatStore;
  createAgentsStore: typeof import('../src/agents.ts').createAgentsStore;
  mountVoiceControls: typeof import('../src/voice/controls.ts').mountVoiceControls;
}
interface LayoutApi {
  transport: ReturnType<LayoutGlobal['createTransportBinding']>['api'];
  agents: ReturnType<LayoutGlobal['createAgentsStore']>['api'];
  chat: ReturnType<LayoutGlobal['createChatStore']>['api'];
  identity: { page: string; base: string; version: number; publication: null; managementUrl: string };
  publication: {
    pinned: boolean;
    updateAvailable?: boolean;
    onUpdate: (fn: (update: unknown) => void) => () => void;
    update?: () => void;
    facets?: Array<{ id: string; title: string; module: string }>;
  };
  installation: { status: () => { state: string; platform: string }; on: () => () => void };
  sensors: { status: () => LayoutSensorState; on: (fn: () => void) => () => void; stopAll: () => void };
  application?: { available: boolean; backend: unknown };
  loadVoice?: () => Promise<unknown>;
  on?: (type: string, fn: (value: unknown) => void) => () => void;
  local?: unknown;
  broadcasts?: unknown;
}
interface LayoutWindow extends Window {
  Layout?: LayoutGlobal;
  sensorState?: LayoutSensorState;
  disposedSensors?: number;
  updateSensors?: () => void;
  chatStore?: ReturnType<LayoutGlobal['createChatStore']>;
  agentsStore?: ReturnType<LayoutGlobal['createAgentsStore']>;
  api?: LayoutApi;
  mount?: () => void;
  disposeUtility?: () => void;
  installPipe?: (opts?: { title?: string; sink?: unknown[] }) => void;
  pipe?: { show: (rows: LayoutPipeRow[]) => void };
  tabs?: Array<string | null>;
  voice?: unknown;
  sent?: Array<Record<string, unknown>>;
  voiceSent?: Array<Record<string, unknown>>;
  __holdVoiceEvents?: string[];
  __spoken?: string[];
  sentMsgs?: Array<Record<string, unknown>>;
  submitted?: LayoutSubmittedOp[];
  storedEvents?: LayoutPipeMessage[];
  failNextSubmit?: boolean;
  voiceSends?: number;
  setLocked?: (isLocked: boolean) => void;
  resolveTranscript?: () => void;
  undoNotice?: () => void;
  __voiceAttempts?: number;
  __ttsEngines?: string[];
  __events?: LayoutVoiceEvent[];
  storedBlobs?: Map<string, { bytes: number[]; opts?: { mediaType?: string } }>;
  submittedOps?: LayoutSubmittedOp[];
  localCalls?: unknown[][];
  emit?: (type: string, value: unknown) => void;
  local?: { session: string; notice: boolean };
  saves?: number;
  updateCalls?: number;
  emitUpdate?: (update: unknown) => void;
  broadcasts?: LayoutBroadcast[];
  dismissed?: string[];
  emitBroadcasts?: () => void;
  __forkClicked?: number;
  __tendrilOpenForks?: () => void;
}

async function fixture(page: Page) {
  await page.route('https://layout.test/**', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html>
    <html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Page utility layout</title>
    <style>
      *{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui;background:#f5f7f8;color:#173735}
      main{max-width:760px;margin:0 auto;padding:28px 22px 190px}small{color:#586f6d}h1{font-size:32px;margin:8px 0}
      article{padding:20px;background:white;border:1px solid #d9e3e1;border-radius:16px;margin-top:20px}
      #tabs{position:fixed;bottom:0;left:0;right:0;height:64px;display:flex;background:white;border-top:1px solid #d9e3e1}
      #tabs button{flex:1;border:0;background:transparent;color:#173735;font:600 14px system-ui;min-height:44px}
      #tabs button:focus-visible{outline:3px solid #176e60;outline-offset:-4px}
    </style><body><main><small>FIELD NOTES / DEMONSTRATION</small><h1>Your workspace</h1>
    <p>Keep the controls you use every day within reach.</p><article><strong>Today's observations</strong><p>Review your latest entries and continue where you left off.</p></article>
    </main><nav id="tabs" aria-label="App sections"><button>Overview</button><button>Notes</button><button>Machines</button><button>More</button></nav></body></html>` }));
  await page.goto('https://layout.test/');
  await page.addScriptTag({ content: compiled.outputFiles[0].text });
  await page.evaluate(() => {
    const w = window as LayoutWindow, noop = () => () => {};
    w.sensorState = { active: [], pending: [] };
    w.disposedSensors = 0;
    const cfg = { id: 'layout-page', base: 'https://layout.test/', version: 1, documentPath: null, application: { id: 'a'.repeat(64) }, features: { speech: null, shared_by: 'Owner' } };
    const chatStore = w.Layout!.createChatStore(cfg);
    const agentsStore = w.Layout!.createAgentsStore(cfg);
    w.chatStore = chatStore;
    w.agentsStore = agentsStore;
    const api: LayoutApi = {
      transport: w.Layout!.createTransportBinding().api,
      agents: agentsStore.api,
      chat: chatStore.api,
      identity: { page: 'layout-page', base: 'https://layout.test/', version: 1, publication: null, managementUrl: 'https://layout.test/manage' },
      publication: { pinned: false, onUpdate: noop },
      installation: { status: () => ({ state: 'unavailable', platform: 'desktop' }), on: noop },
      sensors: { status: () => w.sensorState!, on(fn: () => void) { w.updateSensors = fn; return () => {}; }, stopAll() {
        w.disposedSensors = (w.disposedSensors ?? 0) + 1; w.sensorState = { active: [], pending: [] }; w.updateSensors?.();
      } },
    };
    w.api = api;
    w.mount = () => { w.disposeUtility = w.Layout!.mountUtility(api as unknown as Parameters<LayoutGlobal['mountUtility']>[0]); };
    // The page's one conversation: an in-memory agent pipe the chat reads and writes like a page log
    w.installPipe = ({ title, sink }: { title?: string; sink?: unknown[] } = {}) => {
      const self = 'e'.repeat(64);
      const keys: Record<string, string> = { atlas: 'a'.repeat(64), scout: 'b'.repeat(64) };
      let messages: LayoutPipeMessage[] = [];
      const waiters = new Set<() => void>();
      const changed = () => { for (const wake of [...waiters]) wake(); };
      const op = (operationId: string) => ({ operationId, materialized: async () => ({ outcome: 'accepted' }) });
      const stored = new Set<string>();
      const backend = {
        identity: { publicKey: self },
        status: { phase: 'ready', keyState: 'ready', canAuthor: true, canAuthorData: true, connectedPeers: 1 },
        onStatus: () => () => {},
        describe: () => ({ commands: ['agentMessage', 'agentReceipt', 'agentReaction', 'agentDecide', 'agentRoom'], queries: ['agentFeed'] }),
        async query() { return { value: { messages, activity: [], receipts: {}, controls: {} } }; },
        async command(name: string, input: { to?: string[]; text?: string; room?: string; inReplyTo?: { author: string; operationId: string } }, { operationId }: { operationId: string }) {
          if (name === 'agentMessage') {
            sink?.push(JSON.parse(JSON.stringify(input)));
            stored.add(operationId);
            messages = [...messages, { author: self, operationId, channel: 'chat', to: input.to ?? [], text: input.text ?? '', atMs: Date.now(), ...(input.room ? { room: input.room } : {}), ...(input.inReplyTo ? { inReplyTo: input.inReplyTo } : {}) }];
            setTimeout(changed, 0);
          }
          return op(operationId);
        },
        operations: { retry: async (id: string) => stored.has(id) ? op(id) : null },
        async *changes({ signal }: { signal?: AbortSignal } = {}) {
          while (!signal?.aborted) {
            await new Promise<void>(resolve => { const wake = () => { waiters.delete(wake); resolve(); }; waiters.add(wake); signal?.addEventListener('abort', wake, { once: true }); });
            if (signal?.aborted) return;
            yield { kind: 'change' };
          }
        },
      };
      // Show a conversation given as chat rows: my rows are mine, an agent's are signed by its key
      w.pipe = {
        show(rows: LayoutPipeRow[]) {
          messages = rows.map((row, i) => ({
            author: row.isSelf ? self : row.role === 'agent' ? keys[row.senderHandle ?? ''] ?? 'c'.repeat(64) : 'd'.repeat(64),
            operationId: row.id, channel: 'chat', to: [], text: row.text, atMs: 1_700_000_000_000 + i * 60_000,
            ...(row.replyTo ? { inReplyTo: { author: rows.find(r => r.id === row.replyTo)?.isSelf ? self : 'a'.repeat(64), operationId: row.replyTo } } : {}),
          }));
          changed();
        },
      };
      api.application = { available: true, backend };
      w.disposeUtility?.();
      w.mount?.();
      if (title) chatStore.api.configure({ title });
    };
    w.mount();
    const tabs: Array<string | null> = [];
    w.tabs = tabs;
    document.querySelectorAll('#tabs button').forEach(button => button.addEventListener('click', () => tabs.push(button.textContent)));
  });
}

/** The page's agents, so the conversation knows @atlas's key as an agent's. */
async function routeRoster(page: Page) {
  await page.route('https://layout.test/_tendril/agents', route => route.fulfill({ json: {
    primary_agent_id: 'ag_atlas', can_manage: true, viewer: { role: 'owner', handle: 'alex' },
    people: [{ id: 'acc_alex', handle: 'alex', role: 'owner', is_self: true }],
    agents: [{ id: 'ag_atlas', handle: 'atlas', bio: 'Planner', public_key: 'a'.repeat(64), kind: 'workspace', is_primary: true, granted_at: 1 }],
  } }));
}

async function geometry(page: Page) {
  return page.evaluate(() => {
    const bar = document.querySelector('tendril-utility')!.shadowRoot!.querySelector('nav')!.getBoundingClientRect();
    const style = getComputedStyle(document.documentElement);
    const voice = document.querySelector('tendril-voice-controls')?.getBoundingClientRect();
    return { width: bar.width, height: bar.height, top: bar.top, bottom: bar.bottom, right: bar.right,
      publishedWidth: parseFloat(style.getPropertyValue('--tendril-utility-width')),
      publishedHeight: parseFloat(style.getPropertyValue('--tendril-utility-height')), voiceBottom: voice?.bottom };
  });
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 320, height: 568 }]) {
  test('bottom tabs remain tappable with declared clearance at ' + viewport.width + '×' + viewport.height, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await fixture(page);
    await expect.poll(async () => (await geometry(page)).publishedHeight).toBe(54);
    const original = await geometry(page);
    expect(original.bottom).toBe(viewport.height - 12);
    await page.screenshot({ path: testInfo.outputPath('before-clearance.png') });
    await page.addStyleTag({ content: ':root{--tendril-utility-inset-bottom:calc(64px + env(safe-area-inset-bottom) + 8px);--tendril-utility-inset-right:20px}' });
    const positioned = await geometry(page);
    expect(positioned.bottom).toBeCloseTo(viewport.height - 72, 2);
    expect(positioned.right).toBeCloseTo(viewport.width - 20, 2);
    expect(positioned.publishedWidth).toBeCloseTo(positioned.width, 3);
    for (const name of ['Overview', 'Notes', 'Machines', 'More']) await page.getByRole('button', { name, exact: true }).click();
    expect(await page.evaluate(() => (window as LayoutWindow).tabs)).toEqual(['Overview', 'Notes', 'Machines', 'More']);
    await page.screenshot({ path: testInfo.outputPath('after-clearance.png') });

    const options = page.getByRole('button', { name: 'Page options', exact: true });
    await options.focus(); await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: 'Page utility layout' })).toBeFocused();
    const utility = await page.locator('tendril-utility').boundingBox();
    expect(utility!.y).toBeGreaterThanOrEqual(11);
    expect(utility!.x).toBeGreaterThanOrEqual(11);
    expect(utility!.y + utility!.height).toBeLessThanOrEqual(viewport.height - 72);
    await page.keyboard.press('Escape'); await expect(options).toBeFocused();
  });
}

test('geometry tracks wrapped sensors and the voice dock follows changes without hiding Stop', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await fixture(page);
  await page.addStyleTag({ content: ':root{--tendril-utility-inset-bottom:72px;--tendril-utility-inset-right:20px}' });
  await page.evaluate(() => {
    const w = window as LayoutWindow;
    w.voice = w.Layout!.mountVoiceControls(w.api as unknown as Parameters<LayoutGlobal['mountVoiceControls']>[0]);
    w.sensorState = { active: [], pending: [], resources: [{ kind: 'camera', state: 'active', label: 'Front camera observation stream' },
      { kind: 'location', state: 'pending', label: 'Precise location for this observation' }] };
    w.updateSensors?.();
  });
  await expect.poll(async () => { const box = await geometry(page); return box.publishedHeight === box.height && box.height > 54; }).toBe(true);
  let box = await geometry(page);
  expect(box.voiceBottom).toBeCloseTo(box.top - 10, 3);
  await page.getByRole('button', { name: 'Voice', exact: true }).click();
  const voice = await page.locator('tendril-voice-controls').boundingBox();
  expect(voice!.y).toBeGreaterThanOrEqual(11);
  await page.getByRole('button', { name: 'Close voice input' }).click();
  await page.setViewportSize({ width: 320, height: 568 });
  await expect.poll(async () => { const current = await geometry(page); return current.publishedHeight === current.height && current.publishedWidth === current.width; }).toBe(true);
  box = await geometry(page); expect(box.voiceBottom).toBeCloseTo(box.top - 10, 3);
  await page.getByRole('button', { name: 'Voice', exact: true }).click();
  expect((await page.locator('tendril-voice-controls').boundingBox())!.y).toBeGreaterThanOrEqual(11);
  await page.getByRole('button', { name: 'Close voice input' }).click();
  await page.getByRole('button', { name: /^Stop Front camera/ }).click();
  expect(await page.evaluate(() => (window as LayoutWindow).disposedSensors)).toBe(1);
  await expect.poll(async () => (await geometry(page)).publishedHeight).toBe(54);
  box = await geometry(page); expect(box.voiceBottom).toBeCloseTo(box.top - 10, 3);
});

for (const width of [320]) {
  test(`sharing retains a selectable link when clipboard is denied at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 800 }); await fixture(page);
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'share', { configurable: true, value: undefined });
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw Error('denied'); } } });
      const w = window as LayoutWindow; w.disposeUtility?.(); w.mount?.();
    });
    await page.getByRole('button', { name: 'Page options', exact: true }).click();
    await page.getByRole('button', { name: /Share & invite/ }).click();
    await page.getByRole('button', { name: 'Copy page link', exact: true }).click();
    const fallback = page.getByRole('textbox', { name: 'Link to copy', exact: true });
    await expect(fallback).toHaveValue('https://layout.test/');
    await expect(fallback).toBeFocused();
    expect(await fallback.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd])).toEqual([0, 'https://layout.test/'.length]);
    await page.screenshot({ path: testInfo.outputPath('share-clipboard-fallback.png') });
  });

  test(`sharing can revoke expired links, approve pending guests, and create labelled invites at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 800 }); await fixture(page);
    const links = [{ id: 'expired', url: 'https://layout.test/old/', role: 'display', label: 'Old tablet', expires_at: 1 }];
    const guests = [{ account_id: 'acc_1', link_id: 'l_guest', created_at: Date.now(), email: 'sam@example.com' }];
    let createdBody: unknown;
    let approvedGuest = false;
    await page.route('https://layout.test/_tendril/links**', async route => {
      const request = route.request();
      if (request.method() === 'DELETE') { links.splice(0); await route.fulfill({ status: 204 }); return; }
      if (request.method() === 'POST') {
        createdBody = request.postDataJSON();
        const link = { id: 'new', url: 'https://layout.test/guest/', ...request.postDataJSON(), expires_at: null };
        links.push(link); await route.fulfill({ status: 201, json: link }); return;
      }
      await route.fulfill({ json: { name: 'Test page', links } });
    });
    await page.route('https://layout.test/_tendril/guests**', async route => {
      if (route.request().url().endsWith('/approve')) {
        approvedGuest = true; guests.splice(0); await route.fulfill({ json: { ok: true } }); return;
      }
      await route.fulfill({ json: { guests } });
    });
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'share', { configurable: true, value: undefined });
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } });
      const w = window as LayoutWindow; w.disposeUtility?.(); w.mount?.();
    });
    await page.getByRole('button', { name: 'Page options', exact: true }).click();
    await page.getByRole('button', { name: /Share & invite/ }).click();
    await page.getByRole('tab', { name: /Links/ }).click();
    await expect(page.getByText('sam@example.com')).toBeVisible();
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect.poll(() => approvedGuest).toBe(true);
    await expect(page.getByText('Old tablet', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Copy', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: 'Revoke', exact: true }).click();
    await expect(page.getByText('Old tablet', { exact: true })).toHaveCount(0);
    await page.getByRole('tab', { name: 'Invite person', exact: true }).click();
    await page.getByRole('textbox', { name: 'Invite label (optional)', exact: true }).fill('Tablet visitor');
    await page.getByRole('button', { name: '24 hours', exact: true }).click();
    await page.getByRole('button', { name: 'Create invite link', exact: true }).click();
    await expect.poll(() => createdBody).toEqual({ role: 'guest', label: 'Tablet visitor', expires_in: 86400 });
    await expect(page.getByText('Link created and copied to clipboard.', { exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('share-invite-created.png') });
  });

  test(`Agents & MCP modal grants account agents and generates one-time join codes at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 800 }); await fixture(page);
    const posted: unknown[] = [];
    let joinRequested = 0;
    await page.route('https://layout.test/_tendril/links**', route => route.fulfill({ json: { name: 'Test page', links: [] } }));
    await page.route('https://layout.test/_tendril/agents/join', async route => {
      joinRequested++;
      await route.fulfill({ status: 201, json: {
        code: 'tj_' + 'a'.repeat(26),
        expires_at: Date.now() + 600_000,
        blurb: 'Paste this to connect your agent with code tj_' + 'a'.repeat(26),
        command: 'tendril join https://layout.test/ --code tj_' + 'a'.repeat(26) + ' --handle <handle>',
      } });
    });
    await page.route('https://layout.test/_tendril/agents', async route => {
      if (route.request().method() === 'POST') { posted.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true } }); }
      await route.fulfill({ json: {
        primary_agent_id: 'ag_' + 'a'.repeat(26),
        can_manage: true,
        dashboard: 'https://tendriller.dev/dashboard#agents',
        connections: 'https://tendriller.dev/connections',
        platforms: 'https://tendriller.dev/agents',
        agents: [{ id: 'ag_' + 'a'.repeat(26), handle: 'builder', bio: '', public_key: 'a'.repeat(64), kind: 'workspace', is_primary: true, granted_at: 1 }],
        account_agents: [
          { id: 'ag_' + 'a'.repeat(26), handle: 'builder', bio: '', granted: true },
          { id: 'ag_' + 'b'.repeat(26), handle: 'reviewer', bio: '', granted: false },
        ],
      } });
    });
    await page.evaluate(() => { const w = window as LayoutWindow; w.disposeUtility?.(); w.mount?.(); });
    await page.getByRole('button', { name: 'Page options', exact: true }).click();
    await page.getByRole('button', { name: /Agents & MCP/ }).click();
    await page.getByRole('tab', { name: 'Add agent', exact: true }).click();
    await expect(page.getByRole('checkbox', { name: '@builder', exact: true })).toBeChecked();
    const reviewer = page.getByRole('checkbox', { name: '@reviewer', exact: true });
    await expect(reviewer).not.toBeChecked();
    await reviewer.check();
    await expect.poll(() => posted).toEqual([{ agent: 'ag_' + 'b'.repeat(26), granted: true, role: 'participant' }]);
    await expect(page.getByText('@reviewer can now maintain, publish & chat on this page.', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Generate & copy agent invite', exact: true }).click();
    await expect.poll(() => joinRequested).toBe(1);
    await expect(page.getByText('tj_' + 'a'.repeat(26)).first()).toBeVisible();
    await page.getByRole('button', { name: 'CLI commands', exact: true }).click();
    await expect(page.getByText(/tendril join https:\/\/layout\.test\/ --code/)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Manage account agents', exact: true })).toHaveAttribute('href', 'https://tendriller.dev/dashboard#agents');
    await page.screenshot({ path: testInfo.outputPath('agent-grants.png') });
  });
}

test('Talk button glows on incoming messages, opens modal chat with agent & user handles, @mention autocomplete, and quick voice/wake-word config', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page);
  await page.route('https://layout.test/_tendril/agents', route => route.fulfill({ json: {
    primary_agent_id: 'ag_atlas',
    can_manage: true,
    viewer: { role: 'owner', handle: 'alex' },
    people: [
      { id: 'acc_alex', handle: 'alex', role: 'owner', is_self: true },
      { id: 'acc_sam', handle: 'sam', role: 'guest', is_self: false },
    ],
    agents: [
      { id: 'ag_atlas', handle: 'atlas', bio: 'Planner', public_key: 'a'.repeat(64), kind: 'workspace', is_primary: true, granted_at: 1 },
      { id: 'ag_scout', handle: 'scout', bio: 'Research', public_key: 'b'.repeat(64), kind: 'workspace', is_primary: false, granted_at: 2 },
    ],
  } }));
  await page.evaluate(() => {
    const w = window as LayoutWindow;
    w.sent = [];
    w.installPipe?.({ title: 'Workspace chat', sink: w.sent });
    w.pipe?.show([
      { id: 'm1', role: 'user', senderHandle: 'alex', senderRole: 'owner', isSelf: true, text: 'Hello @atlas' },
    ]);
  });
  // The first conversation the chat reads is history; what arrives after it is new
  await page.waitForFunction(() => (window as LayoutWindow).chatStore?.api.snapshot().messages.length === 1);
  await page.evaluate(() => {
    const w = window as LayoutWindow;
    w.pipe?.show([
      { id: 'm1', role: 'user', senderHandle: 'alex', senderRole: 'owner', isSelf: true, text: 'Hello @atlas' },
      { id: 'm2', role: 'agent', senderHandle: 'atlas', isPrimary: true, text: 'Hi @alex, ready to help!' },
    ]);
  });
  const talkBtn = page.getByRole('button', { name: 'Talk to assistant', exact: true });
  await expect(talkBtn).toHaveAttribute('data-glow', 'true');
  await expect(talkBtn).toContainText('1');
  await page.screenshot({ path: testInfo.outputPath('dock-talk-glow.png') });

  await talkBtn.click();
  await expect(talkBtn).toHaveAttribute('data-glow', 'false');
  const dialog = page.getByRole('dialog', { name: 'Assistant' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('@alex');
  await expect(dialog).toContainText('@atlas');

  // Mention autocomplete includes both agents and human users
  const input = dialog.getByRole('textbox', { name: 'Message', exact: true });
  await input.fill('@sa');
  const listbox = dialog.getByRole('listbox', { name: 'Mention an agent or person' });
  await expect(listbox).toBeVisible();
  await expect(listbox).toContainText('@sam');
  await input.press('Enter');
  await expect(input).toHaveValue('@sam ');
  await input.fill('@scout check this');
  await input.press('Enter');
  expect(await page.evaluate(() => (window as LayoutWindow).sent)).toEqual([
    expect.objectContaining({ text: '@scout check this' }),
  ]);

  // Quick config drawer exposes handle, voice, and wake word settings
  await dialog.getByRole('button', { name: 'Voice and chat settings', exact: true }).click();
  await expect(dialog.getByLabel('Wake phrase menu', { exact: true })).toHaveValue('hey_jarvis');
  await expect(dialog.getByLabel('Your chat handle', { exact: true })).toHaveValue('alex');
  await page.screenshot({ path: testInfo.outputPath('chat-modal-mobile.png') });
});

test('desktop chat icon hover-expands to reveal mic without shifting, supporting hold-to-talk and tap-to-toggle', async ({ page }, testInfo) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 1280, height: 800 });
  await fixture(page);
  await page.route('https://layout.test/voice-fixture.mjs', route => route.fulfill({
    contentType: 'text/javascript',
    body: `export function createVoice(runtime, handlers) {
      let recording = false;
      window.__holdVoiceEvents = [];
      return {
        get speaking() { return false; },
        get listening() { return recording; },
        get muted() { return true; },
        language() {},
        setAsrEngine() {}, setBargeIn() {}, interruptOutput() {}, beginSpeechStream() { return null; },
        async startCapture() {
          recording = true;
          window.__holdVoiceEvents.push('start');
          handlers.status({ kind: 'capture', state: 'recording', message: 'Listening…' });
          handlers.level?.(0.6);
        },
        finishCapture() {
          recording = false;
          window.__holdVoiceEvents.push('finish');
          handlers.status({ kind: 'capture', state: 'idle' });
          handlers.transcript('Check the greenhouse sensors');
        },
        cancelCapture() { recording = false; handlers.status({ kind: 'capture', state: 'idle' }); },
        stop() { recording = false; },
        mute() {},
        dispose() { recording = false; },
      };
    }`,
  }));
  await page.evaluate(() => {
    const w = window as LayoutWindow;
    w.voiceSent = [];
    w.api!.loadVoice = () => import('https://layout.test/voice-fixture.mjs' as string);
    w.installPipe?.({ title: 'Dark chat', sink: w.voiceSent });
  });
  const talkBtn = page.getByRole('button', { name: 'Talk to assistant', exact: true });
  const voiceBtn = page.getByRole('button', { name: 'Voice input', exact: true });

  // At rest on desktop: chat icon is 44px and mic is collapsed inside .voice-reveal
  const talkBefore = (await talkBtn.boundingBox())!;
  expect(talkBefore.width).toBeGreaterThanOrEqual(42);
  const voiceCollapsed = await page.evaluate(() => {
    const el = document.querySelector('tendril-utility')?.shadowRoot?.querySelector('.voice-reveal') as HTMLElement | null;
    return el ? el.getBoundingClientRect().width : -1;
  });
  expect(voiceCollapsed).toBe(0);
  await page.screenshot({ path: testInfo.outputPath('dock-desktop-rest.png') });

  // Hovering the chat button expands the mic inward (left) without shifting the chat button under the pointer
  await talkBtn.hover();
  await expect.poll(async () => {
    const box = await voiceBtn.boundingBox();
    return box ? box.width : 0;
  }).toBeGreaterThanOrEqual(40);
  const talkAfter = (await talkBtn.boundingBox())!;
  expect(Math.abs(talkAfter.x - talkBefore.x)).toBeLessThan(1);
  await page.screenshot({ path: testInfo.outputPath('dock-desktop-hover-expand.png') });

  // 1) Press-and-hold on the revealed mic button -> push-to-talk
  const vBox = (await voiceBtn.boundingBox())!;
  await page.mouse.move(vBox.x + vBox.width / 2, vBox.y + vBox.height / 2);
  await page.mouse.down();
  const stopVoiceBtn = page.getByRole('button', { name: 'Finish voice input', exact: true });
  await expect(stopVoiceBtn).toHaveAttribute('data-recording', 'true');
  await expect(page.getByText('Listening… release to send')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('hold-to-talk-dark.png') });
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => (window as LayoutWindow).voiceSent)).toEqual([
    expect.objectContaining({ text: 'Check the greenhouse sensors' }),
  ]);

  // 2) Quick tap/click on the mic button -> tap-to-toggle recording
  await talkBtn.hover();
  await expect.poll(async () => (await voiceBtn.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(40);
  await voiceBtn.click();
  await expect(stopVoiceBtn).toHaveAttribute('data-recording', 'true');
  await expect(page.getByText('Listening… tap mic to send')).toBeVisible();
  // Move pointer away: recording state keeps the mic stop button expanded and reachable
  await page.mouse.move(10, 10);
  await expect.poll(async () => (await stopVoiceBtn.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(40);
  await stopVoiceBtn.click();
  await expect.poll(() => page.evaluate(() => (window as LayoutWindow).voiceSent?.length)).toBe(2);
  expect(await page.evaluate(() => (window as LayoutWindow).__holdVoiceEvents)).toEqual(['start', 'finish', 'start', 'finish']);

  await page.getByRole('button', { name: 'Page options', exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath('options-menu-dark.png') });
});

test('toggling spoken replies in chat modal speaks new agent messages and supports reading a reply aloud', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await fixture(page);
  await page.route('https://layout.test/voice-speak-fixture.mjs', route => route.fulfill({
    contentType: 'text/javascript',
    body: `export function createVoice(runtime, handlers) {
      let enabled = false;
      window.__spoken = [];
      return {
        get speaking() { return false; },
        get listening() { return false; },
        get muted() { return !enabled; },
        language() {},
        setAsrEngine() {}, setBargeIn() {}, interruptOutput() {}, beginSpeechStream() { return null; },
        async enableOutput() { enabled = true; return true; },
        mute() { enabled = false; },
        speak(text) {
          if (!enabled) return;
          window.__spoken.push(text);
          handlers.status({ kind: 'output', state: 'speaking', speaking: true });
          setTimeout(() => handlers.status({ kind: 'output', state: 'idle', speaking: false, completed: true }), 10);
        },
        stop() {},
        dispose() {},
      };
    }`,
  }));
  await routeRoster(page);
  await page.evaluate(() => {
    const w = window as LayoutWindow;
    w.api!.loadVoice = () => import('https://layout.test/voice-speak-fixture.mjs' as string);
    w.installPipe?.({ title: 'Voice chat' });
    w.pipe?.show([
      { id: 'm1', role: 'agent', senderHandle: 'atlas', text: 'Earlier message before speaker enabled.' },
    ]);
  });

  await page.getByRole('button', { name: 'Talk to assistant', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Assistant' });
  const speakerBtn = dialog.getByRole('button', { name: 'Toggle spoken replies', exact: true });
  await speakerBtn.click();
  await expect(speakerBtn).toHaveAttribute('aria-pressed', 'true');
  // Historical message should NOT auto-replay just from toggling on
  expect(await page.evaluate(() => (window as LayoutWindow).__spoken)).toEqual([]);

  // New arriving agent reply IS spoken aloud automatically
  await page.evaluate(() => {
    const w = window as LayoutWindow;
    w.pipe?.show([
      { id: 'm1', role: 'agent', senderHandle: 'atlas', text: 'Earlier message before speaker enabled.' },
      { id: 'm2', role: 'agent', senderHandle: 'atlas', text: 'Greenhouse temperature is 22 degrees.' },
    ]);
  });
  await expect.poll(() => page.evaluate(() => (window as LayoutWindow).__spoken)).toEqual([
    'Greenhouse temperature is 22 degrees.',
  ]);

  // Clicking the per-message Read reply aloud button speaks that specific message on demand
  await dialog.getByRole('button', { name: 'Read reply aloud', exact: true }).first().click();
  await expect.poll(() => page.evaluate(() => (window as LayoutWindow).__spoken)).toEqual([
    'Greenhouse temperature is 22 degrees.',
    'Earlier message before speaker enabled.',
  ]);

  // Turning speaker off stops further automatic speech
  await speakerBtn.click();
  await expect(speakerBtn).toHaveAttribute('aria-pressed', 'false');
  await page.evaluate(() => {
    const w = window as LayoutWindow;
    w.pipe?.show([
      { id: 'm1', role: 'agent', senderHandle: 'atlas', text: 'Earlier message before speaker enabled.' },
      { id: 'm2', role: 'agent', senderHandle: 'atlas', text: 'Greenhouse temperature is 22 degrees.' },
      { id: 'm3', role: 'agent', senderHandle: 'atlas', text: 'Should stay silent.' },
    ]);
  });
  await page.waitForTimeout(40);
  expect(await page.evaluate(() => (window as LayoutWindow).__spoken)).toEqual([
    'Greenhouse temperature is 22 degrees.',
    'Earlier message before speaker enabled.',
  ]);
});

test('tapping outside closes Page options and chat composer merges Stop+Send vs Done by voice mode', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await fixture(page);
  await page.route('https://layout.test/voice-composer-fixture.mjs', route => route.fulfill({
    contentType: 'text/javascript',
    body: `export function createVoice(runtime, handlers) {
      let n = 0;
      return {
        get speaking() { return false; },
        get listening() { return false; },
        get muted() { return true; },
        language() {},
        setAsrEngine() {}, setBargeIn() {}, interruptOutput() {}, beginSpeechStream() { return null; },
        async startCapture() {
          handlers.status({ kind: 'capture', state: 'recording', message: 'Listening…' });
          handlers.level?.(0.55);
        },
        finishCapture() {
          handlers.status({ kind: 'capture', state: 'idle' });
          handlers.transcript(++n === 1 ? 'Water the tomatoes' : 'Draft note to review');
        },
        cancelCapture() { handlers.status({ kind: 'capture', state: 'idle' }); },
        stop() {},
        mute() {},
        dispose() {},
      };
    }`,
  }));
  await page.evaluate(() => {
    const w = window as LayoutWindow;
    w.sentMsgs = [];
    w.api!.loadVoice = () => import('https://layout.test/voice-composer-fixture.mjs' as string);
    w.installPipe?.({ title: 'Clean chat', sink: w.sentMsgs });
  });

  // 1) Tapping anywhere else on the page closes the Page options popover
  await page.getByRole('button', { name: 'Page options', exact: true }).click();
  await expect(page.locator('#page-options')).toBeVisible();
  await page.mouse.click(40, 40);
  await expect(page.locator('#page-options')).toBeHidden();

  // 2) Open chat modal: empty input shows primary Mic and hides disabled Send
  await page.getByRole('button', { name: 'Talk to assistant', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Assistant' });
  await expect(dialog.getByRole('button', { name: 'Send message', exact: true })).toBeHidden();
  const micBtn = dialog.getByRole('button', { name: 'Tap or hold to speak', exact: true });
  await expect(micBtn).toBeVisible();

  // Typing reveals Send
  const input = dialog.getByRole('textbox', { name: 'Message', exact: true });
  await input.fill('Hello');
  await expect(dialog.getByRole('button', { name: 'Send message', exact: true })).toBeVisible();
  await input.fill('');
  await expect(dialog.getByRole('button', { name: 'Send message', exact: true })).toBeHidden();

  // 3) Recording in default "Send immediately" mode merges Stop + Send into one button
  await micBtn.click();
  const stopAndSend = dialog.getByRole('button', { name: 'Stop and send voice message', exact: true });
  await expect(stopAndSend).toBeVisible();
  await expect(stopAndSend).toContainText('Send');
  await page.screenshot({ path: testInfo.outputPath('chat-composer-voice-send.png') });
  await stopAndSend.click();
  await expect.poll(() => page.evaluate(() => (window as LayoutWindow).sentMsgs)).toEqual([
    expect.objectContaining({ text: 'Water the tomatoes' }),
  ]);

  // 4) Switching to "Review in box" mode shows "Done" button and puts transcript into textarea
  await dialog.getByRole('button', { name: 'Voice and chat settings', exact: true }).click();
  await dialog.getByRole('radio', { name: 'Review in box', exact: true }).click();
  await dialog.getByRole('button', { name: 'Voice and chat settings', exact: true }).click();
  await micBtn.click();
  const stopToDraft = dialog.getByRole('button', { name: 'Stop dictating to draft', exact: true });
  await expect(stopToDraft).toBeVisible();
  await expect(stopToDraft).toContainText('Done');
  await page.screenshot({ path: testInfo.outputPath('chat-composer-voice-draft.png') });
  await stopToDraft.click();
  await expect(input).toHaveValue('Draft note to review');
  expect(await page.evaluate(() => (window as LayoutWindow).sentMsgs?.length)).toBe(1);
});

test('mobile full-screen chat tracks visualViewport when soft keyboard opens without hiding feed or composer', async ({ browser }, testInfo) => {
  const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  try {
    await fixture(page);
    await page.evaluate(() => {
      const w = window as LayoutWindow;
      w.installPipe?.({ title: 'Mobile chat' });
      w.pipe?.show([
        { id: 'm1', role: 'user', senderHandle: 'alex', isSelf: true, text: 'First check-in' },
        { id: 'm2', role: 'agent', senderHandle: 'atlas', isPrimary: true, text: 'Everything looks steady.' },
        { id: 'm3', role: 'user', senderHandle: 'alex', isSelf: true, text: 'How is the soil moisture?' },
        { id: 'm4', role: 'agent', senderHandle: 'atlas', isPrimary: true, text: 'Zone B is at 48% and healthy.' },
      ]);
    });

    // Opening chat on touch mobile must NOT force-focus the textarea (so keyboard doesn't slam open)
    await page.getByRole('button', { name: 'Talk to assistant', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Assistant' });
    await expect(dialog).toBeVisible();
    const focusedTag = await page.evaluate(() => {
      const root = document.querySelector('tendril-utility')?.shadowRoot;
      return root?.activeElement?.tagName.toLowerCase() ?? '';
    });
    expect(focusedTag).not.toBe('textarea');

    // Full-screen on mobile: fills viewport edge-to-edge
    const fullBox = (await dialog.boundingBox())!;
    expect(fullBox.width).toBeCloseTo(390, 0);
    expect(fullBox.height).toBeCloseTo(844, 0);
    expect(fullBox.y).toBeCloseTo(0, 0);
    await page.screenshot({ path: testInfo.outputPath('chat-mobile-fullscreen.png') });

    // Simulate iOS Safari soft keyboard opening (layout stays 844px, visualViewport shrinks to 460px shifted down 40px)
    await page.evaluate(() => {
      const fakeVv = Object.assign(new EventTarget(), { width: 390, height: 460, offsetTop: 40, offsetLeft: 0 });
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: fakeVv });
      // Re-mount utility with the simulated visualViewport so listener binds cleanly
      const w = window as LayoutWindow;
      w.disposeUtility?.();
      w.mount?.();
    });
    await page.getByRole('button', { name: 'Talk to assistant', exact: true }).click();
    const kbDialog = page.getByRole('dialog', { name: 'Assistant' });
    await expect(kbDialog).toBeVisible();
    const kbBox = (await kbDialog.boundingBox())!;
    const composerBox = (await kbDialog.getByRole('textbox', { name: 'Message', exact: true }).boundingBox())!;
    const msgBox = (await kbDialog.getByText('Zone B is at 48% and healthy.').boundingBox())!;
    // Modal locks directly to the visible visualViewport band [40 .. 500]
    expect(kbBox.y).toBeCloseTo(40, 1);
    expect(kbBox.height).toBeCloseTo(460, 1);
    // Latest agent message AND composer are both fully visible inside the 460px visible band
    expect(msgBox.y).toBeGreaterThanOrEqual(kbBox.y + 40);
    expect(msgBox.y + msgBox.height).toBeLessThanOrEqual(composerBox.y + 4);
    expect(composerBox.y + composerBox.height).toBeLessThanOrEqual(kbBox.y + kbBox.height);
    // Input font-size is >= 16px on mobile to prevent iOS Safari focus-zoom
    const inputFont = await kbDialog.getByRole('textbox', { name: 'Message', exact: true }).evaluate(el => parseFloat(getComputedStyle(el).fontSize));
    expect(inputFont).toBeGreaterThanOrEqual(16);
    await page.screenshot({ path: testInfo.outputPath('chat-mobile-keyboard-open.png') });
  } finally {
    await context.close();
  }
});

test('failed voice send on ENDPOINT_CLOSED preserves transcript without overwriting draft and reuses operationId on retry', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await fixture(page);
  await page.route('https://layout.test/voice-endpoint-closed.mjs', route => route.fulfill({
    contentType: 'text/javascript',
    body: `export function createVoice(runtime, handlers) {
      return {
        get speaking() { return false; },
        get listening() { return false; },
        get muted() { return true; },
        language() {},
        setAsrEngine() {}, setBargeIn() {}, interruptOutput() {}, beginSpeechStream() { return null; },
        async startCapture() { handlers.status({ kind: 'capture', state: 'recording' }); },
        finishCapture() {
          handlers.status({ kind: 'capture', state: 'idle' });
          handlers.transcript('Dictated check-in note');
        },
        cancelCapture() { handlers.status({ kind: 'capture', state: 'idle' }); },
        stop() {},
        mute() {},
        dispose() {},
      };
    }`,
  }));
  await page.evaluate(() => {
    const w = window as LayoutWindow;
    w.api!.loadVoice = () => import('https://layout.test/voice-endpoint-closed.mjs' as string);
    const submitted: LayoutSubmittedOp[] = [];
    const storedEvents: LayoutPipeMessage[] = [];
    w.submitted = submitted;
    w.storedEvents = storedEvents;
    w.failNextSubmit = true;
    w.api!.application = {
      available: true,
      backend: {
        status: { canAuthor: true, phase: 'ready', connectedPeers: 0 },
        onStatus() { return () => {}; },
        describe: () => ({ commands: ['agentMessage'], queries: ['agentFeed'] }),
        async query(name: string) {
          if (name !== 'agentFeed') throw new Error('unexpected query');
          return { value: { messages: storedEvents, activity: [], receipts: {} } };
        },
        operations: {
          get: () => null,
          async retry(id: string) {
            if (!storedEvents.some(m => m.operationId === id)) throw Object.assign(new Error('OPERATION_UNKNOWN'), { code: 'OPERATION_UNKNOWN' });
            return { id, operationId: id, stored: true };
          },
          async *subscribe() {},
        },
        async *changes() { /* idle */ },
        async command(name: string, payload: { to?: string[]; text?: string }, opts: { operationId: string }) {
          submitted.push({ name, payload: payload as Record<string, unknown>, operationId: opts?.operationId });
          if (w.failNextSubmit) {
            w.failNextSubmit = false;
            throw Object.assign(new Error('ENDPOINT_CLOSED'), { code: 'ENDPOINT_CLOSED' });
          }
          storedEvents.push({ author: '00'.repeat(32), operationId: opts.operationId, atMs: Date.now(), channel: 'chat', to: payload.to, text: payload.text ?? '' });
          return { id: opts.operationId, operationId: opts.operationId, stored: true };
        },
      },
    };
    // Re-mount so chatModal attaches to the installed application backend
    w.disposeUtility?.();
    w.mount?.();
  });

  // Trigger voice dictation from the dock while chat modal is closed -> fails with ENDPOINT_CLOSED
  const talkBtn = page.getByRole('button', { name: 'Talk to assistant', exact: true });
  await talkBtn.hover();
  const voiceBtn = page.getByRole('button', { name: 'Voice input', exact: true });
  await expect.poll(async () => (await voiceBtn.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(40);
  await voiceBtn.click();
  const stopVoiceBtn = page.getByRole('button', { name: 'Finish voice input', exact: true });
  await expect(stopVoiceBtn).toHaveAttribute('data-recording', 'true');
  await stopVoiceBtn.click();

  // Chat modal opens automatically with the preserved dictated transcript and clear ENDPOINT_CLOSED message
  const dialog = page.getByRole('dialog', { name: 'Assistant' });
  await expect(dialog).toBeVisible();
  const input = dialog.getByRole('textbox', { name: 'Message', exact: true });
  await expect(input).toHaveValue('Dictated check-in note');
  await expect(dialog).toContainText('endpoint closed');

  // Retrying without editing reuses the EXACT same operationId (no duplicate external effect)
  await dialog.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as LayoutWindow).submitted?.length)).toBe(2);
  const [firstOpId, secondOpId] = await page.evaluate(() => (window as LayoutWindow).submitted?.map(r => r.operationId) ?? []);
  expect(secondOpId).toBe(firstOpId);
  await expect(dialog).toContainText('Saved here');
});

test('voice review remains a draft after admission arrives, and a page notice gates the composer without losing it', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await fixture(page);
  await page.route('https://layout.test/voice-review-race.mjs', route => route.fulfill({
    contentType: 'text/javascript',
    body: `export function createVoice(runtime, handlers) {
      return {
        speaking: false, listening: false, muted: true,
        language() {},
        setAsrEngine() {}, setBargeIn() {}, interruptOutput() {}, beginSpeechStream() { return null; },
        async startCapture() { handlers.status({ kind: 'capture', state: 'recording' }); },
        finishCapture() {
          handlers.status({ kind: 'capture', state: 'working' });
          window.resolveTranscript = () => {
            handlers.status({ kind: 'capture', state: 'idle' });
            handlers.transcript('Review this transcript first');
          };
        },
        cancelCapture() { handlers.status({ kind: 'capture', state: 'idle' }); },
        stop() {},
        dispose() {},
      };
    }`,
  }));
  await page.evaluate(() => {
    const w = window as LayoutWindow, listeners = new Set<(status: unknown) => void>();
    const locked = { phase: 'ready', awaitingKeys: true, canAuthor: true, canAuthorData: true, keyState: 'missing-keys', connectedPeers: 1 };
    const backend = {
      status: locked,
      onStatus(fn: (status: unknown) => void) { listeners.add(fn); return () => listeners.delete(fn); },
      describe: () => ({ commands: ['agentMessage'], queries: ['agentFeed'] }),
      async query() { return { value: { messages: [], activity: [], receipts: {} } }; },
      operations: { retry: async () => null, async *subscribe() {} },
      async *changes() {},
      async command() { w.voiceSends = (w.voiceSends ?? 0) + 1; return { stored: true }; },
    };
    w.voiceSends = 0;
    w.setLocked = (isLocked: boolean) => {
      backend.status = isLocked ? locked : { ...locked, awaitingKeys: false, keyState: 'ready' };
      for (const fn of listeners) fn(backend.status);
    };
    w.api!.loadVoice = () => import('https://layout.test/voice-review-race.mjs' as string);
    w.api!.application = { available: true, backend };
    w.disposeUtility?.(); w.mount?.();
  });
  await page.getByRole('button', { name: 'Talk to assistant', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Assistant' });
  // The key is late, not just on its way
  await expect(dialog.getByText('Waiting for the page key.', { exact: false })).toBeVisible({ timeout: 10_000 });
  await dialog.getByRole('button', { name: 'Tap or hold to speak' }).click();
  const finish = dialog.getByRole('button', { name: 'Stop dictating to draft' });
  await expect(finish).toHaveAttribute('title', 'Stop recording and review in box');
  await finish.click();
  await page.evaluate(() => {
    const w = window as LayoutWindow;
    w.setLocked?.(false);
    w.resolveTranscript?.();
  });
  const box = dialog.getByRole('textbox', { name: 'Message', exact: true });
  const send = dialog.getByRole('button', { name: 'Send message', exact: true });
  await expect(box).toHaveValue('Review this transcript first');
  expect(await page.evaluate(() => (window as LayoutWindow).voiceSends)).toBe(0);
  await page.evaluate(() => (window as LayoutWindow).setLocked?.(true));
  await expect(send).toBeDisabled({ timeout: 10_000 });
  await expect(dialog.getByText('Waiting for the page key.', { exact: false })).toBeVisible();
  await page.evaluate(() => (window as LayoutWindow).setLocked?.(false));
  await expect(send).toBeEnabled();
  await expect(dialog.getByText('Waiting for the page key.', { exact: false })).toBeHidden();
  await expect(box).toHaveValue('Review this transcript first');
  // A page notice that disables the composer keeps the draft, and undoing it re-enables Send
  await page.evaluate(() => {
    const w = window as LayoutWindow;
    w.undoNotice = w.chatStore?.api.configure({ notice: { message: 'The room is paused.', disableComposer: true } });
  });
  await expect(send).toBeDisabled();
  await expect(box).toHaveValue('Review this transcript first');
  await page.evaluate(() => (window as LayoutWindow).undoNotice?.());
  await expect(send).toBeEnabled();
  expect(await page.evaluate(() => (window as LayoutWindow).voiceSends)).toBe(0);
});

test('the page options bar drags to any corner, snaps there, remembers it and still opens on a tap', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 800 }); await fixture(page);
  const options = page.getByRole('button', { name: 'Page options', exact: true });
  const box = async () => (await page.locator('tendril-utility').boundingBox())!;
  const start = await options.boundingBox();
  await page.mouse.move(start!.x + start!.width / 2, start!.y + start!.height / 2);
  await page.mouse.down();
  await page.mouse.move(60, 80, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => { const b = await box(); return b.x < 40 && b.y < 40; }).toBe(true);
  await expect(page.locator('#page-options')).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath('utility-top-left.png') });
  await options.click();
  await expect(page.locator('#page-options')).toBeVisible();
  expect((await page.locator('#page-options').boundingBox())!.y).toBeGreaterThan((await options.boundingBox())!.y);
  await page.screenshot({ path: testInfo.outputPath('utility-top-left-open.png') });
  await expect(page.getByRole('button', { name: 'Top left', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Bottom right', exact: true }).click();
  await expect.poll(async () => { const b = await box(); return b.x + b.width > 340 && b.y + b.height > 740; }).toBe(true);
  await page.getByRole('button', { name: 'Top right', exact: true }).click();
  await page.evaluate(() => { const w = window as LayoutWindow; w.disposeUtility?.(); w.mount?.(); });
  await expect.poll(async () => { const b = await box(); return b.x + b.width > 340 && b.y < 40; }).toBe(true);
});

test('Share & invite exposes optional Target view selector when facets are mounted and sends view in link creation', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  await fixture(page);
  const links: Array<Record<string, unknown>> = [];
  let postedBody: { role?: string; label?: string; view?: string } | null = null;
  await page.route('https://layout.test/_tendril/links**', async route => {
    const request = route.request();
    if (request.method() === 'POST') {
      postedBody = request.postDataJSON();
      const created = {
        id: 'lnk_view',
        url: `https://layout.test/kiosk/${postedBody?.view ? `?view=${postedBody.view}` : ''}`,
        role: postedBody?.role,
        label: postedBody?.label ?? null,
        view: postedBody?.view ?? null,
        expires_at: null,
      };
      links.push(created);
      await route.fulfill({ status: 201, json: created });
      return;
    }
    await route.fulfill({ json: { name: 'Board', links } });
  });
  await page.route('https://layout.test/_tendril/guests**', route => route.fulfill({ json: { guests: [] } }));
  await page.evaluate(() => {
    const w = window as LayoutWindow;
    Object.defineProperty(navigator, 'share', { configurable: true, value: undefined });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } });
    w.api!.publication.facets = [
      { id: 'workspace', title: 'Workspace', module: 'facets/workspace.mjs' },
      { id: 'kiosk', title: 'Wallboard', module: 'facets/kiosk.mjs' },
    ];
    w.disposeUtility?.();
    w.mount?.();
  });

  await page.getByRole('button', { name: 'Page options', exact: true }).click();
  await page.getByRole('button', { name: /Share & invite/ }).click();
  await page.getByRole('tab', { name: 'Invite person', exact: true }).click();

  const viewSelect = page.getByRole('combobox', { name: 'Target view (optional)', exact: true });
  await expect(viewSelect).toBeVisible();
  await viewSelect.selectOption('kiosk');
  await page.getByRole('button', { name: 'Create invite link', exact: true }).click();

  await expect.poll(() => postedBody).toEqual({ role: 'guest', view: 'kiosk', expires_in: 604800 });
  await page.getByRole('tab', { name: /Links/ }).click();
  await expect(page.getByText('View: kiosk', { exact: true })).toBeVisible();
});

test('voice recognition errors stay visible on dock tap, dock hold release, and inside chat modal with Retry and Dismiss', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await fixture(page);
  await page.route('https://layout.test/voice-error-fixture.mjs', route => route.fulfill({
    contentType: 'text/javascript',
    body: `export function createVoice(runtime, handlers) {
      window.__voiceAttempts = (window.__voiceAttempts || 0);
      return {
        get speaking() { return false; },
        get listening() { return false; },
        get muted() { return true; },
        language() {},
        setAsrEngine() {}, setBargeIn() {}, interruptOutput() {}, beginSpeechStream() { return null; },
        async startCapture() {
          window.__voiceAttempts++;
          if (window.__voiceAttempts <= 2) {
            handlers.status({ kind: 'capture', state: 'error', message: 'Speech speech code download failed (404: The runtime resource is not installed)' });
            return;
          }
          handlers.status({ kind: 'capture', state: 'recording', message: 'Listening…' });
        },
        finishCapture() { handlers.status({ kind: 'capture', state: 'idle' }); },
        cancelCapture() { handlers.status({ kind: 'capture', state: 'idle' }); },
        stop() {},
        mute() {},
        dispose() {},
      };
    }`,
  }));
  await page.evaluate(() => {
    const w = window as LayoutWindow;
    w.api!.loadVoice = () => import('https://layout.test/voice-error-fixture.mjs' as string);
  });

  // 1) Dock voice tap error stays visible in a persistent alert card instead of disappearing
  const talkBtn = page.getByRole('button', { name: 'Talk to assistant', exact: true });
  await talkBtn.hover();
  const voiceBtn = page.getByRole('button', { name: 'Voice input', exact: true });
  await expect.poll(async () => (await voiceBtn.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(40);
  await voiceBtn.click();
  const errorCard = page.getByRole('alert', { name: 'Voice error' });
  await expect(errorCard).toBeVisible();
  await expect(errorCard).toContainText('404: The runtime resource is not installed');
  await page.waitForTimeout(150);
  await expect(errorCard).toBeVisible();

  // Dismiss clears the dock error card
  await errorCard.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(errorCard).toBeHidden();

  // 2) Hold-to-talk error is NOT wiped when the user releases the pointer
  await talkBtn.hover();
  await expect.poll(async () => (await voiceBtn.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(40);
  const box = (await voiceBtn.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(360);
  await expect(errorCard).toBeVisible();
  await page.mouse.up();
  await page.waitForTimeout(100);
  await expect(errorCard).toBeVisible();
  await expect(errorCard).toContainText('404: The runtime resource is not installed');

  // Clicking Try again retries voice recognition and succeeds on attempt 3
  await errorCard.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(errorCard).toBeHidden();
  await expect(page.getByText(/tap mic to (send|review)/)).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();

  // 3) Chat modal mic error persists with Try again + Dismiss buttons
  await page.evaluate(() => { (window as LayoutWindow).__voiceAttempts = 0; });
  await page.getByRole('button', { name: 'Talk to assistant', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Assistant' });
  await dialog.getByRole('button', { name: 'Tap or hold to speak', exact: true }).click();
  const alertStrip = dialog.getByRole('alert');
  await expect(alertStrip).toBeVisible();
  await expect(alertStrip).toContainText('404: The runtime resource is not installed');
  await expect(alertStrip.getByRole('button', { name: 'Try again', exact: true })).toBeVisible();
  await alertStrip.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(alertStrip).toBeHidden();
});

test('voice generation pill and quick engine bar allow 1-tap activation, neural switching, and retry', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await fixture(page);
  await page.route('https://layout.test/voice-tts-bar-fixture.mjs', route => route.fulfill({
    contentType: 'text/javascript',
    body: `export function createVoice(runtime, handlers) {
      let enabled = false;
      window.__ttsEngines = [];
      window.__neuralAttempts = 0;
      return {
        get speaking() { return false; },
        get listening() { return false; },
        get muted() { return !enabled; },
        language() {},
        setAsrEngine() {}, setBargeIn() {}, interruptOutput() {}, beginSpeechStream() { return null; },
        async enableOutput(engine) {
          window.__ttsEngines.push(engine);
          if (engine === 'neural') {
            window.__neuralAttempts++;
            handlers.status({ kind: 'output', state: 'loading', message: 'Loading neural voice (~65 MB)…', speaking: false });
            if (window.__neuralAttempts === 1) {
              handlers.status({ kind: 'output', state: 'error', message: 'Neural voice download failed (offline). Using browser voice.', speaking: false });
              enabled = true;
              return true;
            }
            handlers.status({ kind: 'output', state: 'ready', message: 'Neural voice ready.', speaking: false });
          } else {
            handlers.status({ kind: 'output', state: 'ready', message: 'Browser voice ready.', speaking: false });
          }
          enabled = true;
          return true;
        },
        mute() { enabled = false; },
        speak() {},
        stop() {},
        dispose() {},
      };
    }`,
  }));
  await page.evaluate(() => {
    const w = window as LayoutWindow;
    w.api!.loadVoice = () => import('https://layout.test/voice-tts-bar-fixture.mjs' as string);
  });

  await page.getByRole('button', { name: 'Talk to assistant', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Assistant' });
  const voicePill = dialog.getByRole('button', { name: 'Toggle spoken replies', exact: true });
  await expect(voicePill).toBeVisible();
  await expect(voicePill).toContainText('Voice');

  // 1-tap activation reveals the quick engine bar without opening any settings submenu
  await voicePill.click();
  await expect(voicePill).toHaveAttribute('aria-pressed', 'true');
  await expect(voicePill).toContainText('Voice on');
  const engineGroup = dialog.getByRole('group', { name: 'Spoken reply voice engine' });
  await expect(engineGroup).toBeVisible();
  await expect(engineGroup.getByRole('button', { name: 'Browser', exact: true })).toHaveAttribute('aria-pressed', 'true');

  // Switching to Neural shows error + Retry button on first failure, then succeeds on Retry
  await engineGroup.getByRole('button', { name: 'Neural (~65 MB)', exact: true }).click();
  await expect(dialog).toContainText('Neural voice download failed (offline)');
  const retryBtn = dialog.getByRole('button', { name: 'Retry', exact: true });
  await expect(retryBtn).toBeVisible();
  await retryBtn.click();
  await expect(retryBtn).toBeHidden();
  await expect(voicePill).toContainText('Neural');
  expect(await page.evaluate(() => (window as LayoutWindow).__ttsEngines)).toEqual(['browser', 'neural', 'neural']);
});

test('single talk voice input can upgrade in 1 tap to talk-back and model wakeword mode from both chat modal and dock', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await fixture(page);
  await page.route('https://layout.test/voice-upgrade-fixture.mjs', route => route.fulfill({
    contentType: 'text/javascript',
    body: `export function createVoice(runtime, handlers) {
      let outputEnabled = false;
      window.__events = [];
      return {
        get speaking() { return false; },
        get listening() { return false; },
        get muted() { return !outputEnabled; },
        language() {},
        setAsrEngine() {}, setBargeIn() {}, interruptOutput() {}, beginSpeechStream() { return null; },
        async enableOutput(engine) {
          outputEnabled = true;
          window.__events.push({ type: 'enableOutput', engine });
          handlers.status({ kind: 'output', state: 'ready', speaking: false });
          return true;
        },
        async startCapture() {
          window.__events.push({ type: 'startCapture' });
          handlers.status({ kind: 'capture', state: 'recording', message: 'Listening…' });
        },
        finishCapture() {
          window.__events.push({ type: 'finishCapture' });
          handlers.status({ kind: 'capture', state: 'idle' });
          handlers.transcript('Check the greenhouse sensors');
        },
        cancelCapture() {
          handlers.status({ kind: 'capture', state: 'idle' });
        },
        async startWake(opts) {
          window.__events.push({ type: 'startWake', ...opts });
          handlers.status({ kind: 'wake', state: 'listening', message: 'Listening for wake phrase' });
          return true;
        },
        stopWake() {
          window.__events.push({ type: 'stopWake' });
          handlers.status({ kind: 'wake', state: 'off' });
        },
        speak(text) {
          window.__events.push({ type: 'speak', text });
          handlers.status({ kind: 'wake', state: 'paused' });
          handlers.status({ kind: 'output', state: 'speaking', speaking: true });
          setTimeout(() => handlers.status({ kind: 'output', state: 'ready', speaking: false, completed: true }), 25);
        },
        stop() {},
        mute() { outputEnabled = false; },
        dispose() {},
      };
    }`,
  }));
  await routeRoster(page);
  await page.evaluate(() => {
    const w = window as LayoutWindow;
    w.sent = [];
    w.api!.loadVoice = () => import('https://layout.test/voice-upgrade-fixture.mjs' as string);
    w.installPipe?.({ title: 'Hands-free chat', sink: w.sent });
  });

  // 1) Start a single talk inside the chat modal, then upgrade in the same go while recording
  await page.getByRole('button', { name: 'Talk to assistant', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Assistant' });
  await dialog.getByRole('button', { name: 'Tap or hold to speak', exact: true }).click();
  const upgradeBtn = dialog.getByRole('button', { name: '+ Talk back & wake', exact: true });
  await expect(upgradeBtn).toBeVisible();
  await upgradeBtn.click();
  await expect(dialog.getByRole('button', { name: 'Talk back + wake on', exact: true })).toHaveAttribute('aria-pressed', 'true');

  // Finish the single utterance -> sends transcript, then automatically arms model wake word
  await dialog.getByRole('button', { name: 'Stop and send voice message', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as LayoutWindow).sent?.length)).toBe(1);
  await expect.poll(() => page.evaluate(() => (window as LayoutWindow).__events?.filter(e => e.type === 'startWake').length)).toBe(1);
  const firstWake = await page.evaluate(() => (window as LayoutWindow).__events?.find(e => e.type === 'startWake'));
  expect(firstWake).toMatchObject({ type: 'startWake', mode: 'wakeword' });

  // Agent replies -> spoken aloud -> automatically re-arms model wake word after playback completes
  await page.evaluate(() => {
    (window as LayoutWindow).pipe?.show([
      { id: 'u1', role: 'user', text: 'Check the greenhouse sensors' },
      { id: 'a1', role: 'agent', senderHandle: 'atlas', text: 'Humidity is 62 percent.' },
    ]);
  });
  await expect.poll(() => page.evaluate(() => (window as LayoutWindow).__events?.filter(e => e.type === 'speak').length)).toBe(1);
  await expect.poll(() => page.evaluate(() => (window as LayoutWindow).__events?.filter(e => e.type === 'startWake').length)).toBe(2);

  // Stop wake word from the quick bar and close modal
  await dialog.getByRole('button', { name: /Wake:/ }).click();
  await dialog.getByRole('button', { name: 'Close assistant chat', exact: true }).click();

  // 2) Upgrade directly from the floating dock while talking
  await page.getByRole('button', { name: 'Voice input', exact: true }).click();
  const dockUpgrade = page.getByRole('button', { name: '+ Talk back & wake', exact: true });
  await expect(dockUpgrade).toBeVisible();
  await dockUpgrade.click();
  await expect(page.getByRole('button', { name: 'Talk back + wake on', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Finish voice input', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as LayoutWindow).__events?.filter(e => e.type === 'startWake').length)).toBe(3);
  await expect(page.getByText(/Wake word:/)).toBeVisible();
  await page.getByRole('button', { name: 'Stop wake', exact: true }).click();
  await expect(page.getByText(/Wake word:/)).toBeHidden();
});

test('Standard Page chat attaches, previews, removes, and sends images via Chronolog session content pipe', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await fixture(page);
  const tinyPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
    'base64',
  );

  await page.evaluate(() => {
    const w = window as LayoutWindow;
    const storedBlobs = new Map<string, { bytes: number[]; opts?: { mediaType?: string } }>();
    const submittedOps: LayoutSubmittedOp[] = [];
    w.storedBlobs = storedBlobs;
    w.submittedOps = submittedOps;
    let blobSeq = 0;
    const feedMessages: LayoutPipeMessage[] = [];
    w.api!.application = {
      available: true,
      backend: {
        status: { canAuthor: true, phase: 'ready', connectedPeers: 0 },
        onStatus() { return () => {}; },
        identity: { publicKey: 'aa'.repeat(32) },
        describe: () => ({ commands: ['agentMessage'], queries: ['agentFeed'] }),
        content: {
          async put(bytes: Uint8Array, opts?: { mediaType?: string }) {
            const id = `blob_${++blobSeq}`;
            storedBlobs.set(id, { bytes: Array.from(bytes), opts });
            return { profile: 'authored-content-v1', id, bytes: bytes.byteLength, mediaType: opts?.mediaType };
          },
          async get(ref: string | { id?: string }) {
            const key = typeof ref === 'string' ? ref : ref?.id;
            const entry = key ? storedBlobs.get(key) : undefined;
            return entry ? new Uint8Array(entry.bytes) : null;
          },
        },
        async command(name: string, payload: { text?: string; attachments?: unknown[]; data?: string }, opts: { operationId: string }) {
          submittedOps.push({ name, payload: payload as Record<string, unknown>, operationId: opts?.operationId });
          feedMessages.push({
            author: 'aa'.repeat(32),
            operationId: opts?.operationId,
            atMs: Date.now(),
            text: payload.text ?? '',
            attachments: payload.attachments,
            data: payload.data,
          });
        },
        async query(name: string) {
          if (name === 'agentFeed') return { value: { messages: feedMessages, activity: [], receipts: {} } };
          return null;
        },
        changes() { return { async *[Symbol.asyncIterator]() {} }; },
      },
    };
    w.disposeUtility?.();
    w.mount?.();
  });

  await page.getByRole('button', { name: 'Talk to assistant', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Assistant' });
  const fileInput = dialog.locator('input[type="file"]');

  // Attach two images, remove one, send with caption
  await fileInput.setInputFiles([
    { name: 'leaf.png', mimeType: 'image/png', buffer: tinyPng },
    { name: 'soil.png', mimeType: 'image/png', buffer: tinyPng },
  ]);
  await expect(dialog.locator('.pending-thumb')).toHaveCount(2);
  await dialog.getByRole('button', { name: 'Remove soil.png', exact: true }).click();
  await expect(dialog.locator('.pending-thumb')).toHaveCount(1);

  const sendBtn = dialog.getByRole('button', { name: 'Send message', exact: true });
  await expect(sendBtn).toBeVisible();
  await expect(sendBtn).toBeEnabled();

  // Send image-only (no text required!)
  await sendBtn.click();
  await expect.poll(() => page.evaluate(() => (window as LayoutWindow).submittedOps?.length)).toBe(1);
  const firstOp = await page.evaluate(() => (window as LayoutWindow).submittedOps![0]);
  expect(firstOp.name).toBe('agentMessage');
  expect(firstOp.payload.text).toBe('Sent an image');
  expect(firstOp.payload.attachments).toHaveLength(1);
  expect((firstOp.payload.attachments as unknown[])[0]).toMatchObject({ contentId: 'blob_1', name: 'leaf.png', mime: 'image/png' });
  expect(JSON.parse(firstOp.payload.data as string)).toMatchObject({
    attachmentRefs: { blob_1: { profile: 'authored-content-v1', id: 'blob_1' } },
  });
  await expect(dialog.locator('.chat-img-link img')).toHaveCount(1);
  await expect(dialog.locator('.pending-thumb')).toHaveCount(0);
});

// Local-first chrome (docs/LOCAL_FIRST.md): the expired-sign-in and durable-storage notices
// and the two plain sign-out choices, with a scripted `tendril.local`.
async function withLocalCopy(page: Page) {
  await page.evaluate(() => {
    const w = window as LayoutWindow, listeners = new Map<string, Set<(value: unknown) => void>>();
    const localCalls: unknown[][] = [];
    w.localCalls = localCalls;
    w.emit = (type: string, value: unknown) => { for (const fn of listeners.get(type) ?? []) fn(value); };
    w.api!.on = (type: string, fn: (value: unknown) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn); return () => listeners.get(type)!.delete(fn);
    };
    const local = { session: 'active', notice: false };
    w.local = local;
    w.api!.local = {
      get session() { return local.session; },
      signInUrl: 'https://layout.test/?_tendril_signin=1',
      async signOut(options: { removeData?: boolean } = {}) {
        localCalls.push(['signOut', Boolean(options.removeData)]);
        if (!options.removeData) { local.session = 'expired'; w.emit?.('session', 'expired'); }
      },
      storage: {
        get notice() { return local.notice; },
        async request() { localCalls.push(['request']); return true; },
        dismissNotice() { localCalls.push(['dismiss']); local.notice = false; w.emit?.('storage_notice', { visible: false }); },
      },
    };
    w.disposeUtility?.(); w.mount?.();
  });
}

for (const viewport of [{ width: 375, height: 740 }]) {
  test(`expired sign-in and durable-storage notices stay calm and in view at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport); await fixture(page); await withLocalCopy(page);
    const signIn = page.getByRole('status', { name: 'Sign in to sync' });
    await expect(signIn).toBeHidden();
    await page.evaluate(() => { const w = window as LayoutWindow; w.local!.session = 'expired'; w.emit?.('session', 'expired'); });
    await expect(signIn).toBeVisible();
    await expect(signIn.getByRole('link', { name: 'Sign in', exact: true })).toHaveAttribute('href', 'https://layout.test/?_tendril_signin=1');
    // The page stays usable underneath: its own controls still take clicks.
    await page.getByRole('button', { name: 'Notes', exact: true }).click();
    expect(await page.evaluate(() => (window as LayoutWindow).tabs)).toEqual(['Notes']);

    await page.evaluate(() => { const w = window as LayoutWindow; w.local!.notice = true; w.emit?.('storage_notice', { visible: true }); });
    const storage = page.getByRole('status', { name: "Keep this page's data" });
    await expect(storage).toBeVisible();
    for (const box of [await signIn.boundingBox(), await storage.boundingBox()]) {
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    await page.screenshot({ path: testInfo.outputPath('local-first-notices.png') });
    await storage.getByRole('button', { name: 'Keep data on this device' }).click();
    await expect(storage).toBeHidden();
    expect(await page.evaluate(() => (window as LayoutWindow).localCalls)).toEqual([['request'], ['dismiss']]);
  });

  test(`sign-out offers keeping or removing this device's copy at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport); await fixture(page); await withLocalCopy(page);
    await page.getByRole('button', { name: 'Page options', exact: true }).click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Sign out' });
    await expect(dialog).toBeVisible();
    const keep = dialog.getByRole('button', { name: 'Sign out of this page', exact: true });
    const remove = dialog.getByRole('button', { name: "Sign out and remove this page's data from this device" });
    await expect(keep).toBeVisible(); await expect(remove).toBeVisible();
    for (const box of [await keep.boundingBox(), await remove.boundingBox()]) expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
    await page.screenshot({ path: testInfo.outputPath('sign-out-choice.png') });
    // Keyboard: the choices are reachable and Escape closes the dialog.
    await keep.focus(); await page.keyboard.press('Tab');
    await expect(remove).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    await page.getByRole('button', { name: 'Page options', exact: true }).click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.getByRole('dialog', { name: 'Sign out' }).getByRole('button', { name: 'Sign out of this page', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Sign out' })).toBeHidden();
    await expect(page.getByRole('status', { name: 'Sign in to sync' })).toBeVisible();
    await page.getByRole('button', { name: 'Page options', exact: true }).click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.getByRole('dialog', { name: 'Sign out' }).getByRole('button', { name: "Sign out and remove this page's data from this device" }).click();
    expect(await page.evaluate(() => (window as LayoutWindow).localCalls)).toEqual([['signOut', false], ['signOut', true]]);
  });
}

// Floating cards (update, broadcast) can be put away and follow the dock, so they never sit on
// the page's own controls by default. A page "Save draft" control sits in the bottom-right
// content area, exactly where a deferred update card would otherwise cover it.
async function withUpdatesAndBroadcasts(page: Page) {
  await page.evaluate(() => {
    const w = window as LayoutWindow;
    const save = document.createElement('button');
    save.id = 'save'; save.textContent = 'Save draft';
    save.style.cssText = 'position:fixed;right:20px;bottom:84px;min-height:44px;padding:0 16px';
    save.addEventListener('click', () => { w.saves = (w.saves ?? 0) + 1; });
    document.body.append(save);
    w.updateCalls = 0;
    w.api!.publication = { pinned: false, updateAvailable: false,
      onUpdate(fn: (update: unknown) => void) { w.emitUpdate = fn; return () => {}; },
      update() { w.updateCalls = (w.updateCalls ?? 0) + 1; } };
    w.broadcasts = [];
    w.dismissed = [];
    w.api!.broadcasts = { active: () => w.broadcasts, list: () => w.broadcasts, refresh: async () => {},
      onChange(fn: () => void) { w.emitBroadcasts = fn; return () => {}; },
      dismiss(id: string) { w.dismissed!.push(id); w.broadcasts = (w.broadcasts ?? []).filter(b => b.id !== id); w.emitBroadcasts?.(); } };
    w.disposeUtility?.(); w.mount?.();
  });
}
const updateCard = (page: Page) => page.locator('tendril-utility').locator('[aria-label="Publication update"]');
const optionsDot = (page: Page) => page.locator('tendril-utility').locator('nav.dock .dock-btn[aria-controls="page-options"] .dock-dot');
const intersects = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
async function dragDockTo(page: Page, x: number, y: number) {
  const options = page.locator('tendril-utility').locator('.dock-btn[aria-controls="page-options"]');
  const start = (await options.boundingBox())!;
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, y, { steps: 8 });
  await page.mouse.up();
}

const announced = (page: Page) => page.locator('tendril-utility').locator('[aria-live="polite"][aria-atomic="true"]');

for (const viewport of [{ width: 390, height: 844 }]) {
  test(`deferred and pinned updates show a persistent dismissible toast, collapse with Later and return for a newer version at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport); await fixture(page); await withUpdatesAndBroadcasts(page);
    const card = updateCard(page);
    // Deferred: shows a persistent, dismissible toast with the pause reason + Update now + Later.
    await page.evaluate(() => (window as LayoutWindow).emitUpdate?.({ version: 2, kind: 'reload', phase: 'deferred', reasons: ['Unsaved text draft'] }));
    const options = page.getByRole('button', { name: 'Page options, new version available', exact: true });
    await expect(options).toBeVisible();
    await expect(optionsDot(page)).toBeVisible();
    await expect(card).toBeVisible();
    await expect(card).toContainText('New version published');
    await expect(announced(page)).toContainText('New version published');
    await page.screenshot({ path: testInfo.outputPath('update-deferred-toast.png') });
    await card.getByRole('button', { name: 'Later', exact: true }).click();
    await expect(card).toBeHidden();
    await expect(optionsDot(page)).toBeVisible();
    await options.click();
    const menuUpdate = page.locator('#page-options').getByRole('button', { name: 'Update now', exact: true });
    await expect(menuUpdate).toBeVisible();
    await expect(page.locator('#page-options')).toContainText('Unsaved text draft');
    await page.screenshot({ path: testInfo.outputPath('update-menu.png') });
    await menuUpdate.click();
    expect(await page.evaluate(() => (window as LayoutWindow).updateCalls)).toBe(1);
    await page.keyboard.press('Escape');
    await expect(page.locator('#page-options')).toBeHidden();

    // Pinned: only the person can act, so the card expands (a phase change needs attention).
    await page.evaluate(() => (window as LayoutWindow).emitUpdate?.({ version: 2, kind: 'reload', phase: 'pinned', reasons: [] }));
    await expect(card).toBeVisible();
    await expect(card).toContainText('New version published');
    const box = (await card.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    // Compact: a phone strip stays short; a desktop card stays narrow.
    if (viewport.width < 640) expect(box.height).toBeLessThanOrEqual(64);
    else expect(box.width).toBeLessThanOrEqual(320);
    // With a wider font than this machine's, the title gives way rather than pushing the actions onto a row of their own.
    const wider = await page.addStyleTag({ content: 'tendril-utility{letter-spacing:.15em}' });
    if (viewport.width < 640) expect((await card.boundingBox())!.height).toBeLessThanOrEqual(64);
    await wider.evaluate(node => (node as Element).remove());
    await page.screenshot({ path: testInfo.outputPath('update-card.png') });

    await card.getByRole('button', { name: 'Later', exact: true }).click();
    await expect(card).toBeHidden();
    await expect(optionsDot(page)).toBeVisible();
    await expect(options).toBeFocused();
    // Repeated ticks for the same version and phase do not bring it back.
    await page.evaluate(() => (window as LayoutWindow).emitUpdate?.({ version: 2, kind: 'reload', phase: 'pinned', reasons: [] }));
    await expect(card).toBeHidden();

    // A newer version shows the card again; Escape from the card puts it away and keeps focus on the dock.
    await page.evaluate(() => (window as LayoutWindow).emitUpdate?.({ version: 3, kind: 'reload', phase: 'pinned', reasons: [] }));
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: 'Update now', exact: true }).focus();
    await page.keyboard.press('Escape');
    await expect(card).toBeHidden();
    await expect(options).toBeFocused();

    // The dismissal survives a remount in this tab session.
    await page.evaluate(() => { const w = window as LayoutWindow; w.disposeUtility?.(); w.mount?.();
      w.emitUpdate?.({ version: 3, kind: 'reload', phase: 'pinned', reasons: [] }); });
    await expect(page.getByRole('button', { name: 'Page options, new version available', exact: true })).toBeVisible();
    await expect(card).toBeHidden();
    await page.evaluate(() => (window as LayoutWindow).emitUpdate?.({ version: 4, kind: 'reload', phase: 'pinned', reasons: [] }));
    await expect(card).toBeVisible();
    // Clearing the update clears the badge and the menu banner.
    await page.evaluate(() => (window as LayoutWindow).emitUpdate?.({ version: null, phase: 'current' }));
    await expect(card).toBeHidden();
    await expect(page.getByRole('button', { name: 'Page options', exact: true })).toBeVisible();
    await expect(optionsDot(page)).toBeHidden();
  });

  test(`update card follows the dragged dock and leaves the page's own controls free at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport); await fixture(page); await withUpdatesAndBroadcasts(page);
    await page.evaluate(() => (window as LayoutWindow).emitUpdate?.({ version: 2, kind: 'reload', phase: 'pinned', reasons: [] }));
    const card = updateCard(page);
    await expect(card).toBeVisible();
    const before = (await card.boundingBox())!;
    expect(before.x + before.width).toBeGreaterThan(viewport.width / 2);

    await dragDockTo(page, 60, 80);
    await expect.poll(async () => { const b = (await page.locator('tendril-utility').boundingBox())!; return b.x < 40 && b.y < 40; }).toBe(true);
    const after = (await card.boundingBox())!;
    expect(after.x).toBeLessThan(viewport.width / 2);
    expect(after.y).toBeLessThan(viewport.height / 2);
    // Cards sit next to the dock: below it in a top corner.
    const dock = (await page.locator('tendril-utility').locator('nav.dock').boundingBox())!;
    expect(after.y).toBeGreaterThanOrEqual(dock.y + dock.height);
    expect(after.y - (dock.y + dock.height)).toBeLessThanOrEqual(12);
    const save = (await page.locator('#save').boundingBox())!;
    expect(intersects(after, save)).toBe(false);
    expect(intersects(dock, save)).toBe(false);
    await page.locator('#save').click();
    expect(await page.evaluate(() => (window as LayoutWindow).saves)).toBe(1);
    await page.screenshot({ path: testInfo.outputPath('update-card-top-left.png') });
  });

  test(`system notices: info/recommended collapse into the dot; urgent cards offer Later while Dismiss stays explicit at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport); await fixture(page); await withUpdatesAndBroadcasts(page);
    const notice = (id: string, seq: number, severity: string, dismissible: boolean): LayoutBroadcast => ({ id, seq, kind: 'maintenance', severity,
      title: `Notice ${id}`, summary: 'Scheduled maintenance tonight; pages keep working offline.', dismissible });
    const card = page.locator('tendril-utility').locator('[aria-label="System notice"]');
    await page.evaluate(n => { const w = window as LayoutWindow; w.broadcasts = [n]; w.emitBroadcasts?.(); }, notice('r', 1, 'recommended', true));
    await expect(optionsDot(page)).toBeVisible();
    await expect(card).toBeHidden();
    await expect(announced(page)).toContainText('Notice r');

    await page.evaluate(n => { const w = window as LayoutWindow; w.broadcasts!.push(n); w.emitBroadcasts?.(); }, notice('a', 2, 'urgent', false));
    await expect(card).toBeVisible();
    await expect(card).toContainText('Notice a');
    await expect(card.getByRole('button', { name: 'Dismiss', exact: true })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('broadcast-card.png') });
    await card.getByRole('button', { name: 'Later', exact: true }).click();
    await expect(card).toBeHidden();
    expect(await page.evaluate(() => (window as LayoutWindow).dismissed)).toEqual([]);
    await expect(optionsDot(page)).toBeVisible();

    // A different urgent notice appears; Dismiss acknowledges it explicitly.
    await page.evaluate(n => { const w = window as LayoutWindow; w.broadcasts!.push(n); w.emitBroadcasts?.(); }, notice('b', 3, 'critical', true));
    await expect(card).toContainText('Notice b');
    await card.getByRole('button', { name: 'Dismiss', exact: true }).click();
    expect(await page.evaluate(() => (window as LayoutWindow).dismissed)).toEqual(['b']);
    await expect(card).toBeHidden();
  });
}

test('Agents & MCP modal supports Publisher only role toggle for owners and Fork-to-connect CTA for visitors', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  await fixture(page);
  const posted: unknown[] = [];
  await page.route('https://layout.test/_tendril/links**', route => route.fulfill({ json: { name: 'Demo page', links: [] } }));
  await page.route('https://layout.test/_tendril/agents', async route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      posted.push(body);
      return route.fulfill({
        json: {
          ok: true,
          operators: body.role === 'operator'
            ? [{ id: 'ag_' + 'b'.repeat(26), handle: 'publisher', bio: 'CI deploy', scopes: ['host:read', 'host:manage', 'control:write', 'publication:write'] }]
            : [],
        },
      });
    }
    await route.fulfill({
      json: {
        primary_agent_id: null,
        can_manage: true,
        platforms: 'https://tendriller.dev/agents',
        agents: [],
        operators: [],
        account_agents: [
          { id: 'ag_' + 'b'.repeat(26), handle: 'publisher', bio: 'CI deploy', granted: true, role: 'participant' },
        ],
      },
    });
  });
  await page.evaluate(() => { const w = window as LayoutWindow; w.disposeUtility?.(); w.mount?.(); });
  await page.getByRole('button', { name: 'Page options', exact: true }).click();
  await page.getByRole('button', { name: /Agents & MCP/ }).click();
  await page.getByRole('tab', { name: 'Add agent', exact: true }).click();
  const roleSelect = page.getByLabel('Access role for @publisher');
  await expect(roleSelect).toBeVisible();
  await roleSelect.selectOption('operator');
  await expect.poll(() => posted).toEqual([{ agent: 'ag_' + 'b'.repeat(26), granted: true, role: 'operator' }]);
  await expect(page.getByText('@publisher set to Manage & publish only (no chat).')).toBeVisible();
  await page.getByRole('tab', { name: 'On this page', exact: true }).click();
  await expect(page.getByText('Publishers & operators (deploy only)')).toBeVisible();
  await expect(page.getByRole('listitem').getByText('@publisher', { exact: true })).toBeVisible();

  // Now check non-owner visitor experience with window.__tendrilOpenForks wired
  await page.unroute('https://layout.test/_tendril/agents');
  await page.route('https://layout.test/_tendril/agents', route => route.fulfill({
    json: {
      primary_agent_id: null,
      can_manage: false,
      can_invite_agent: false,
      platforms: 'https://tendriller.dev/agents',
      agents: [],
      operators: [],
      account_agents: [],
    },
  }));
  await page.evaluate(() => {
    const w = window as LayoutWindow;
    w.__forkClicked = 0;
    w.__tendrilOpenForks = () => { w.__forkClicked = (w.__forkClicked ?? 0) + 1; };
    w.disposeUtility?.();
    w.mount?.();
  });
  await page.getByRole('button', { name: 'Page options', exact: true }).click();
  await page.getByRole('button', { name: /Agents & MCP/ }).click();
  await page.getByRole('tab', { name: 'Add agent', exact: true }).click();
  const forkBtn = page.getByRole('button', { name: 'Fork this page to connect your agent' });
  await expect(forkBtn).toBeVisible();
  await forkBtn.click();
  expect(await page.evaluate(() => (window as LayoutWindow).__forkClicked)).toBe(1);
});

test('a page hands the next message a card context: the chip shows, the message carries it once, and it clears', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await fixture(page);
  await routeRoster(page);
  await page.evaluate(() => {
    const w = window as LayoutWindow;
    w.sent = [];
    w.installPipe?.({ sink: w.sent });
    w.chatStore?.api.configure({ context: { label: 'Server CPU (92%)', data: { cpu: 0.92 } } });
  });
  await page.getByRole('button', { name: 'Talk to assistant', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Assistant' });
  await expect(dialog.getByText('About: Server CPU (92%)', { exact: true })).toBeVisible();
  const input = dialog.getByRole('textbox', { name: 'Message', exact: true });
  await input.fill('Why is this high?');
  await input.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as LayoutWindow).sent?.length)).toBe(1);
  const [sent] = await page.evaluate(() => (window as LayoutWindow).sent ?? []);
  expect(sent.text).toBe('Why is this high?');
  expect(JSON.parse(sent.data as string)).toEqual({ context: { label: 'Server CPU (92%)', data: { cpu: 0.92 } } });
  await expect(dialog.getByText('About: Server CPU (92%)', { exact: true })).toBeHidden();
  await input.fill('And now?');
  await input.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as LayoutWindow).sent?.length)).toBe(2);
  expect(await page.evaluate(() => (window as LayoutWindow).sent?.[1].data)).toBeUndefined();
});
