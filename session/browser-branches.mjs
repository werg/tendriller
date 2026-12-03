// Cross-origin browser forks exchange public device keys and recipient-encrypted
// packages. Source and target Workers retain all plaintext state and epoch keys.
import { decodeRecord, encodeRecord, unsealRecipientBox } from '@chronolog/peer-session';
import { decodePageFork, encodePageFork, forkPage } from './branches.mjs';
import { assertValid } from '../contract/index.mjs';

const PROTOCOL = 'tendriller/page-fork/v1';
const HEX = /^[0-9a-f]{64}$/u;
const requestId = value => typeof value === 'string' && /^[A-Za-z0-9-]{8,96}$/u.test(value);
const failure = (code, message = code) => Object.assign(Error(message), { code });
const channelName = (applicationId, id) => `${PROTOCOL}:${applicationId}:${id}`;
const receivedKey = (applicationId, id) => `tendriller/forks/received/${applicationId}/${id}`;
const sentKey = id => `tendriller/forks/sent/${id}`;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function handoffOf(configuration) {
  const value = configuration?.forkHandoff;
  if (!value) return null;
  if (!requestId(value.requestId) || !HEX.test(value.parentLogId ?? '') || !['closed', 'open'].includes(value.mode) ||
      typeof value.label !== 'string' || value.label.length > 100 || typeof value.keepParentWriters !== 'boolean' ||
      !['clean', 'state', 'follow'].includes(value.starter) || (value.starter === 'follow') !== (value.mode === 'open') ||
      (value.keepParentWriters && value.mode !== 'open') || new URL(value.sourceOrigin).origin !== value.sourceOrigin) throw failure('PAGE_FORK_HANDOFF_INVALID');
  return value;
}

/** The page document relays encrypted messages only; called by openBrowserOwner. */
export function openForkHandoffReceiver(configuration) {
  const handoff = handoffOf(configuration);
  if (!handoff || !globalThis.window?.opener) return null;
  const source = window.opener, targetOrigin = window.location.origin;
  const channel = new BroadcastChannel(channelName(configuration.applicationId, handoff.requestId));
  const identity = { protocol: PROTOCOL, requestId: handoff.requestId, applicationId: configuration.applicationId };
  const receive = event => {
    if (event.source !== source || event.origin !== handoff.sourceOrigin || event.data?.protocol !== PROTOCOL ||
        event.data.requestId !== handoff.requestId || event.data.applicationId !== configuration.applicationId) return;
    if (event.data.type === 'package') channel.postMessage(event.data);
  };
  window.addEventListener('message', receive);
  channel.onmessage = ({ data }) => {
    if (data?.type === 'keys') source.postMessage({ ...data, ...identity, targetOrigin }, handoff.sourceOrigin);
  };
  return {
    complete(info) { source.postMessage({ ...identity, type: 'ready', logId: info.logId, parentLogId: info.parentLogId,
      page_url: configuration.page_url }, handoff.sourceOrigin); },
    close() { window.removeEventListener('message', receive); channel.close(); },
  };
}

/** Target Worker: receive a private branch sealed to this device's own wrap keys. */
export async function receiveBrowserPageFork({ configuration, device, metadata, signal }) {
  const handoff = handoffOf(configuration);
  if (!handoff) throw failure('PAGE_FORK_HANDOFF_INVALID');
  const key = receivedKey(configuration.applicationId, handoff.requestId);
  const cached = await device.store.get(key);
  if (cached) return decodePageFork(cached);
  if (configuration.forkReceiverPresent !== true) throw failure('PAGE_FORK_SOURCE_REQUIRED', 'Return to the source page’s Forks and branches panel and retry this fork. Keep that page open until transfer completes.');
  const channel = new BroadcastChannel(channelName(configuration.applicationId, handoff.requestId));
  const keys = { type: 'keys', publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey,
    pqWrapKey: device.pqWrapKey?.publicKey, hostKey: metadata.hostAttestationKey, accounts: metadata.admissionAccounts,
    parentLogId: handoff.parentLogId };
  try {
    return await new Promise((resolve, reject) => {
      let opening = false, settled = false;
      const finish = (error, branch) => { if (settled) return; settled = true; clearInterval(retry); clearTimeout(deadline); signal?.removeEventListener('abort', aborted); error ? reject(error) : resolve(branch); };
      const aborted = () => finish(signal.reason ?? failure('PAGE_FORK_CANCELLED'));
      const retry = setInterval(() => channel.postMessage(keys), 500);
      const deadline = setTimeout(() => finish(failure('PAGE_FORK_SOURCE_REQUIRED', 'The source page did not finish the encrypted transfer. Return there and retry this same fork.')), 110_000);
      channel.onmessage = async ({ data }) => {
        if (opening || data?.protocol !== PROTOCOL || data.type !== 'package' || data.requestId !== handoff.requestId || data.applicationId !== configuration.applicationId) return;
        opening = true;
        try {
          if (data.sealed?.logId !== handoff.parentLogId) throw failure('PAGE_FORK_IDENTITY_MISMATCH');
          const branch = decodePageFork(await unsealRecipientBox(device, data.sealed));
          const creator = branch.genesis.initialTopics.$admission?.members?.[device.identity.publicKey];
          if (branch.parentLogId !== handoff.parentLogId || branch.mode !== handoff.mode || !creator?.administrator || !creator.reader || !creator.writer ||
              creator.wrapKey !== device.wrapKey.publicKey) throw failure('PAGE_FORK_IDENTITY_MISMATCH');
          await device.store.put(key, encodePageFork(branch), { durability: 'strict' });
          finish(null, branch);
        } catch (error) { finish(error); }
      };
      signal?.addEventListener('abort', aborted, { once: true });
      if (signal?.aborted) aborted(); else channel.postMessage(keys);
    });
  } finally { channel.close(); }
}

/** Source Worker extension: exact private intent, target-owned creator, sealed transfer. */
export function browserBranchExtensions({ session, opened }) {
  const inflight = new Map();
  const prepare = async request => {
    if (!requestId(request?.requestId) || !HEX.test(request.applicationId ?? '') || !HEX.test(request.publicKey ?? '') ||
        !HEX.test(request.wrapKey ?? '') || !HEX.test(request.hostKey ?? '') || !['closed', 'open'].includes(request.mode) ||
        typeof request.name !== 'string' || request.name.length > 100 || !Array.isArray(request.accounts) || request.accounts.some(account => typeof account !== 'string')) throw failure('PAGE_FORK_HANDOFF_INVALID');
    const exact = { requestId: request.requestId, applicationId: request.applicationId, publicKey: request.publicKey,
      wrapKey: request.wrapKey, pqWrapKey: request.pqWrapKey ?? null, hostKey: request.hostKey,
      accounts: request.accounts, mode: request.mode, name: request.name,
      starter: request.starter ?? (request.mode === 'open' ? 'follow' : 'state'),
      keepParentWriters: request.keepParentWriters === true };
    const key = sentKey(request.requestId), stored = await session.device.store.get(key);
    let record = stored ? decodeRecord(stored) : null;
    if (record && !same(record.request, exact)) throw failure('PAGE_FORK_INTENT_MISMATCH', 'This fork request already names another target device or policy. Reopen the original target page and retry.');
    if (!record) {
      const host = await opened.peers.application();
      // A public page's visitor forks into their own account; any other fork stays with the
      // source's accounts. Parent writers are refused to non-administrators by forkPage.
      const crossAccountPublicAllowed = session.genesis?.privateLog === false;
      if (host.hostAttestationKey !== request.hostKey || (!crossAccountPublicAllowed && !same([...(host.admissionAccounts ?? [])].sort(), [...request.accounts].sort()))) throw failure('PAGE_FORK_HOST_MISMATCH');
      const prepared = await forkPage(session, { publicKey: exact.publicKey, wrapKey: exact.wrapKey,
        ...(exact.pqWrapKey ? { pqWrapKey: exact.pqWrapKey } : {}), hostKey: exact.hostKey, accounts: exact.accounts,
        paranoidRequired: host.paranoidRequired === true }, { mode: exact.mode, starter: exact.starter, keepParentWriters: exact.keepParentWriters, label: exact.name });
      record = { request: exact, bytes: encodePageFork(prepared) };
      await session.device.store.put(key, encodeRecord(record), { durability: 'strict' });
    }
    const sealed = await session.sealFor([{ publicKey: exact.publicKey, wrapKey: exact.wrapKey,
      ...(exact.pqWrapKey ? { pqWrapKey: exact.pqWrapKey } : {}) }], record.bytes);
    return { sealed, logId: decodePageFork(record.bytes).logId };
  };
  return {
    async call(name, args) {
      if (name === 'page.branch.prepare') {
        const [request] = args ?? [];
        const key = request?.requestId;
        if (!inflight.has(key)) inflight.set(key, prepare(request).finally(() => inflight.delete(key)));
        return inflight.get(key);
      }
      if (name === 'page.branch.announce') {
        const [input] = args ?? [];
        if (!requestId(input?.requestId) || !HEX.test(input.logId ?? '')) throw failure('PAGE_FORK_HANDOFF_INVALID');
        const retained = await session.device.store.get(sentKey(input.requestId));
        if (!retained) throw failure('PAGE_FORK_INTENT_MISSING');
        const record = decodeRecord(retained), prepared = decodePageFork(record.bytes);
        if (prepared.logId !== input.logId) throw failure('PAGE_FORK_IDENTITY_MISMATCH');
        const op = await session.registerBranch({ genesisBytes: prepared.genesisBytes, label: record.request.name }, { operationId: `page-fork-${prepared.logId}` });
        return op.materialized();
      }
      if (name === 'page.branch.result') {
        const [input] = args ?? [];
        if (!requestId(input?.requestId)) throw failure('PAGE_FORK_HANDOFF_INVALID');
        const retained = await session.device.store.get(sentKey(input.requestId));
        if (!retained) throw failure('PAGE_FORK_INTENT_MISSING');
        return { logId: decodePageFork(decodeRecord(retained).bytes).logId };
      }
      throw failure('EXTENSION_UNKNOWN');
    },
  };
}

/** Concrete same-origin owner allocation and encrypted popup handoff for a page panel. */
export function createBrowserPageForkProvider({ session, configuration, fetch: fetcher = globalThis.fetch, openWindow = (...args) => window.open(...args) }) {
  const base = new URL('_tendril/', configuration.page_url);
  if (base.origin !== window.location.origin) throw failure('PAGE_FORK_HOST_MISMATCH');
  const pending = new Map();
  const transferStarted = new Set();
  return async request => {
    assertValid('pageForkRequest', request);
    const popup = openWindow('about:blank', `tendriller-fork-${request.requestId}`);
    if (!popup) throw failure('PAGE_FORK_POPUP_BLOCKED', 'Allow this page to open the new fork in another tab, then retry.');
    let allocated;
    try {
      const response = await fetcher(new URL('branches', base), { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request) });
      allocated = await response.json();
      if (!response.ok) throw failure(allocated.error?.code ?? 'PAGE_FORK_ALLOCATION_FAILED', allocated.error?.message ?? 'The host could not allocate the fork.');
      assertValid('pageForkAllocation', allocated);
      if (allocated.forkHandoff?.requestId !== request.requestId || !HEX.test(allocated.application?.id ?? '')) throw failure('PAGE_FORK_HANDOFF_INVALID');
    } catch (error) {
      popup.close();
      throw error;
    }
    const targetOrigin = new URL(allocated.page_url).origin;
    const expected = { protocol: PROTOCOL, requestId: request.requestId, applicationId: allocated.application.id };
    let prepared = pending.get(request.requestId), preparing;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, value) => {
        if (settled) return; settled = true; clearTimeout(deadline); window.removeEventListener('message', receive); error ? reject(error) : resolve(value);
      };
      const receive = async event => {
        const data = event.data;
        if (event.source !== popup || event.origin !== targetOrigin || data?.protocol !== PROTOCOL ||
            data.requestId !== request.requestId || data.applicationId !== allocated.application.id) return;
        try {
          if (data.type === 'keys') {
            if (data.parentLogId !== allocated.forkHandoff.parentLogId) throw failure('PAGE_FORK_IDENTITY_MISMATCH');
            try {
              preparing ??= session.extensions.call('page.branch.prepare', [{ ...data, ...request }], { timeoutMs: 120_000 });
              prepared = await preparing;
            }
            catch (error) {
              // Only these preparation failures precede a retained private
              // package. A later failed retry must never relabel a sent intent.
              if (error && typeof error === 'object') {
                error.canStartAnotherCopy = !prepared && !transferStarted.has(request.requestId) &&
                  ['PAGE_FORK_RESOURCE_REKEY_REQUIRED', 'BRANCH_PRIVATE_FOLLOW_REQUIRES_TARGET_POLICY'].includes(error.code);
              }
              throw error;
            }
            pending.set(request.requestId, prepared);
            if (settled) return;
            transferStarted.add(request.requestId);
            popup.postMessage({ ...expected, type: 'package', sealed: prepared.sealed }, targetOrigin);
          } else if (data.type === 'ready') {
            prepared ??= await session.extensions.call('page.branch.result', [{ requestId: request.requestId }]);
            if (data.parentLogId !== allocated.forkHandoff.parentLogId || !HEX.test(data.logId ?? '') || (prepared && data.logId !== prepared.logId)) throw failure('PAGE_FORK_IDENTITY_MISMATCH');
            let notice = { status: 'not-requested' };
            if (request.announce) {
              try {
                const outcome = await session.extensions.call('page.branch.announce', [{ requestId: request.requestId, logId: data.logId }]);
                notice = outcome.outcome === 'accepted' ? { status: 'announced' } : { status: 'rejected', code: outcome.rejectionCode };
              } catch (error) { notice = { status: 'failed', code: error.code ?? error.message }; }
            }
            finish(null, { page_url: allocated.page_url, logId: data.logId, notice });
          }
        } catch (error) { finish(error); }
      };
      const deadline = setTimeout(() => finish(failure('PAGE_FORK_TRANSFER_INCOMPLETE', 'Keep both pages open and retry this same fork. The allocated page and prepared branch were retained.')), 120_000);
      window.addEventListener('message', receive);
      popup.location.href = allocated.open_url ?? allocated.page_url;
    });
  };
}
