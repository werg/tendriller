// The signed reference owns the ciphertext on the mirror. The local CAS owner survives
// shutdown until the mirror has acknowledged the entire DAG, or the reference is released.
import { createCasMirrorClient } from '@chronolog/peer-session/mirror';
import { ciphertextNodes, uploadCiphertextNodes } from './ciphertext-mirror.mjs';

const HASH = /^[a-f0-9]{64}$/u;
function attachmentId(id = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('')) {
  if (typeof id !== 'string' || !HASH.test(id)) throw Error('Invalid attachment ID.');
  return id;
}

export function attachAttachments(session, { endpoint, sync, signal }) {
  const store = session.device.store;
  const prefix = 'attachment-upload/' + session.logId + '/';
  const base = endpoint.baseUrl.replace(/\/+$/u, '');
  const fetcher = endpoint.fetch ?? globalThis.fetch;
  let running, timer, delay = 1000;
  const failures = new Map();
  const lease = id => session.topic('$retention')?.[id];
  const available = async id => (await fetcher(base + '/cas/attachments?attachment=' + id,
    { method: 'HEAD', cache: 'no-store', signal })).ok;
  const clear = key => session.cas.retention.commit({ owners: [{ owner: key, release: true }], writes: [{ key, value: null }] });
  async function submit(action, id, root) {
    const op = await session.submit({ operationId: 'attachment-' + action + '-' + id, visibility: 'public',
      updates: [{ topic: '$retention', input: { action, id, ...(root ? { root } : {}) } }] });
    const result = await op.materialized();
    if (result.outcome !== 'accepted') throw Object.assign(Error(result.rejectionCode ?? 'attachment_rejected'), { rejected: true });
  }
  async function establish(key, id, root) {
    try {
      // Reusing the operation ID resumes a crash before signing and cannot resurrect a released lease.
      await submit('retain', id, root);
      if (lease(id)?.root !== root) throw Object.assign(Error('Attachment reference was released or already used.'), { rejected: true });
    } catch (error) {
      if (error.rejected) await clear(key);
      throw error;
    }
  }
  async function drain() {
    const pending = await store.keys(prefix);
    for (const key of pending) {
      if (signal.aborted) return;
      const [id, root] = key.slice(prefix.length).split('/');
      try {
        await establish(key, id, root);
        await sync();
        if (!await available(id)) {
          const mirror = createCasMirrorClient(base, { fetch: (url, init) => {
            const target = new URL(url);
            target.searchParams.set('attachment', id);
            return fetcher(target.href, { ...init, signal }).then(response => {
              const code = response.status === 413 || response.status === 507 ? 'storage-full'
                : response.status === 403 ? 'access-required' : null;
              if (code) throw Object.assign(Error(code), { attachmentStatus: code });
              return response;
            });
          } });
          await uploadCiphertextNodes(mirror, ciphertextNodes(session, [root]));
          if (!await available(id)) continue;
        }
        await clear(key);
        failures.delete(id);
      } catch (error) {
        if (error.attachmentStatus) failures.set(id, error.attachmentStatus);
        // The durable intent remains pending across disconnects and storage quota errors.
      }
    }
  }
  function wake() {
    if (running || signal.aborted) return;
    clearTimeout(timer);
    running = drain().catch(() => {}).finally(async () => {
      running = undefined;
      let pending = true;
      try { pending = (await store.keys(prefix)).length > 0; } catch { /* Retry a transient local-store failure. */ }
      if (!signal.aborted && pending) {
        timer = setTimeout(wake, delay);
        timer.unref?.();
        delay = Math.min(60_000, delay * 2);
      } else delay = 1000;
    });
  }
  async function retain(ref, requestedId) {
    const id = attachmentId(requestedId);
    if (ref?.profile !== 'authored-content-v1' || ref.applicationId !== session.applicationId ||
        !HASH.test(ref.id) || !await session.cas.get(ref.id, 'public', { cache: false })) throw Error('A local encrypted attachment is required.');
    const key = prefix + id + '/' + ref.id;
    await session.cas.retention.commit({ owners: [{ owner: key, roots: [ref.id] }],
      writes: [{ key, value: Uint8Array.of(1) }] }, { durability: 'strict' });
    await establish(key, id, ref.id);
    wake();
    return id;
  }
  const detach = session.content.attachRetention(retain);
  signal.addEventListener('abort', () => { clearTimeout(timer); detach(); }, { once: true });
  wake();
  return {
    'attachments.retain': retain,
    'attachments.retry'(id) {
      attachmentId(id);
      failures.delete(id);
      delay = 1000;
      wake();
    },
    async 'attachments.release'(id) {
      attachmentId(id);
      if (!lease(id)) return;
      await submit('release', id);
      failures.delete(id);
      for (const key of await store.keys(prefix + id + '/')) await clear(key);
    },
    async 'attachments.status'(id) {
      attachmentId(id);
      const local = (await store.keys(prefix + id + '/')).length > 0;
      if (!lease(id)) return local ? 'saved-locally' : 'unretained';
      try { if (await available(id)) return 'available'; } catch { /* Offline. */ }
      return local ? failures.get(id) ?? 'saved-locally' : 'unconfirmed';
    },
  };
}
