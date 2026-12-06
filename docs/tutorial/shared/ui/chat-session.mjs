// Connects @tendriller/runtime/voice's mountAgentChat to a multi-agent Chronolog
// session: durable agentMessage/agentReceipt feed (chat + agents backchannel),
// runtime.agents roster + primary selection, ephemeral multi-agent Agent Cards,
// concurrent streaming previews, and non-blocking primary failover UX.
import {
  evaluateFailover,
  messageDelivery,
  parseAddressing, verifiedAgentHandle, normalizePublicKeyHex,
  shouldAgentRespond, watchAgentsPresence,
  watchAgentStreams,
} from '../helpers/agent-requests.mjs';
import { enableHostedMcp } from '../helpers/hosted-mcp.mjs';

/** Stored is not the same as received. Only an addressed live worker or
 * a durable receipt/reply can clear this conservative UI notice. */
export function unconfirmedChatDelivery(message, { roster, liveMap, feed, firstObservedAt, now = Date.now() }) {
  const ageAnchor = Number.isSafeInteger(message?.atMs) ? message.atMs : firstObservedAt;
  if (!message || message.expectReply === false || !Number.isSafeInteger(ageAnchor)
    || now - ageAnchor < 10_000 || messageDelivery(message, feed) !== 'delivered') return false;
  return !(roster?.agents ?? []).some(agent => {
    const key = normalizePublicKeyHex(agent.public_key);
    const worker = key ? liveMap?.[key] : null;
    return worker?.enrolled === true && worker.chatReceiverActive === true
      && shouldAgentRespond(message, { selfPublicKey: key, selfHandle: agent.handle, roster });
  });
}

export async function mountConnectedAgentChat({
  runtime = window.tendril,
  session,
  peers,
  container,
  title = 'Assistant',
  layout = container ? 'embedded' : 'dock',
  open,
  room: initialRoom = 'main',
  extraAgents = null,
  onNavigate,
  consentMode = 'auto',
  autoSendVoice = true,
  voiceOutput = 'browser',
  autoSpeak = false,
  handsFreeLoop = false,
  onAttach,
  loadVoice = () => (typeof runtime.loadVoice === 'function' ? runtime.loadVoice() : import(runtime.assetUrl('voice.mjs'))),
} = {}) {
  if (!runtime) throw Error('mountConnectedAgentChat requires window.tendril runtime');
  if (!session) throw Error('mountConnectedAgentChat requires a Chronolog session');

  const voiceModule = await loadVoice();
  const stop = new AbortController();
  const lifetime = AbortSignal.any([stop.signal, session.signal].filter(Boolean));
  const optimistic = new Map();
  let lastFeed = { messages: [], activity: [], rooms: {}, receipts: {} };
  let firstObserved = new Map();
  // Only locally authored messages in the current feed need a fallback.
  const deliveryId = message => message?.eventId || message?.operationId;
  let liveMap = {};
  let activeRoom = initialRoom || 'main';
  let dynamicAgents = typeof extraAgents === 'function' ? (extraAgents() ?? []) : (Array.isArray(extraAgents) ? extraAgents : []);
  let admittedMembers = new Map(); // normalized pubkey hex -> { subject, accountId, label }
  let myAccountId = null;
  let selectedTarget = null; // null = primary, agent.id = specific agent, '*' = @all
  let primaryOfflineSinceMs = null;
  let dismissedFailoverFor = null;
  let switchedFromPrimaryId = null;
  let refreshTail = Promise.resolve();

  const currentRoster = () => {
    const base = runtime.agents?.snapshot?.() ?? { primary_agent_id: null, agents: [], can_manage: false };
    const extra = typeof extraAgents === 'function' ? (extraAgents() ?? []) : dynamicAgents;
    if (!Array.isArray(extra) || !extra.length) return base;
    const seen = new Set(base.agents.map(a => String(a.handle ?? '').toLowerCase()));
    const merged = [...base.agents];
    for (const item of extra) {
      const h = String(item?.handle ?? '').toLowerCase();
      if (!h || seen.has(h)) continue;
      seen.add(h);
      merged.push({
        id: item.id ?? `session:${h}`,
        handle: h,
        bio: item.bio ?? (item.harness ? `${item.harness}${item.machine ? ` · ${item.machine}` : ''}` : ''),
        public_key: item.public_key ?? item.publicKey ?? '',
        kind: item.kind ?? 'workspace',
        is_primary: Boolean(item.is_primary ?? item.isPrimary),
      });
    }
    return { ...base, agents: merged };
  };
  const agentByKey = key => {
    const author = normalizePublicKeyHex(key);
    return author ? currentRoster().agents.find(a => normalizePublicKeyHex(a.public_key) === author) ?? null : null;
  };
  const agentByHandle = handle => {
    if (!handle) return null;
    const h = String(handle).toLowerCase();
    return currentRoster().agents.find(a => String(a.handle ?? '').toLowerCase() === h) ?? null;
  };
  const agentById = id => currentRoster().agents.find(a => a.id === id) ?? null;

  const refreshAdmissionMembers = async () => {
    try {
      const admission = typeof session.topic === 'function' ? await session.topic('$admission') : null;
      const members = admission?.members && typeof admission.members === 'object' ? admission.members : null;
      if (!members) return;
      const next = new Map();
      const myKey = session.identity?.publicKey;
      for (const [pk, info] of Object.entries(members)) {
        if (!info || typeof info !== 'object') continue;
        const accountId = info.attested?.accountId ?? info.accountId ?? null;
        const subject = info.subject ?? (info.agent ? 'agent' : 'device');
        const label = info.attested?.name ?? info.attested?.email ?? info.label ?? (accountId ? `Member ${String(accountId).slice(-6)}` : null);
        next.set(pk.toLowerCase(), { subject, accountId, label });
        if (myKey && pk.toLowerCase() === myKey.toLowerCase() && accountId) myAccountId = accountId;
      }
      admittedMembers = next;
    } catch { /* optional */ }
  };

  const syncRosterToUi = () => {
    const roster = currentRoster();
    const items = roster.agents.map(agent => {
      const live = liveMap[agent.public_key] ?? liveMap[agent.id];
      const state = agent.kind === 'hosted-mcp'
        ? 'online'
        : (live?.state ?? 'unknown');
      return {
        id: agent.id,
        handle: agent.handle,
        bio: agent.bio,
        publicKey: agent.public_key,
        kind: agent.kind,
        isPrimary: agent.id === roster.primary_agent_id || agent.is_primary,
        state,
        enrolled: agent.kind === 'hosted-mcp' ? true : live?.enrolled,
      };
    });
    chat.setRoster({
      primaryId: roster.primary_agent_id ?? null,
      agents: items,
      targetId: selectedTarget,
      canSetPrimary: Boolean(roster.can_manage),
    });
    updateFailoverBanner();
  };

  const renderFeed = () => {
    const roster = currentRoster();
    const myKey = session.identity?.publicKey?.toLowerCase();
    const sourceMessages = activeRoom === 'all'
      ? lastFeed.messages
      : (lastFeed.messages ?? []).filter(m => (m.room ?? 'main') === activeRoom);
    const chatMessages = sourceMessages.map(m => {
      const authorKey = String(m.author ?? '').toLowerCase();
      const member = admittedMembers.get(authorKey) ?? null;
      const explicitAgent = agentByHandle(verifiedAgentHandle(m, roster.agents));
      const rosterAgent = explicitAgent ?? agentByKey(m.author);
      const isAgent = Boolean(explicitAgent || rosterAgent || member?.subject === 'agent');
      const isMe = !isAgent && (authorKey === myKey || (myAccountId !== null && member?.subject === 'device' && member?.accountId === myAccountId));
      const isHumanTeammate = !isAgent && !isMe && member?.subject === 'device';
      const toHandles = Array.isArray(m.toHandles) && m.toHandles.length
        ? m.toHandles
        : (m.to ?? []).map(target => {
            if (target === '*') return '*';
            const hit = agentByKey(target);
            return hit ? hit.handle : target.slice(0, 8);
          });
      let attachments;
      if (Array.isArray(m.attachments) && m.attachments.length > 0) {
        let refsById = {};
        if (typeof m.data === 'string' && m.data.trim().startsWith('{')) {
          try {
            const parsed = JSON.parse(m.data);
            if (parsed && typeof parsed.attachmentRefs === 'object' && parsed.attachmentRefs) {
              refsById = parsed.attachmentRefs;
            }
          } catch { /* ignore */ }
        }
        attachments = m.attachments.map(a => ({
          contentId: a.contentId,
          name: a.name || 'image',
          mime: a.mime || 'application/octet-stream',
          ...(typeof a.size === 'number' ? { size: a.size } : {}),
          ...(refsById[a.contentId] !== undefined ? { ref: refsById[a.contentId] } : {}),
        }));
      }
      return {
        id: m.operationId || `${m.author}:${m.eventId}`,
        role: isMe ? 'user' : isHumanTeammate ? 'member' : 'agent',
        text: m.text,
        at: m.atMs ?? undefined,
        ...(isMe ? { status: messageDelivery(m, lastFeed) } : {}),
        ...(isHumanTeammate ? { senderLabel: member?.label || 'Teammate' } : {}),
        ...(isAgent && rosterAgent ? {
          senderHandle: rosterAgent.handle,
          senderId: rosterAgent.id,
          isPrimary: rosterAgent.id === roster.primary_agent_id || rosterAgent.is_primary,
        } : {}),
        ...(toHandles.length ? { toHandles } : {}),
        ...(attachments ? { attachments } : {}),
      };
    });
    for (const pending of optimistic.values()) {
      if ((pending.room ?? 'main') !== activeRoom && activeRoom !== 'all') continue;
      if (!chatMessages.some(m => m.id === pending.id)) chatMessages.push(pending);
    }
    chat.setMessages(chatMessages);

    const activityItems = lastFeed.activity.map(item => {
      const sender = agentByHandle(verifiedAgentHandle(item, roster.agents)) ?? agentByKey(item.author);
      const toHandles = Array.isArray(item.toHandles) && item.toHandles.length
        ? item.toHandles
        : (item.to ?? []).map(t => t === '*' ? '*' : (agentByKey(t)?.handle ?? t.slice(0, 8)));
      return {
        id: item.operationId || `${item.author}:${item.eventId}`,
        senderHandle: sender?.handle ?? item.author.slice(0, 8),
        toHandles,
        text: item.text,
        at: item.atMs ?? undefined,
      };
    });
    chat.setActivity(activityItems);
    updateFailoverBanner();
  };

  const sendMessage = async ({ text, context, explicitTo, explicitToHandles, files }) => {
    const roster = currentRoster();
    const messageText = String(text ?? '').trim() || (files?.length ? (files.length === 1 ? 'Sent an image' : `Sent ${files.length} images`) : '');
    const parsed = parseAddressing(messageText, roster, { allowUnknownHandles: true });
    let to = explicitTo ?? parsed.to;
    let toHandles = explicitToHandles ?? parsed.toHandles ?? [];
    if (!explicitTo && !explicitToHandles && to.length === 0 && toHandles.length === 0 && selectedTarget) {
      if (selectedTarget === '*') {
        to = ['*'];
        toHandles = ['*'];
      } else {
        const chosen = agentById(selectedTarget);
        const isPrimary = chosen && (chosen.id === roster.primary_agent_id || chosen.is_primary);
        if (chosen && !isPrimary) {
          if (chosen.public_key) to = [chosen.public_key];
          if (chosen.handle) toHandles = [chosen.handle.toLowerCase()];
        }
      }
    }
    const operationId = crypto.randomUUID();
    const body = context ? `[Context: ${typeof context === 'string' ? context : JSON.stringify(context)}]\n${messageText}` : messageText;
    const attachments = [];
    const attachmentRefs = {};
    if (Array.isArray(files) && files.length > 0 && session.content?.put) {
      const visibility = session.genesis?.privateLog === false ? 'public' : 'private';
      for (const file of files) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const stored = await session.content.put(bytes, {
          visibility,
          mediaType: file.type || 'image/png',
          deduplicate: true,
        });
        const contentId = stored.id || stored.hash;
        attachmentRefs[contentId] = stored;
        attachments.push({
          contentId,
          name: file.name || 'image.png',
          mime: file.type || 'image/png',
          size: file.size,
        });
      }
    }
    optimistic.set(operationId, {
      id: operationId,
      room: activeRoom === 'all' ? 'main' : activeRoom,
      role: 'user',
      text: messageText,
      at: Date.now(),
      status: 'sending',
      ...(toHandles.length ? { toHandles } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(context ? { contextLabel: typeof context === 'string' ? context : context.title || 'Card' } : {}),
    });
    renderFeed();
    try {
      const targetRoom = activeRoom === 'all' ? 'main' : activeRoom;
      const payload = {
        channel: 'chat',
        ...(targetRoom !== 'main' ? { room: targetRoom } : {}),
        to,
        ...(toHandles.length ? { toHandles } : {}),
        text: body.slice(0, 8000),
        ...(attachments.length ? { attachments, data: JSON.stringify({ attachmentRefs }) } : {}),
      };
      const op = await session.command('agentMessage', payload, { operationId });
      const item = optimistic.get(operationId);
      if (item) { item.status = 'delivered'; renderFeed(); }
      const materialized = await op.materialized({ signal: AbortSignal.any([lifetime, AbortSignal.timeout(20_000)]) });
      if (materialized.outcome === 'rejected') {
        throw Error(`Currently rejected (${materialized.rejectionCode ?? 'domain guard'}); original operation ${operationId} remains inspectable.`);
      }
      optimistic.delete(operationId);
      await refreshFeed();
    } catch (error) {
      const item = optimistic.get(operationId);
      if (item) { item.status = 'error'; renderFeed(); }
      throw error;
    }
  };

  const chat = voiceModule.mountAgentChat(runtime, {
    container,
    title,
    layout,
    open,
    consentMode,
    autoSendVoice,
    voiceOutput,
    autoSpeak,
    handsFreeLoop,
    onAttach,
    ...(typeof onNavigate === 'function' ? { onNavigate } : {}),
    onSelectTarget(target) {
      selectedTarget = target;
      syncRosterToUi();
    },
    async onSetPrimary(agentId) {
      await runtime.agents.setPrimary(agentId);
      selectedTarget = null;
      dismissedFailoverFor = null;
      syncRosterToUi();
    },
    async onSend({ text, context, files }) {
      await sendMessage({ text, context, files });
    },
  });

  const lastUnansweredUserMessage = () => {
    const myKey = session.identity?.publicKey;
    for (let i = lastFeed.messages.length - 1; i >= 0; i--) {
      const msg = lastFeed.messages[i];
      if (msg.author !== myKey) continue;
      if ((msg.to ?? []).length > 0) continue; // Only general messages depend on primary
      const delivery = messageDelivery(msg, lastFeed);
      if (delivery === 'delivered') {
        return { ...msg, sentAtMs: msg.atMs ?? Date.now() };
      }
      break;
    }
    return null;
  };

  const updateFailoverBanner = () => {
    const roster = currentRoster();
    const online = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    const primary = roster.agents.find(a => a.id === roster.primary_agent_id || a.is_primary) ?? null;

    // Track how long the current primary has been offline.
    if (primary && primary.kind !== 'hosted-mcp') {
      const live = liveMap[primary.public_key] ?? liveMap[primary.id];
      const healthy = live?.state === 'online' || live?.state === 'busy';
      if (healthy) primaryOfflineSinceMs = null;
      else if (primaryOfflineSinceMs === null) primaryOfflineSinceMs = Date.now();
    } else {
      primaryOfflineSinceMs = null;
    }

    // If we previously switched away from a primary and it came back online, offer a gentle return chip.
    if (switchedFromPrimaryId && switchedFromPrimaryId !== roster.primary_agent_id) {
      const original = agentById(switchedFromPrimaryId);
      const origLive = original ? (liveMap[original.public_key] ?? liveMap[original.id]) : null;
      if (original && (origLive?.state === 'online' || origLive?.state === 'busy')) {
        chat.setBanner({
          kind: 'info',
          message: `@${original.handle} is back online.`,
          actions: [
            { id: 'restore', label: roster.can_manage ? `Make @${original.handle} primary again` : `Switch back to @${original.handle}`, primary: true },
          ],
          async onAction() {
            if (roster.can_manage) await runtime.agents.setPrimary(original.id);
            else selectedTarget = original.id;
            switchedFromPrimaryId = null;
            chat.setBanner(null);
            syncRosterToUi();
          },
          onDismiss() {
            switchedFromPrimaryId = null;
            chat.setBanner(null);
          },
        });
        return;
      }
    }

    const failover = evaluateFailover({
      roster,
      liveMap,
      online,
      lastPendingUserMessage: lastUnansweredUserMessage(),
      primaryOfflineSinceMs,
    });
    if (!failover || dismissedFailoverFor === failover.primary.id) {
      const myKey = session.identity?.publicKey;
      const latest = (lastFeed.messages ?? []).findLast(msg => msg.author === myKey
        && (activeRoom === 'all' || (msg.room ?? 'main') === activeRoom));
      chat.setBanner(unconfirmedChatDelivery(latest, { roster, liveMap, feed: lastFeed, firstObservedAt: firstObserved.get(deliveryId(latest)) }) ? {
        kind: 'info',
        message: 'Your message is saved. No listener is confirmed for it, so it may not get a reply.',
      } : null);
      return;
    }

    const { primary: p, backup, lastPendingUserMessage: pending } = failover;
    const reasonText = failover.reason === 'stopped'
      ? `@${p.handle} stopped.`
      : failover.reason === 'unacknowledged'
        ? `@${p.handle} hasn't picked up your last message.`
        : `@${p.handle} appears offline.`;
    const actions = roster.can_manage
      ? [
          ...(pending ? [{ id: 'switch-forward', label: `Switch primary to @${backup.handle} & forward`, primary: true }] : []),
          { id: 'switch', label: `Switch primary to @${backup.handle}`, primary: !pending },
        ]
      : [
          ...(pending ? [{ id: 'target-forward', label: `Send to @${backup.handle}`, primary: true }] : []),
          { id: 'target', label: `Message @${backup.handle} for now`, primary: !pending },
        ];

    chat.setBanner({
      kind: 'warning',
      message: `${reasonText} @${backup.handle} is online.`,
      actions,
      async onAction(actionId) {
        switchedFromPrimaryId = p.id;
        if (actionId === 'switch' || actionId === 'switch-forward') {
          await runtime.agents.setPrimary(backup.id);
          selectedTarget = null;
        } else {
          selectedTarget = backup.id;
        }
        chat.setBanner(null);
        syncRosterToUi();
        if ((actionId === 'switch-forward' || actionId === 'target-forward') && pending) {
          await sendMessage({
            text: pending.text,
            explicitTo: [backup.public_key],
          });
        }
      },
      onDismiss() {
        dismissedFailoverFor = p.id;
        chat.setBanner(null);
      },
    });
  };

  const refreshFeed = () => {
    const pending = refreshTail.then(async () => {
      if (lifetime.aborted) return;
      try {
        await refreshAdmissionMembers();
        const result = await session.query('agentFeed', null);
        if (result?.value) {
          lastFeed = result.value;
          const observedNow = Date.now(), stillVisible = new Map();
          for (const message of lastFeed.messages ?? []) {
            const id = deliveryId(message);
            if (id && message.author === session.identity?.publicKey && !Number.isSafeInteger(message.atMs)) {
              stillVisible.set(id, firstObserved.get(id) ?? observedNow);
            }
          }
          firstObserved = stillVisible;
          renderFeed();
        }
      } catch { /* Initial or transient read failure retries on next change. */ }
    });
    refreshTail = pending.catch(() => {});
    return pending;
  };

  const presence = watchAgentsPresence(session, {
    signal: lifetime,
    onChange(snap) {
      liveMap = snap;
      runtime.agents?.reportLiveStatus?.(snap);
      syncRosterToUi();
    },
  });

  const streams = watchAgentStreams(session, {
    signal: lifetime,
    onChange(entries) {
      chat.setStreamingReplies(entries.map(e => ({
        id: e.id,
        senderHandle: e.senderHandle ?? agentByKey(e.author)?.handle,
        text: e.text,
      })));
    },
  });

  const offAgents = runtime.agents?.onChange?.(() => {
    syncRosterToUi();
    renderFeed();
  }) ?? (() => {});

  const failoverTicker = setInterval(updateFailoverBanner, 5_000);
  const onOnlineChange = () => updateFailoverBanner();
  if (typeof window !== 'undefined') {
    window.addEventListener('online', onOnlineChange);
    window.addEventListener('offline', onOnlineChange);
  }

  const changeLoop = (async () => {
    try {
      for await (const _change of session.changes({ signal: lifetime })) {
        await refreshFeed();
      }
    } catch { /* closed */ }
  })();

  const hostedMcp = peers
    ? enableHostedMcp({ runtime, session, peers, label: title, signal: lifetime })
    : null;

  await runtime.agents?.refresh?.().catch(() => {});
  syncRosterToUi();
  await refreshFeed();

  return Object.freeze({
    ...chat,
    get room() { return activeRoom; },
    setRoom(nextRoom) {
      activeRoom = nextRoom || 'main';
      renderFeed();
    },
    setExtraAgents(list) {
      dynamicAgents = Array.isArray(list) ? list : [];
      syncRosterToUi();
      renderFeed();
    },
    sendMessage,
    refresh: refreshFeed,
    syncHostedMcp: () => hostedMcp?.syncNow?.() ?? Promise.resolve({ supported: false, uploaded: 0, merged: 0 }),
    done: changeLoop,
    close() {
      stop.abort();
      clearInterval(failoverTicker);
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', onOnlineChange);
        window.removeEventListener('offline', onOnlineChange);
      }
      hostedMcp?.close();
      offAgents();
      presence.close();
      streams.close();
      chat.dispose();
    },
  });
}
