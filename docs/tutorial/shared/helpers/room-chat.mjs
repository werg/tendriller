import { roomView, encodeRoom, reactions } from './room-events.mjs';
import { directedRequest } from './room-protocol.mjs';
// Reusable shared Room Chat helper for Tendriller pages.
// Connects a committed Chronolog `mail` topic (default `to: "room"`) to Tendriller's
// built-in floating Chat modal (`window.tendril.chat`), with automatic POSIX account
// claim fallback (`mail:no_account` / `os:name_taken`) and guest sign-in CTA support.

const SYSTEM_USER_NAMES = new Set([
  'local',
  'cloud',
  'root',
  'bin',
  'daemon',
  'adm',
  'lp',
  'sync',
  'shutdown',
  'halt',
  'mail',
  'news',
  'uucp',
  'operator',
  'man',
  'postmaster',
  'cron',
  'ftp',
  'sshd',
  'at',
  'squid',
  'xfs',
  'games',
  'cyrus',
  'vpopmail',
  'ntp',
  'smmsp',
  'guest',
  'nobody',
  'chronolog',
  'messagebus',
  'polkitd',
  'www-data',
  'nginx',
  'postgres',
  'redis',
  'git',
]);

function sanitizeHandle(raw, fallbackSuffix) {
  let cleaned = String(raw ?? 'member')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^[^a-z_]+/u, '')
    .slice(0, 24);
  if (!cleaned || cleaned.startsWith('anon-') || SYSTEM_USER_NAMES.has(cleaned)) {
    cleaned = `user-${fallbackSuffix}`;
  }
  return cleaned;
}

/**
 * Mount a shared Room Chat backed by a Chronolog `mail` topic into Tendriller's
 * built-in floating Chat modal (`window.tendril.chat`).
 *
 * @param {object} options
 * @param {object|null} [options.chat] Runtime chat API (`window.tendril?.chat`).
 * @param {object} [options.session] Page session (`identity` / `status` / `submit`).
 * @param {(updates: Array<object>) => Promise<void>} [options.submit] Custom batch submitter.
 * @param {string} [options.domain='os'] Domain for default `session.submit`.
 * @param {string} [options.osTopic='os'] OS topic name for automatic account claim.
 * @param {string} [options.mailTopic='mail'] Mail topic name.
 * @param {string} [options.roomTo='room'] Target recipient for shared room messages.
 * @param {string} [options.title='Room Chat'] Title shown in the floating Chat drawer.
 * @param {() => boolean} [options.isSignedIn] Returns whether the viewer can post.
 * @param {string|null} [options.signInUrl] Sign-in URL shown in the guest CTA.
 * @param {() => Array<object>|null} [options.getMessages] Returns committed room messages or null before the first snapshot.
 * @param {() => number} [options.getPeerCount] Returns number of remote connected peers.
 * @param {() => string} [options.getPreferredHandle] Preferred POSIX handle for account claim.
 * @param {string} [options.tabId] Stable per-tab suffix for collision-free fallback handles.
 * @param {() => Promise<void>|void} [options.onAfterSend] Optional refresh hook after sending.
 */
export function mountRoomChat({
  chat = typeof window !== 'undefined' ? (window.tendril?.chat ?? null) : null,
  session = null,
  submit = null,
  domain = 'os',
  osTopic = 'os',
  mailTopic = 'mail',
  roomTo = 'room',
  title = 'Room Chat',
  isSignedIn = () => true,
  signInUrl = null,
  getMessages = () => [],
  getPeerCount = () => 0,
  getPreferredHandle = () => 'member',
  tabId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10),
  onAfterSend = null,
  agents = null,
  onConnectAgent = null,
  createFile = null,
} = {}) {
  const submitUpdates =
    typeof submit === 'function'
      ? submit
      : async (updates) => {
          if (!session?.submit) throw new Error('Room chat requires a session or submit handler.');
          const op = await session.submit({ domain, attest: true, updates });
          const done = await op.materialized();
          if (done.outcome !== 'accepted') throw new Error(done.rejectionCode ?? 'Room chat update refused.');
        };

  const mailSendUpdate = (body) => ({
    topic: mailTopic,
    command: 'send',
    input: { command: 'send', arguments: { to: roomTo, body } },
  });

  async function commit(event) {
    if (!isSignedIn()) throw Error('Sign in to join the room chat.');
    const body = encodeRoom(event);
    try {
      await submitUpdates([mailSendUpdate(body)]);
    } catch (err) {
      const msg = String(err?.message ?? err);
      if (!msg.includes('mail:no_account')) throw err;
      const baseName = sanitizeHandle(
        getPreferredHandle() || chat?.snapshot?.()?.userHandle,
        tabId.slice(0, 6),
      );
      try {
        await submitUpdates([
          { topic: osTopic, command: 'account', input: { name: baseName } },
          mailSendUpdate(body),
        ]);
      } catch (err2) {
        if (!String(err2?.message ?? err2).includes('os:name_taken')) throw err2;
        const fallback = `${baseName.slice(0, 19)}-${tabId.slice(0, 4)}`;
        await submitUpdates([
          { topic: osTopic, command: 'account', input: { name: fallback } },
          mailSendUpdate(body),
        ]);
      }
    }
    await onAfterSend?.();
  }

  let closed = false;
  let cache = null;
  let view = { files: new Map(), messages: [] };
  const applied = new Set(),
    pending = new Map();
  const selfKey = () => session?.publicKeyHex || session?.identity?.publicKey || session?.status?.publicKey;
  function sync(force = false) {
    if (closed || !chat) return;
    const signed = Boolean(isSignedIn()),
      key = selfKey();
    const list = getMessages();
    // Only the first committed snapshot can distinguish history from new pings.
    if (list == null) {
      chat.setComposerNotice?.({ message: 'Loading room…', disableComposer: true });
      return;
    }
    const peers = Math.max(0, Number(getPeerCount()) || 0);
    if (
      !force &&
      cache?.signed === signed &&
      cache.key === key &&
      cache.peers === peers &&
      cache.list.length === list.length &&
      list.every(
        (m, i) =>
          m.body === cache.list[i].body &&
          m.timeMs === cache.list[i].timeMs &&
          m.from?.author === cache.list[i].from?.author,
      )
    )
      return;
    cache = { signed, key, list: list.slice(), peers };
    view = roomView(list, key);
    for (const msg of view.messages) if (msg.proposal && applied.has(msg.id)) msg.proposal.status = 'applied';
    chat.setPresence?.({ status: 'online', label: peers + 1 + ' in room · ' + title });
    chat.setComposerNotice?.(
      signed
        ? null
        : {
            message: 'Sign in to join the room chat.',
            ...(signInUrl ? { actionLabel: 'Sign in', actionUrl: signInUrl } : {}),
            disableComposer: true,
          },
    );
    chat.setPeople?.(view.people);
    chat.setMessages([...view.messages, ...pending.values()]);
  }
  async function ask(id, direct) {
    const who = direct.target === 'cloud' ? 'Cloud' : 'Local';
    const note = (text, status) => {
      pending.set(id, { id: 'notice:' + id, role: 'system', status, text });
      sync(true);
    };
    note(who + ' is working on your request…', 'thinking');
    try {
      const data = await agents.request(direct.target, { requestId: id, text: direct.text });
      if (closed) return;
      await commit({
        kind: 'result',
        id,
        requestId: id,
        answer: data.answer,
        ...(data.file ? { file: data.file } : {}),
      });
      pending.delete(id);
      sync(true);
    } catch (error) {
      if (pending.size > 8) pending.delete(pending.keys().next().value);
      note(who + ' · ' + String(error?.message || 'Request interrupted.').slice(0, 180), 'error');
    }
  }
  async function send(rawText, replyTo) {
    const text = String(rawText ?? '').trim();
    if (!text) return;
    if (text.length > 4000) throw Error('Use up to 4,000 characters.');
    const direct = agents ? directedRequest(text) : null;
    if (direct && !agents.group()[direct.target]) throw Error(agents.unavailable(direct.target));
    if (direct && [...pending.values()].filter((m) => m.status === 'thinking').length >= 2)
      throw Error('Wait for a pending request to finish.');
    const id = crypto.randomUUID();
    await commit({ kind: 'post', id, text, ...(replyTo ? { replyTo } : {}) });
    sync();
    // Only the originating tab dispatches after its own successful submission.
    if (direct && !closed) void ask(id, direct);
  }
  const unregister = chat?.register?.({
    title,
    group: agents?.group() ?? { replies: true },
    onSend: ({ text, replyTo }) => send(text, replyTo),
    onConnectAgent: onConnectAgent ?? undefined,
    async onReact({ messageId, emoji, active }) {
      if (!view.messages.some((m) => m.id === messageId) || !reactions.includes(emoji))
        throw Error('Reaction unavailable.');
      await commit({ id: crypto.randomUUID(), kind: 'reaction', to: messageId, emoji, active: !!active });
      sync();
    },
    ...(createFile
      ? {
          async onApplyProposal({ messageId, proposalId }) {
            const file = view.files.get(messageId);
            if (!file || messageId !== proposalId || !isSignedIn()) throw Error('Proposal unavailable.');
            await createFile({ ...file });
            applied.add(messageId);
            sync(true);
          },
        }
      : {}),
  });
  sync();
  return {
    sync,
    send,
    close() {
      closed = true;
      unregister?.();
      agents?.onDisconnect();
    },
  };
}

// A stale review is harmless even if another writer saves while the dialog is open.
// The preflight makes retries idempotent. The read set protects the race after preflight.
export function reviewedRoomFile({ session, submit, canWrite, vfsTopic = 'vfs' }) {
  return async ({ path, text }) => {
    if (!canWrite()) throw Error('Shared file access is required.');
    if (
      !/^\/shared\/proposals\/[0-9a-f-]{36}\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}\.[a-zA-Z0-9]{1,10}$/u.test(path)
    )
      throw Error('Expected a new file under /shared/proposals/.');
    async function read() {
      const view = await session.readView();
      try {
        return await view.query(vfsTopic, {
          query: 'readRange',
          arguments: { path, encoding: 'utf8', length: 10241 },
        });
      } finally {
        view.release?.();
      }
    }
    const existing = await read();
    if (existing?.text === text) return;
    if (existing != null) throw Error('A different file already exists at this path. Your edits are safe.');
    const args = {
      path,
      text,
      mediaType: 'text/plain',
      basedOnReads: { [path]: null },
      expectedVersion: 0,
      onConflict: 'reject',
    };
    await submit([
      { topic: vfsTopic, command: 'writeFile', input: { command: 'writeFile', arguments: args } },
    ]);
    if ((await read())?.text !== text)
      throw Error('The saved file changed. Check the latest shared version.');
  };
}
