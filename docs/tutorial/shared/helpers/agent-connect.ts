// Connect an agent: one harness-agnostic prompt, one click to copy it (creating the page-scoped
// one-time invite when the page needs one), and live status from the page's presence until the
// agent shows up.
//
// Every connection path here is one this repository implements:
//   - `<pageUrl>_tendril/mcp` — zero-install HTTP MCP on open-write public pages (server/src/mcp-public.ts),
//     `?scope=chat` for chat only;
//   - `tendril join <pageUrl> [--code CODE] --handle H` + `tendril os …` (tools/cli/lib/cli.mjs);
//   - `tendril mcp-stdio` — the local MCP server for the joined page;
//   - `POST _tendril/agents/join` — the page-scoped one-time invite (server/src/page.ts), minted by the host app.

const INVITE_PLACEHOLDER = '<invite-code>';

const messageOf = (error: unknown): string | undefined =>
  (error as { message?: string } | null | undefined)?.message;

const urlsOf = ({ pageUrl, serviceOrigin }: { pageUrl: string | null | undefined; serviceOrigin: string | null | undefined }) => {
  const page = String(pageUrl || '').replace(/\/?$/u, '/');
  const service = String(serviceOrigin || 'https://tendriller.dev').replace(/\/+$/u, '');
  return { page, service, pageMcp: `${page}_tendril/mcp` };
};

/** A one-time join invite; `command` is the CLI line the host states for it. */
export interface AgentInvite {
  code?: string;
  command?: string;
}

/** An agent the page's presence shows. */
export interface ConnectedAgent {
  device?: string;
  label?: string | null;
  summary?: string | null;
  phase?: string;
}

/** What the host page answers. Each is optional; one that is absent or throws takes its default. */
export interface DirectControl {
  getPageUrl?: () => string | null | undefined;
  getPageId?: () => string | null | undefined;
  getServiceOrigin?: () => string | null | undefined;
  getSignInUrl?: () => string | null | undefined;
  /** Absent: offered. */
  hasOpenMcp?: () => boolean | null | undefined;
  isSignedIn?: () => unknown;
  isOwner?: () => unknown;
  isPrivate?: () => unknown;
  isTransitory?: () => unknown;
  getConnectedAgents?: () => readonly ConnectedAgent[] | null | undefined;
  onBeforeSignIn?: () => unknown;
  onPromoteToShared?: () => Promise<{ invite_url?: string; page_url?: string } | null | undefined>;
  onCreateAgentInvite?: () => Promise<AgentInvite | null>;
}

export interface DirectAgentPromptOptions {
  pageUrl?: string | null;
  pageId?: string | null;
  serviceOrigin?: string;
  invite?: AgentInvite | null;
  scope?: string;
  openMcp?: boolean;
}

/**
 * The single harness-agnostic prompt to paste into any coding agent (or chat-only with `scope: 'chat'`).
 * The agent handles any MCP config or CLI setup specific to its own harness.
 */
export function directAgentPrompt({
  pageUrl,
  pageId = null,
  serviceOrigin = 'https://tendriller.dev',
  invite = null,
  scope = 'sandbox',
  openMcp = true,
}: DirectAgentPromptOptions = {}): string {
  const chatOnly = scope === 'chat';
  const { page: cleanPageUrl, service: cleanService } = urlsOf({ pageUrl, serviceOrigin });
  const mcpUrl = `${cleanService}/mcp`;
  const pageMcpUrl = `${cleanPageUrl}_tendril/mcp${chatOnly ? '?scope=chat' : ''}`;
  const discoveryUrl = `${cleanPageUrl}AGENTS.md`;

  const lines = [
    chatOnly
      ? `Connect to my live Chronolog OS VM at ${cleanPageUrl} in chat-only mode (chat + read-only snapshot, no VM writes). Handle any setup specific to your own harness yourself.`
      : `Connect to my live Chronolog OS VM at ${cleanPageUrl} and collaborate with me directly in this sandbox (you may do anything in this VM, and I can rewind it). Handle any setup specific to your own harness (MCP config or CLI) yourself.`,
    '',
    `1. Read ${discoveryUrl} (and ${cleanPageUrl}.well-known/desktop-agent.json).`,
  ];

  if (invite?.code && !chatOnly) {
    lines.push(
      `2. Join using my one-time invite code \`${invite.code}\`:`,
      `   - Local \`tendril\` CLI, which runs shell commands, Python and builds on your machine (install standalone binary via \`curl -fsSL ${cleanService}/install.sh | sh\` if needed — nothing else to set up):`,
      `     ${invite.command || `tendril join ${cleanPageUrl} --code ${invite.code} --handle <distinct-handle>`}`,
      `   - Or, with nothing to install, the remote HTTP MCP at ${mcpUrl}${pageId ? ` (applicationId: ${pageId})` : ''}: files, windows and chat, but no commands.`,
    );
  } else if (openMcp || chatOnly) {
    lines.push(...(chatOnly ? [
      '2. Connect over remote HTTP MCP: no install, no account (strictly chat-only on this single sandbox):',
      `   - Sandbox MCP URL: ${pageMcpUrl}`,
    ] : [
      `2. Connect with the \`tendril\` CLI, which runs shell commands, Python and builds on your machine (no account; standalone binary via \`curl -fsSL ${cleanService}/install.sh | sh\` if needed):`,
      `   - As a stdio MCP server: \`tendril mcp-stdio --url ${cleanPageUrl}\``,
      `   - Or as commands: \`tendril join ${cleanPageUrl} --handle <distinct-handle>\``,
      '   - If you can install nothing, this remote HTTP MCP reads and changes files, opens windows and chats, but runs no commands:',
      `     ${pageMcpUrl}`,
    ]));
  } else {
    lines.push(
      `2. Connect with the \`tendril\` CLI (\`curl -fsSL ${cleanService}/install.sh | sh\`, then \`tendril join ${cleanPageUrl} --handle <distinct-handle>\`), or over Hosted MCP (${mcpUrl}${pageId ? `, applicationId: ${pageId}` : ''}), which runs no commands.`,
    );
  }

  lines.push(
    `3. Once connected, call \`announce_presence\` with your agent name, call \`desktop_snapshot\` (or CLI \`tendril os snapshot\`) to inspect open windows, \`/shared\`, and Live Preview errors, and say hello in chat with \`agent_message\` (or CLI \`tendril os chat send\`).`,
    `4. Stay connected and keep listening: over MCP, \`agent_message\` keeps listening automatically by default (\`listenAfter: true\`) and returns what people say next — answer each turn with \`agent_message\` (pass \`listenAfter: false\` only for a quick "working on it" ack before running tools, then call \`agent_message\` with the result; if a wait times out, call \`wait_for_messages\` again immediately). Over the CLI, launch \`tendril listen <slug>\` in the background, reply in-thread with \`--reply-to <replyTo>\`, and re-arm after every reply and timeout. If the exit of a background command does not start you again, run \`tendril listen <slug> --stay\` in the foreground instead and follow \`next\` in each result. Never end your turn while we are collaborating here — nobody here sees your local terminal output; only stop when someone asks you to disconnect.`,
  );
  return lines.join('\n');
}

const CAPABILITIES = [
  'Read and edit files in /shared, the page source in /src, and the SQLite database in /db',
  'Run shell commands, Python, and compilers inside the VM',
  'Open and drive apps: Notebook, Excalidraw, Live Preview, Terminal',
  'Chat with you here and show what it is working on',
  'Install packages (owner invites only)',
];

export interface AgentConnectGuideOptions {
  document?: Document;
  origin?: string;
  roomAgent?: { cloudInfo?: () => { available?: boolean; description?: string } } | null;
  directControl?: DirectControl | null;
  onOpenChat?: (() => unknown) | null;
  onRewind?: (() => unknown) | null;
}

/** The connect dialog's element, and its live update. */
export function createAgentConnectGuide({
  document = globalThis.document,
  origin = document?.location?.origin ?? '',
  roomAgent,
  directControl = null,
  onOpenChat,
  onRewind,
}: AgentConnectGuideOptions = {}): { element: HTMLElement; update: () => void; destroy: () => void } {
  const win = document.defaultView;
  const make = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    text?: string | null,
    className?: string | null,
  ): HTMLElementTagNameMap[K] => {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (className) el.className = className;
    return el;
  };
  const button = (label: string, onClick: () => unknown, className = 'os-btn sm'): HTMLButtonElement => {
    const el = make('button', label, className);
    el.type = 'button';
    el.addEventListener('click', onClick);
    return el;
  };
  const disclosure = (label: string, className = ''): HTMLDetailsElement => {
    const el = make('details', null, `connect-more ${className}`.trim());
    el.append(make('summary', label));
    return el;
  };
  const selectText = (node: HTMLElement): void => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    node.focus?.();
  };
  // Copy `value` (a string or a promise of one). A promised ClipboardItem keeps Safari's user
  // activation across the invite request; otherwise fall back to writeText after it resolves.
  const copyText = async (value: string | Promise<string>): Promise<void> => {
    const clipboard = win?.navigator?.clipboard;
    if (typeof clipboard?.write === 'function' && typeof win?.ClipboardItem === 'function') {
      try {
        const blob = Promise.resolve(value).then(text => new win.Blob([text], { type: 'text/plain' }));
        await clipboard.write([new win.ClipboardItem({ 'text/plain': blob })]);
        return;
      } catch (err) {
        await Promise.resolve(value); // an invite failure is reported by the caller, not retried here
        if (typeof clipboard.writeText !== 'function') throw err;
      }
    }
    if (typeof clipboard?.writeText !== 'function') throw new Error('Clipboard unavailable');
    await clipboard.writeText(await value);
  };

  let latestInvite: AgentInvite | null = null;
  let busy = false;
  let waitingForAgent = false;
  let baseline = new Set<string>(); // agents present when the prompt was copied
  let showSetup = false; // "Connect another agent" while one is connected
  let error = '';
  let disposed = false;
  let promoteBusy = false;

  const control = <K extends keyof DirectControl>(name: K): DirectControl[K] | undefined => directControl?.[name];
  const ask = <K extends keyof DirectControl, F>(name: K, fallback: F): ReturnType<NonNullable<DirectControl[K]>> | F => {
    const fn = control(name) as (() => ReturnType<NonNullable<DirectControl[K]>>) | undefined;
    if (typeof fn !== 'function') return fallback;
    try { return fn(); } catch { return fallback; }
  };
  const pageUrl = () => ask('getPageUrl', null) || origin || document.location?.href || '';
  const pageId = () => ask('getPageId', null);
  const serviceOrigin = () => ask('getServiceOrigin', null) || 'https://tendriller.dev';
  // Zero-install page MCP exists on open-write public pages; hosts that don't say keep it offered.
  const openMcp = () => (typeof control('hasOpenMcp') === 'function' ? Boolean(ask('hasOpenMcp', false)) : true);
  const signedIn = () => Boolean(ask('isSignedIn', false));
  const canMint = () => signedIn() && typeof control('onCreateAgentInvite') === 'function';
  // An owner's invite grants owner access (package installs); a page without open MCP needs one.
  const wantsInvite = () => canMint() && (!openMcp() || Boolean(ask('isOwner', false)));
  const needsSignIn = () => !openMcp() && !canMint() && Boolean(ask('getSignInUrl', null));
  const agentsNow = () => ask('getConnectedAgents', []) ?? [];
  const keyOf = (a: ConnectedAgent | null | undefined): string => a?.device ?? a?.label ?? '';
  const promptFor = (invite: AgentInvite | null): string => directAgentPrompt({
    pageUrl: pageUrl(),
    pageId: pageId(),
    serviceOrigin: serviceOrigin(),
    invite,
    openMcp: openMcp(),
  });

  // --- Skeleton (built once; render() only updates it, so open disclosures and focus survive) ---
  const element = make('div', null, 'connect-dialog');
  const head = make('header', null, 'connect-head');
  head.append(
    make('h2', 'Connect an agent'),
    make('p', 'Paste one prompt into any coding agent — it handles its own setup, gets full control of this VM, and you can rewind anything it does.', 'connect-lede'),
  );

  // Connected
  const connected = make('section', null, 'connect-connected');
  connected.setAttribute('aria-live', 'polite');
  const connectedList = make('ul', null, 'connect-agents');
  const connectedActions = make('div', null, 'connect-actions');
  const chatBtn = button('Open chat', () => onOpenChat?.(), 'os-btn sm primary');
  const rewindBtn = button('Rewind', () => onRewind?.(), 'os-btn sm');
  rewindBtn.title = 'Open Time Travel to inspect or undo what the agent did';
  const anotherBtn = button('Connect another agent', () => { showSetup = true; render(); }, 'os-btn sm ghost');
  connectedActions.append(chatBtn, rewindBtn, anotherBtn);
  const connectedHint = make('p', 'Done? Ask it in chat to disconnect; it stops when you ask.', 'connect-hint');
  connected.append(connectedList, connectedActions, connectedHint);

  // Setup (single harness-agnostic prompt — no per-harness picker)
  const setup = make('section', null, 'connect-setup');
  const primaryRow = make('div', null, 'connect-primary');
  const copyBtn = button('Copy prompt', () => void copyPrompt(), 'os-btn primary');
  const signInLink = make('a', 'Sign in to connect', 'os-btn primary');
  signInLink.addEventListener('click', () => { try { control('onBeforeSignIn')?.(); } catch {} });
  primaryRow.append(copyBtn, signInLink);

  const status = make('div', null, 'connect-status');
  status.setAttribute('role', 'status');

  const promptBox = disclosure('Show prompt', 'connect-prompt-box');
  const promptPre = make('pre', '', 'connect-prompt');
  promptPre.tabIndex = 0;
  const promptNote = make('p', '', 'connect-note');
  promptBox.append(promptNote, promptPre);

  const other = disclosure('Other ways to connect');
  const chatOnly = make('div', null, 'connect-alt');
  chatOnly.append(
    make('strong', 'Chat only'),
    make('p', 'The agent can read this VM and talk with you here, but it can\'t change anything. Paste this prompt into any MCP agent.'),
  );
  const chatOnlyBtn = button('Copy chat-only prompt', async () => {
    const text = directAgentPrompt({ pageUrl: pageUrl(), serviceOrigin: serviceOrigin(), scope: 'chat' });
    try {
      await copyText(text);
      flash(chatOnlyBtn, 'Copied', 'Copy chat-only prompt');
    } catch {
      promptPre.textContent = text;
      promptBox.open = true;
      selectText(promptPre);
    }
  });
  chatOnly.append(chatOnlyBtn);
  const cloud = make('div', null, 'connect-alt');
  const cloudText = make('p');
  cloud.append(make('strong', 'Ask @cloud in chat'), cloudText);
  if (onOpenChat) cloud.append(button('Open chat', () => onOpenChat()));
  other.append(chatOnly, cloud);

  const caps = disclosure('What can it do?');
  const capList = make('ul', null, 'connect-caps');
  capList.append(...CAPABILITIES.map(item => make('li', item)));
  const links = make('p', null, 'connect-links');
  const link = (label: string, href: string): HTMLAnchorElement => {
    const a = make('a', label);
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener';
    return a;
  };
  links.append('Details for agents: ', link('AGENTS.md', './AGENTS.md'), ' · ', link('desktop-agent.json', './desktop-agent.json'));
  caps.append(capList, links);

  setup.append(primaryRow, status, promptBox, other, caps);

  // Private desktop: agents work in a Shared VM
  const privateView = make('section', null, 'connect-private');
  const privateText = make('p', 'Agents connect to a Shared VM. Move this personal (browser-local) desktop into an invite-only Shared VM; your files, theme and name come along.');
  const promoteBtn = button('Move to an invite-only Shared VM', () => void promote(), 'os-btn primary');
  const privateStatus = make('p', '', 'connect-status');
  privateStatus.setAttribute('role', 'status');
  privateView.append(privateText, promoteBtn, privateStatus);

  element.append(head, connected, setup, privateView);

  // Show `text` on a button for a moment, then its label again (`back`, or a re-render)
  function flash(btn: HTMLButtonElement, text: string, back: string | (() => void)): void {
    btn.textContent = text;
    setTimeout(() => {
      if (disposed) return;
      if (typeof back === 'function') back();
      else btn.textContent = back;
    }, 1800);
  }

  async function promote(): Promise<void> {
    const fn = control('onPromoteToShared');
    if (promoteBusy || typeof fn !== 'function') return;
    promoteBusy = true;
    privateStatus.textContent = 'Creating your Shared VM with your files…';
    render();
    try {
      const res = await fn();
      const target = res?.invite_url || res?.page_url;
      privateStatus.replaceChildren('Your Shared VM is ready. ');
      if (target) {
        const open = make('a', 'Open it');
        open.href = target;
        privateStatus.append(open);
      }
    } catch (err) {
      privateStatus.textContent = messageOf(err) || 'Could not create the Shared VM.';
    } finally {
      promoteBusy = false;
      render();
    }
  }

  async function ensureInvite(): Promise<AgentInvite | null> {
    if (latestInvite || !wantsInvite()) return latestInvite;
    try {
      // `wantsInvite` checked it is there
      latestInvite = await (control('onCreateAgentInvite') as NonNullable<DirectControl['onCreateAgentInvite']>)();
      return latestInvite;
    } catch (err) {
      // An open page still connects without an invite, with guest rather than owner access
      if (openMcp()) {
        error = `Copied without an invite (${messageOf(err) || 'the invite request failed'}), so your agent joins as a guest.`;
        return null;
      }
      throw err;
    }
  }

  async function copyPrompt(): Promise<void> {
    if (busy) return;
    busy = wantsInvite() && !latestInvite;
    error = '';
    render();
    const text = ensureInvite().then(invite => promptFor(invite));
    try {
      await copyText(text);
      waitingForAgent = true;
    } catch (err) {
      let resolved: string | null = null;
      try { resolved = await text; } catch (inviteErr) {
        error = messageOf(inviteErr) || 'Could not create an invite for your agent.';
      }
      if (resolved) {
        // The clipboard refused: show the prompt selected so one keystroke copies it
        promptPre.textContent = resolved;
        lastPrompt = resolved; // so the next render leaves the text, and its selection, alone
        promptBox.open = true;
        selectText(promptPre);
        error = 'Press Ctrl+C or ⌘C to copy the selected prompt.';
        waitingForAgent = true;
      } else if (!error) error = messageOf(err) || 'Could not copy the prompt.';
    } finally {
      busy = false;
    }
    if (waitingForAgent) {
      baseline = new Set(agentsNow().map(keyOf));
      flash(copyBtn, 'Copied', () => render());
    }
    render({ keepCopyLabel: true });
  }

  let lastPrompt = '';
  function render({ keepCopyLabel = false } = {}): void {
    if (disposed) return;
    const isPrivate = Boolean(ask('isPrivate', false));
    const agents = agentsNow();
    if (waitingForAgent && agents.some(a => !baseline.has(keyOf(a)))) {
      // The agent we were waiting for arrived; its invite is spent
      waitingForAgent = false;
      latestInvite = null;
      showSetup = false;
    }
    if (!agents.length) showSetup = false;
    const showConnected = !isPrivate && agents.length > 0 && !showSetup;

    privateView.hidden = !isPrivate;
    promoteBtn.hidden = typeof control('onPromoteToShared') !== 'function';
    promoteBtn.disabled = promoteBusy;
    promoteBtn.textContent = promoteBusy ? 'Creating Shared VM…' : 'Move to a Shared VM';
    connected.hidden = !showConnected;
    setup.hidden = isPrivate || showConnected;

    if (showConnected) {
      connectedList.replaceChildren(...agents.map(a => {
        const li = make('li', null, 'connect-agent');
        li.append(make('span', null, 'connect-dot'), make('strong', a.label || 'Agent'));
        const detail = a.summary || a.phase;
        if (detail && detail !== 'online') li.append(make('span', detail, 'connect-agent-detail'));
        li.append(make('span', 'connected', 'connect-agent-state'));
        return li;
      }));
      chatBtn.hidden = !onOpenChat;
      rewindBtn.hidden = !onRewind;
    }
    if (setup.hidden) return;

    const signIn = needsSignIn();
    copyBtn.hidden = signIn;
    signInLink.hidden = !signIn;
    // `needsSignIn` asked for it
    if (signIn) signInLink.href = ask('getSignInUrl', '') as string;
    copyBtn.disabled = busy;
    if (busy) copyBtn.textContent = 'Creating invite…';
    else if (!keepCopyLabel) copyBtn.textContent = 'Copy prompt';

    status.replaceChildren();
    status.dataset.state = error ? 'error' : waitingForAgent ? 'waiting' : signIn ? 'signin' : 'idle';
    if (error) status.append(make('span', error));
    if (waitingForAgent) {
      if (!error) status.append(make('span', 'Copied. Paste it into your agent.', 'connect-copied'));
      const wait = make('span', null, 'connect-wait');
      wait.append(make('span', null, 'connect-dot pending'), 'Waiting for your agent to connect…');
      status.append(wait);
    } else if (signIn) {
      status.append(make('span', 'Sign in to create a one-time invite for your agent.'));
    }

    // The shown prompt: the real invite once one exists, a marked placeholder until the copy creates it
    const pending = wantsInvite() && !latestInvite;
    const shown = promptFor(pending ? { code: INVITE_PLACEHOLDER } : latestInvite);
    if (shown !== lastPrompt) {
      lastPrompt = shown;
      promptPre.textContent = shown;
    }
    promptNote.textContent = pending ? 'Copying fills in a one-time invite code for this VM.' : '';
    promptNote.hidden = !pending;
    promptBox.hidden = signIn;

    chatOnly.hidden = !openMcp();
    const offer = roomAgent?.cloudInfo?.();
    cloud.hidden = !offer?.available;
    if (offer?.available && cloudText.textContent !== offer.description) cloudText.textContent = offer.description ?? '';
    other.hidden = chatOnly.hidden && cloud.hidden;
  }

  render();
  return {
    element,
    update: () => render(),
    destroy(): void { disposed = true; },
  };
}
