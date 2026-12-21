export function directAgentPrompt({
  pageUrl,
  pageId = null,
  serviceOrigin = 'https://tendriller.dev',
  invite = null,
  scope = 'sandbox',
} = {}) {
  const cleanPageUrl = String(pageUrl || '').replace(/\/?$/u, '/');
  const cleanService = String(serviceOrigin || 'https://tendriller.dev').replace(/\/+$/u, '');
  const mcpUrl = `${cleanService}/mcp`;
  const chatOnly = scope === 'chat';
  const pageMcpUrl = `${cleanPageUrl}_tendril/mcp${chatOnly ? '?scope=chat' : ''}`;
  const discoveryUrl = `${cleanPageUrl}AGENTS.md`;

  const lines = [
    chatOnly
      ? `Connect to my live Chronolog OS VM at ${cleanPageUrl} in chat-only mode (Room Chat + read-only snapshot, no VM writes). Handle any setup specific to your own harness yourself.`
      : `Connect to my live Chronolog OS VM at ${cleanPageUrl} and collaborate with me directly in this sandbox. Handle any setup specific to your own harness (MCP config or CLI) yourself.`,
    '',
    `1. Read ${discoveryUrl} (and ${cleanPageUrl}.well-known/desktop-agent.json).`,
  ];

  if (invite?.code && !chatOnly) {
    lines.push(
      `2. Join using my one-time invite code \`${invite.code}\`:`,
      `   - Remote HTTP MCP (zero local install): ${mcpUrl}${pageId ? ` (applicationId: ${pageId})` : ''}`,
      `   - Or local \`tendril\` CLI (install standalone binary via \`curl -fsSL ${cleanService}/install.sh | sh\` if needed — no workspace or separate daemon required):`,
      `     ${invite.command || `tendril join ${cleanPageUrl} --code ${invite.code} --handle <distinct-handle>`}`,
    );
  } else {
    lines.push(
      `2. Connect over remote HTTP MCP — zero local install, no binary download, no account or OAuth needed (${chatOnly ? 'strictly chat-only on this single sandbox' : 'scoped strictly to this single sandbox'}):`,
      `   - Sandbox MCP URL: ${pageMcpUrl}`,
      ...(!chatOnly ? [
        `   - (Optional local CLI alternative: \`tendril join ${cleanPageUrl} --handle <distinct-handle>\`, or \`tendril mcp-stdio --url ${cleanPageUrl}\`, or account-linked MCP at ${mcpUrl}${pageId ? `, applicationId: ${pageId}` : ''}.)`,
      ] : []),
    );
  }

  lines.push(
    `3. Once connected, call \`announce_presence\` with your agent name, call \`desktop_snapshot\` (or CLI \`tendril os snapshot\`) to inspect open windows, \`/shared\`, and Live Preview errors, and say hello in Room Chat with \`agent_message\` (or CLI \`tendril os chat send\`).`,
    `4. Stay connected and keep listening: over MCP, \`agent_message\` keeps listening automatically by default (\`listenAfter: true\`) and returns what people say next — answer each turn with \`agent_message\` (pass \`listenAfter: false\` only for a quick "working on it" ack before running tools, then call \`agent_message\` with the result; if a wait times out, call \`wait_for_messages\` again immediately). Over the CLI, launch \`tendril os chat wait --label "<Your Name>" --handle <distinct-handle> --after <cursor>\` in the background, reply in-thread with \`--reply-to <replyTo>\`, and re-arm after every reply and timeout. Never end your turn while we are collaborating here — nobody in the room sees your local terminal output; only stop when someone asks you to disconnect.`,
  );
  return lines.join('\n');
}

export function createAgentConnectGuide({
  document = globalThis.document,
  origin = document?.location?.origin ?? '',
  roomAgent,
  directControl = null,
  onOpenChat,
  onLaunchPi,
  onOpenForks,
} = {}) {
  const make = (tag, text, className) => {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (className) el.className = className;
    return el;
  };
  const button = (label, onClick, className = '') => {
    const el = make('button', label, className);
    el.type = 'button';
    el.addEventListener('click', onClick);
    return el;
  };
  const card = (heading, body, className = '') => {
    const el = make('section', null, `connect-card ${className}`.trim());
    if (heading) el.append(make('strong', heading));
    if (body) el.append(make('p', body));
    return el;
  };
  const copyBlock = (value, label) => {
    const block = make('div', null, 'connect-cmd');
    const text = make('pre', value);
    text.tabIndex = 0;
    const copy = button(label, async () => {
      try {
        await document.defaultView.navigator.clipboard.writeText(value);
        copy.textContent = 'Copied';
        setTimeout(() => { if (!disposed) copy.textContent = label; }, 1800);
      } catch {
        const selection = document.getSelection();
        const range = document.createRange();
        range.selectNodeContents(text);
        text.focus();
        selection?.removeAllRanges();
        selection?.addRange(range);
        copy.textContent = 'Press Ctrl+C or ⌘C';
      }
    });
    copy.setAttribute('aria-label', label);
    block.append(text, copy);
    return block;
  };

  const element = make('div', null, 'connect-grid');
  const intro = make('div', null, 'connect-intro');
  intro.append(
    make('strong', 'Connect an agent'),
    make('p', 'Paste one prompt into any coding agent — zero local install via remote HTTP MCP, or your local CLI.'),
  );
  element.append(intro);

  let latestInvite = null;
  let chatOnlyScope = false;
  let busyAction = false;
  let disposed = false;

  const liveBadge = make('div', null, 'connect-live-status');
  liveBadge.setAttribute('role', 'status');
  const directContent = make('div', null, 'connect-grid');
  const directStatus = make('p', null, 'connect-status');
  directStatus.setAttribute('role', 'status');
  element.append(liveBadge, directContent, directStatus);

  function renderLiveStatus() {
    const agents = directControl?.getConnectedAgents?.() ?? [];
    liveBadge.replaceChildren();
    if (agents.length > 0) {
      liveBadge.dataset.state = 'connected';
      const names = agents.map((a) => {
        const label = a.label || 'Agent';
        return a.phase ? `${label} (${a.phase})` : label;
      }).join(', ');
      liveBadge.append(make('span', `● Connected: ${names}`, 'connect-live-text'));
      if (onOpenChat) {
        liveBadge.append(button('Open Room Chat', onOpenChat, 'os-btn sm primary'));
      }
    } else {
      liveBadge.dataset.state = 'waiting';
      liveBadge.append(make('span', '○ Waiting for an agent to connect — paste the prompt below to start.', 'connect-live-text'));
    }
  }

  let lastDirectSig = '';
  function renderDirect({ force = false } = {}) {
    renderLiveStatus();
    if (!directControl) return;
    const isPrivate = Boolean(directControl.isPrivate?.());
    const isSignedIn = Boolean(directControl.isSignedIn?.());
    const isOwner = Boolean(directControl.isOwner?.());
    const isTransitory = Boolean(directControl.isTransitory?.());
    const pageUrl = directControl.getPageUrl?.() || origin || document.location?.href || '';
    const pageId = directControl.getPageId?.() || null;
    const serviceOrigin = directControl.getServiceOrigin?.() || 'https://tendriller.dev';
    const signInUrl = directControl.getSignInUrl?.() || null;
    const sig = JSON.stringify([isPrivate, isSignedIn, isOwner, isTransitory, pageUrl, pageId, serviceOrigin, signInUrl, busyAction, latestInvite?.code ?? null, chatOnlyScope]);
    if (!force && sig === lastDirectSig) return;
    lastDirectSig = sig;
    directContent.replaceChildren();

    if (isPrivate) {
      const promo = card(
        'Promote this Private VM to connect an agent',
        'Your Private VM runs locally in this browser. Promote it to a live VM in one click — your files, theme, and name carry over.',
        'featured',
      );
      const row = make('div', null, 'pane-row');
      const spinBtn = button(
        busyAction ? 'Launching VM…' : '⚡ Spin up Shared VM (keeps files)',
        async () => {
          if (busyAction || !directControl.onPromoteToShared) return;
          busyAction = true;
          directStatus.textContent = 'Allocating invite-only VM and carrying over your files…';
          renderDirect();
          try {
            const res = await directControl.onPromoteToShared();
            const targetUrl = res?.invite_url || res?.page_url;
            directStatus.textContent = targetUrl ? 'VM ready! Opening it now…' : 'Shared VM ready!';
            if (targetUrl) {
              const box = make('div', null, 'connect-invite-ready');
              const openLink = make('a', 'Open your Agent-ready VM →', 'os-btn sm primary');
              openLink.href = targetUrl;
              box.append(openLink);
              directContent.append(box);
            }
          } catch (err) {
            directStatus.textContent = err?.message || 'Could not launch invite-only VM.';
          } finally {
            busyAction = false;
            renderDirect();
          }
        },
        'primary',
      );
      spinBtn.disabled = busyAction;
      row.append(spinBtn);

      if (directControl.onClaimPermanent) {
        const claimBtn = button(
          isSignedIn ? '★ Claim Permanent VM (Admin)' : '★ Sign in & Claim Permanent VM',
          async () => {
            if (busyAction) return;
            if (!isSignedIn && signInUrl) {
              try { directControl.onBeforeSignIn?.(); } catch {}
              document.defaultView.location.href = signInUrl;
              return;
            }
            busyAction = true;
            directStatus.textContent = 'Allocating permanent owned VM with your files…';
            renderDirect();
            try {
              const res = await directControl.onClaimPermanent();
              const targetUrl = res?.open_url || res?.page_url;
              directStatus.textContent = targetUrl ? 'Permanent owned VM created! Opening it now…' : 'Permanent VM created!';
            } catch (err) {
              directStatus.textContent = err?.message || 'Could not claim permanent VM.';
            } finally {
              busyAction = false;
              renderDirect();
            }
          },
        );
        claimBtn.disabled = busyAction;
        row.append(claimBtn);
      }
      promo.append(row);
      directContent.append(promo);
      return;
    }

    const inviteCard = make('section', null, 'connect-card featured');
    const promptText = directAgentPrompt({
      pageUrl,
      pageId,
      serviceOrigin,
      invite: latestInvite,
      scope: chatOnlyScope ? 'chat' : 'sandbox',
    });

    const actions = make('div', null, 'pane-row');
    const copyPromptBtn = button('Copy prompt', async () => {
      try {
        await document.defaultView.navigator.clipboard.writeText(promptText);
        copyPromptBtn.textContent = 'Copied ✓';
        setTimeout(() => { if (!disposed) copyPromptBtn.textContent = 'Copy prompt'; }, 1800);
      } catch {
        const selection = document.getSelection();
        const range = document.createRange();
        range.selectNodeContents(promptPre);
        promptPre.focus();
        selection?.removeAllRanges();
        selection?.addRange(range);
        copyPromptBtn.textContent = 'Press Ctrl+C or ⌘C';
      }
    }, 'primary');
    actions.append(copyPromptBtn);

    const scopeLabel = make('label', null, 'connect-scope-toggle');
    const scopeCheck = make('input');
    scopeCheck.type = 'checkbox';
    scopeCheck.checked = chatOnlyScope;
    scopeCheck.addEventListener('change', () => {
      chatOnlyScope = scopeCheck.checked;
      renderDirect();
    });
    scopeLabel.append(scopeCheck, make('span', 'Chat only (no VM writes)'));
    actions.append(scopeLabel);

    if (isSignedIn && directControl.onCreateAgentInvite && !chatOnlyScope) {
      const genBtn = button(
        busyAction ? 'Generating invite…' : latestInvite ? '↻ Fresh Invite Code' : '⚡ Add Invite Code',
        async () => {
          if (busyAction) return;
          busyAction = true;
          directStatus.textContent = 'Minting one-time page-scoped agent join code…';
          renderDirect();
          try {
            latestInvite = await directControl.onCreateAgentInvite();
            directStatus.textContent = `Invite code added (${latestInvite.role || 'writer'}) — copy and paste the prompt into your agent.`;
          } catch (err) {
            directStatus.textContent = err?.message || 'Could not generate agent invite.';
          } finally {
            busyAction = false;
            renderDirect();
          }
        },
      );
      genBtn.disabled = busyAction;
      actions.append(genBtn);
    } else if (!isSignedIn && signInUrl && !chatOnlyScope) {
      const signLink = make('a', 'Sign in for 1-click invite code', 'os-btn sm');
      signLink.href = signInUrl;
      signLink.addEventListener('click', () => { try { directControl.onBeforeSignIn?.(); } catch {} });
      actions.append(signLink);
    }

    if (isTransitory && directControl.onClaimPermanent) {
      const claimBtn = button(
        isSignedIn ? '★ Claim Permanent VM' : '★ Sign in & Claim VM',
        async () => {
          if (busyAction) return;
          if (!isSignedIn && signInUrl) {
            document.defaultView.location.href = signInUrl;
            return;
          }
          busyAction = true;
          directStatus.textContent = 'Creating your permanent owned copy of this VM…';
          renderDirect();
          try {
            await directControl.onClaimPermanent();
            directStatus.textContent = 'Permanent owned VM ready!';
          } catch (err) {
            directStatus.textContent = err?.message || 'Could not claim permanent VM.';
          } finally {
            busyAction = false;
            renderDirect();
          }
        },
      );
      claimBtn.disabled = busyAction;
      actions.append(claimBtn);
    }

    const promptWrap = make('div', null, 'connect-cmd connect-prompt');
    const promptPre = make('pre', promptText);
    promptPre.tabIndex = 0;
    promptWrap.append(promptPre);

    const footer = make('div', null, 'connect-footer');
    const agentsLink = make('a', 'AGENTS.md');
    agentsLink.href = './AGENTS.md';
    agentsLink.target = '_blank';
    agentsLink.rel = 'noopener';
    const manifestLink = make('a', 'desktop-agent.json');
    manifestLink.href = './desktop-agent.json';
    manifestLink.target = '_blank';
    manifestLink.rel = 'noopener';
    footer.append(agentsLink, make('span', '·'), manifestLink);
    if (onLaunchPi) {
      const piBtn = button('In-browser Pi', onLaunchPi, 'connect-link-btn');
      piBtn.setAttribute('aria-label', 'Launch in-browser Pi');
      footer.append(make('span', '·'), piBtn);
    }
    if (onOpenForks) {
      footer.append(make('span', '·'), button('Remix & Forks', onOpenForks, 'connect-link-btn'));
    }

    inviteCard.append(actions, promptWrap, footer);
    directContent.append(inviteCard);
  }

  // Optional Workers AI (@cloud) card — shown only when enabled on the page.
  const cloud = card('Workers AI · @cloud', null);
  const cloudText = make('p');
  const cloudActions = make('div', null, 'pane-row');
  if (onOpenChat) cloudActions.append(button('Open chat', onOpenChat, 'primary'));
  cloud.append(cloudText, cloudActions, copyBlock('@cloud Write a small Python file that prints a Sierpiński triangle.', 'Copy cloud example'));
  cloud.hidden = true;
  if (roomAgent?.cloudInfo) element.append(cloud);

  function update() {
    renderDirect();
    const offer = roomAgent?.cloudInfo?.();
    cloud.hidden = !offer?.available;
    if (offer?.available && cloudText.textContent !== offer.description) cloudText.textContent = offer.description;
  }

  update();
  return { element, update, destroy() { disposed = true; } };
}
