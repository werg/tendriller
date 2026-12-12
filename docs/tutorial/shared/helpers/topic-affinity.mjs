// SPDX-License-Identifier: MIT
const FORMAT = 'tendriller/topic-affinity/v1';
const LABEL = 'topic-affinity/v1';
const MAX_PEERS = 8;
const MAX_ATTEMPTS = 16;
const DISCOVERY_MS = 20_000;
const FRESH_MS = 30_000;
const HANDSHAKE_MS = 15_000;
const MAX_SDP_BYTES = 16 * 1024;
const MAX_PAYLOAD_BYTES = 16 * 1024;
const MAX_BUFFER_BYTES = 128 * 1024;
const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const NONCE = /^[0-9a-f]{32}$/u;
const AUTHOR = /^[0-9a-f]{64,4000}$/u;
const encoder = new TextEncoder();
const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
const randomNonce = () => hex(crypto.getRandomValues(new Uint8Array(16)));

function waitForIce(pc, signal) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(finish, 4500);
    function finish() {
      clearTimeout(timeout);
      pc.removeEventListener('icegatheringstatechange', update);
      signal.removeEventListener('abort', finish);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    }
    function update() {
      if (pc.iceGatheringState === 'complete') finish();
    }
    pc.addEventListener('icegatheringstatechange', update);
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) finish();
    else update();
  });
}

function validSdp(value) {
  if (typeof value !== 'string' || value.length > MAX_SDP_BYTES || encoder.encode(value).byteLength > MAX_SDP_BYTES
    || !/^v=0\r?\n/u.test(value)) return false;
  const lines = value.split(/\r?\n/u);
  const media = lines.filter(line => line.startsWith('m='));
  const candidates = lines.filter(line => line.startsWith('a=candidate:'));
  return media.length === 1 && media[0].startsWith('m=application ')
    && candidates.length > 0 && candidates.every(line => /^a=candidate:\S+ \S+ \S+ \S+ \S+ \S+ typ host(?: |$)/u.test(line));
}

function fresh(envelope, now) {
  // LogSession returns the trusted relay's sentAtMs. Other signed surface
  // implementations may return issuedAtMs/expiresAtMs instead.
  const at = envelope.sentAtMs ?? envelope.issuedAtMs;
  return Number.isSafeInteger(at) && now - at <= FRESH_MS && at - now <= 10_000
    && (envelope.expiresAtMs === undefined || Number.isSafeInteger(envelope.expiresAtMs) && envelope.expiresAtMs > now);
}

// A public page can accept guest edits without admitting that device to
// the log's live relay. Check before acquiring a durable player slot.
export async function requireAffinityAccess(session) {
  if (typeof session?.isReader === 'function' && !(await session.isReader()))
    throw Error('Live connections require page membership. Ask the owner for a writer invite and open it in this browser.');
}

/**
 * Join one exact application topic on an authenticated session. Separate joins
 * own their own ordered, reliable, host-candidate-only RTCDataChannels. A peer
 * is { id, authorId }, where authorId is the authenticated device's signing key.
 * id is the peer's app-chosen identifier, separate from its fresh join nonce.
 * Use allowPeer to restrict which same-topic devices can connect.
 *
 * send(json, {to}) queues only on open direct links and returns the count.
 * There is no message queue before connect, durable history, or TURN fallback.
 * JSON payloads are capped at 16 KiB. Close or abort when leaving the topic.
 * Log signals may expose low-rate rendezvous metadata to the service. In the
 * public WebSocket service full device addresses narrow socket delivery.
 * Sealed or polled setup may still reach readers outside the topic.
 */
export async function joinTopicAffinity(session, {
  topic, id, signal, onPeer, onMessage, allowPeer, targets,
} = {}) {
  if (typeof topic !== 'string' || !topic.length || topic.length > 512) throw new TypeError('Expected an affinity topic of 1–512 characters');
  if (id !== undefined && (typeof id !== 'string' || !ID.test(id))) throw new TypeError('Invalid affinity peer ID');
  if (!globalThis.RTCPeerConnection || !globalThis.crypto?.subtle) throw new Error('WebRTC affinity requires a secure browser context');
  const signals = session?.signals;
  const self = session?.identity?.publicKey;
  if (typeof self !== 'string' || !AUTHOR.test(self) || signals?.available === false
    || typeof signals?.send !== 'function' || typeof signals.subscribe !== 'function') {
    throw new Error('An authenticated session with live signals is required for affinity');
  }
  // Closed groups know their members in advance. Direct even discovery
  // toward those devices and enforce the same list on inbound requests.
  const roster = targets === undefined ? null : new Set(targets);
  if (roster && (!roster.size || roster.size > MAX_PEERS ||
    [...roster].some(key => typeof key !== 'string' || !AUTHOR.test(key) || key === self)))
    throw Error('Invalid affinity targets');
  await requireAffinityAccess(session);
  const lifetime = new AbortController();
  const external = [signal, session.signal].filter(Boolean);
  for (const source of external) source.throwIfAborted();
  const nonce = randomNonce();
  id ??= nonce;
  const hash = await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(topic)));
  const route = `tendriller/affinity/v1/${hex(new Uint8Array(hash))}`;
  for (const source of external) source.throwIfAborted();

  const members = new Map();
  const retired = new Map();
  const attempts = [];
  const counts = {
    rendezvousSent: 0, rendezvousReceived: 0, rendezvousErrors: 0,
    directMessagesSent: 0, directMessagesReceived: 0,
    directBytesSent: 0, directBytesReceived: 0, directMessagesDropped: 0,
  };
  let closed = false;
  let announcing = false;
  let discoveryRounds = 1;
  let timer;

  const notify = (callback, value) => {
    try { callback?.(value); } catch (error) { globalThis.reportError?.(error); }
  };
  const sendSignal = async (kind, member, sdp, stop = lifetime.signal, target = member?.peer.authorId) => {
    const negotiates = member && kind !== 'leave';
    try {
      await signals.send(route, {
        format: FORMAT, kind, id, from: nonce, to: member?.nonce ?? null,
        ...(negotiates ? { attempt: member.attempt, reply: member.peerAttempt ?? null } : {}),
        ...(sdp === undefined ? {} : { sdp }),
      }, { to: target, signal: stop, ttlMs: FRESH_MS });
      counts.rendezvousSent++;
      return true;
    } catch {
      if (!stop.aborted) counts.rendezvousErrors++;
      return false;
    }
  };
  const peers = () => [...members.values()].filter(member => member.stage === 'open').map(member => member.peer);
  const announce = async () => {
    if (closed || announcing) return;
    announcing = true;
    try {
      const stop = AbortSignal.any([lifetime.signal, AbortSignal.timeout(HANDSHAKE_MS)]);
      if (!roster) await sendSignal('hello', undefined, undefined, stop);
      else await Promise.all([...roster].filter(key => !members.has(key))
        .map(key => sendSignal('hello', undefined, undefined, stop, key)));
    }
    finally { announcing = false; }
  };
  const drop = (member) => {
    if (members.get(member.peer.authorId) !== member) return;
    members.delete(member.peer.authorId);
    member.stop.abort();
    clearTimeout(member.timer);
    member.channel?.close();
    member.pc?.close();
    if (member.stage === 'open') notify(onPeer, { peer: member.peer, state: 'disconnected' });
  };
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    for (const source of external) source.removeEventListener('abort', close);
    const bye = AbortSignal.timeout(2000);
    lifetime.abort();
    for (const member of members.values()) {
      // A DataChannel may be interrupted during close. The bounded, addressed
      // leave also releases a remote pending handshake immediately.
      void sendSignal('leave', member, undefined, bye);
      drop(member);
    }
  };

  function addMember(authorId, wire, now) {
    if (members.size >= MAX_PEERS || retired.get(wire.from)?.authorId === authorId
      || [...members.values()].some(member => member.peer.id === wire.id || member.nonce === wire.from)) return null;
    while (attempts.length && attempts[0] <= now - FRESH_MS) attempts.shift();
    if (attempts.length >= MAX_ATTEMPTS) return null;
    const peer = Object.freeze({ id: wire.id, authorId });
    try { if (allowPeer && !allowPeer(peer)) return null; } catch { return null; }
    attempts.push(now);
    const member = {
      peer, nonce: wire.from, attempt: randomNonce(), stop: new AbortController(),
      stage: 'waiting', invited: false, accepted: false, acknowledged: false,
    };
    member.timer = setTimeout(() => drop(member), HANDSHAKE_MS);
    members.set(authorId, member);
    return member;
  }

  function bindChannel(member, channel) {
    if (member.stop.signal.aborted || member.channel || channel.label !== LABEL || !channel.ordered
      || channel.maxPacketLifeTime !== null || channel.maxRetransmits !== null) {
      channel.close();
      return;
    }
    member.channel = channel;
    channel.addEventListener('open', () => {
      if (member.stop.signal.aborted || member.stage === 'open') return;
      clearTimeout(member.timer);
      member.stage = 'open';
      notify(onPeer, { peer: member.peer, state: 'connected' });
    });
    channel.addEventListener('close', () => drop(member));
    channel.addEventListener('error', () => drop(member));
    channel.addEventListener('message', ({ data }) => {
      if (member.stop.signal.aborted || member.stage !== 'open') return;
      const size = typeof data === 'string' && data.length <= MAX_PAYLOAD_BYTES ? encoder.encode(data).byteLength : Infinity;
      let value;
      try { if (size <= MAX_PAYLOAD_BYTES) value = JSON.parse(data); } catch { /* Invalid peer data. */ }
      if (value === undefined) {
        counts.directMessagesDropped++;
        drop(member);
        return;
      }
      counts.directMessagesReceived++;
      counts.directBytesReceived += size;
      notify(onMessage, { peer: member.peer, data: value });
    });
  }

  function openConnection(member) {
    const pc = new RTCPeerConnection({ iceServers: [], iceCandidatePoolSize: 0 });
    member.pc = pc;
    pc.addEventListener('connectionstatechange', () => {
      if (['closed', 'failed', 'disconnected'].includes(pc.connectionState)) drop(member);
    });
    pc.addEventListener('datachannel', ({ channel }) => bindChannel(member, channel));
    return pc;
  }

  async function localDescription(member, kind) {
    const pc = member.pc;
    const description = kind === 'offer' ? await pc.createOffer() : await pc.createAnswer();
    await pc.setLocalDescription(description);
    await waitForIce(pc, member.stop.signal);
    const sdp = pc.localDescription?.sdp;
    return validSdp(sdp) && await sendSignal(kind, member, sdp, member.stop.signal);
  }

  function task(member, run) {
    void run().catch(() => drop(member));
  }

  function offer(member) {
    if (member.stop.signal.aborted || member.stage !== 'waiting' || !member.accepted || nonce > member.nonce) return;
    member.stage = 'offer';
    task(member, async () => {
      const pc = openConnection(member);
      bindChannel(member, pc.createDataChannel(LABEL, { ordered: true }));
      if (!(await localDescription(member, 'offer'))) drop(member);
    });
  }

  function receive(envelope) {
    if (!envelope || typeof envelope !== 'object') return;
    const now = Date.now();
    const { authorId, payload: wire } = envelope;
    if ((roster && !roster.has(authorId)) || envelope.topic !== route || (envelope.scope !== undefined && envelope.scope !== session.applicationId)
      || typeof authorId !== 'string' || !AUTHOR.test(authorId) || authorId === self || !fresh(envelope, now)
      || wire?.format !== FORMAT || typeof wire.id !== 'string' || !ID.test(wire.id) || wire.id === id
      || typeof wire.from !== 'string' || !NONCE.test(wire.from) || wire.from === nonce
      || (wire.kind === 'hello' ? wire.to !== null : wire.to !== nonce)) return;
    for (const [old, { until }] of retired) if (until <= now) retired.delete(old);
    let member = members.get(authorId);
    if (member && (member.nonce !== wire.from || member.peer.id !== wire.id)) return;
    if (wire.kind === 'leave') {
      counts.rendezvousReceived++;
      if (retired.size >= MAX_ATTEMPTS * 2) retired.delete(retired.keys().next().value);
      retired.set(wire.from, { authorId, until: now + FRESH_MS });
      if (member) drop(member);
      return;
    }
    if (wire.kind === 'hello' || wire.kind === 'welcome') {
      if (wire.kind === 'welcome' && (typeof wire.attempt !== 'string' || !NONCE.test(wire.attempt) || wire.reply !== null)) return;
      member ??= addMember(authorId, wire, now);
      if (!member) return;
      if (wire.kind === 'hello' && !member.invited && !member.accepted) {
        counts.rendezvousReceived++;
        member.invited = true;
        task(member, async () => {
          if (!(await sendSignal('welcome', member, undefined, member.stop.signal))) drop(member);
        });
      } else if (wire.kind === 'welcome' && !member.acknowledged
        && (member.peerAttempt === undefined || member.peerAttempt === wire.attempt)) {
        counts.rendezvousReceived++;
        member.accepted = true;
        member.acknowledged = true;
        member.peerAttempt = wire.attempt;
        task(member, async () => {
          if (await sendSignal('ready', member, undefined, member.stop.signal)) offer(member);
          else drop(member);
        });
      }
      return;
    }
    if (!member || wire.reply !== member.attempt || typeof wire.attempt !== 'string' || !NONCE.test(wire.attempt)
      || (member.peerAttempt !== undefined && member.peerAttempt !== wire.attempt)) return;
    if (wire.kind === 'ready' && member.invited && !member.accepted) {
      counts.rendezvousReceived++;
      member.accepted = true;
      member.peerAttempt = wire.attempt;
      offer(member);
      return;
    }
    if (!member.accepted || !validSdp(wire.sdp)) return;
    if (wire.kind === 'offer' && member.stage === 'waiting' && nonce > member.nonce) {
      counts.rendezvousReceived++;
      member.stage = 'answer';
      task(member, async () => {
        await openConnection(member).setRemoteDescription({ type: 'offer', sdp: wire.sdp });
        if (!(await localDescription(member, 'answer'))) drop(member);
      });
    } else if (wire.kind === 'answer' && member.stage === 'offer' && nonce < member.nonce) {
      counts.rendezvousReceived++;
      member.stage = 'connecting';
      task(member, async () => member.pc.setRemoteDescription({ type: 'answer', sdp: wire.sdp }));
    }
  }

  for (const source of external) source.addEventListener('abort', close, { once: true });
  void (async () => {
    try {
      for await (const envelope of signals.subscribe({ topics: [route], mode: 'all', signal: lifetime.signal })) {
        if (closed) break;
        receive(envelope);
      }
    } catch { if (!closed) counts.rendezvousErrors++; }
    close();
  })();
  const scheduleDiscovery = () => {
    // A later participant announces on arrival. Once the initial setup
    // window ends we only listen, including after the last peer leaves.
    if (closed || discoveryRounds >= 3 || (roster ? members.size === roster.size : members.size > 0)) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (closed) return;
      discoveryRounds++;
      if (roster ? members.size < roster.size : !members.size) void announce();
      scheduleDiscovery();
    }, DISCOVERY_MS);
  };
  void announce();
  scheduleDiscovery();

  return Object.freeze({
    id,
    peers,
    close,
    stats() {
      const active = peers().length;
      return { dataPath: 'rtc-data-channel', ...counts, peers: active, pending: members.size - active, closed };
    },
    send(data, { to } = {}) {
      const json = JSON.stringify(data);
      if (json === undefined) throw new TypeError('Affinity messages must be JSON values');
      const size = json.length <= MAX_PAYLOAD_BYTES ? encoder.encode(json).byteLength : Infinity;
      if (size > MAX_PAYLOAD_BYTES) throw new RangeError('Affinity messages are limited to 16 KiB');
      let sent = 0;
      for (const { channel, peer, stage } of members.values()) {
        if (to !== undefined && peer.id !== to) continue;
        if (stage !== 'open' || channel.readyState !== 'open' || channel.bufferedAmount + size > MAX_BUFFER_BYTES) {
          counts.directMessagesDropped++;
          continue;
        }
        try {
          channel.send(json);
          counts.directMessagesSent++;
          counts.directBytesSent += size;
          sent++;
        } catch { counts.directMessagesDropped++; }
      }
      return sent;
    },
  });
}

// A disposable, multiplexed signal surface for one opted-in resource.
// Keep subscriptions across leave/rejoin. Never buffer outbound drafts while
// disconnected or fall back to room broadcast. Durable work uses the log.
export function liveTopicSignals(session, {topic, id, topics, onChange, allowPeer, targets}) {
  const lanes = new Set(topics);
  if (!lanes.size || lanes.size > 32 || [...lanes].some(t => typeof t !== 'string' || !t || t.length>512))
    throw Error('Expected 1–32 live topics');
  const readers = new Set();
  let active, link, closed=false;
  const changed=()=>onChange?.({joined:!!active, peers:link?.peers().length ?? 0});
  function leave() {
    const current=active;
    active=null;
    link=null;
    current?.abort();
    for(const reader of readers) reader.clear();
    changed();
  }
  async function join(){
    if (closed) throw Error('Live resource closed');
    if (active) return;
    const owner=active=new AbortController();
    changed();
    try {
      const transport=await joinTopicAffinity(session,{
        topic,id,signal:owner.signal,allowPeer,targets,
        onPeer(){if (active===owner) changed();},
        onMessage({peer,data}){
          if (owner!==active || !lanes.has(data?.topic)) return;
          const item={topic:data.topic, payload:data.payload, authorId:peer.authorId, peerId:peer.id};
          for(const reader of readers) reader.push(item);
        },
      });
      if (active!==owner) return transport.close();
      link=transport;
      changed();
    } catch(error) {
      if (active!==owner) return;
      leave();
      throw error;
    }
  }
  const signals={
    available:true,
    async send(topic,payload){
      if (!lanes.has(topic)) throw Error('Undeclared live topic');
      return link?.send({topic,payload}) ?? 0;
    },
    async *subscribe({topics,signal}){
      const wanted=new Set(topics);
      const queue=[];
      let wake;
      const end=()=>wake?.();
      const reader={
        push(item){
          if(!wanted.has(item.topic)) return;
          if(queue.length>=64) queue.shift();
          queue.push(item);
          end();
        },
        clear(){queue.length=0;end();},
      };
      readers.add(reader);
      signal?.addEventListener('abort',end,{once:true});
      try{
        while(!closed && !signal?.aborted){
          if(queue.length) yield queue.shift();
          else await new Promise(resolve=>{wake=resolve;});
        }
      }finally{
        readers.delete(reader);
        signal?.removeEventListener('abort',end);
      }
    },
  };
  function close(){
    if(closed)return;
    closed=true;
    leave();
    session.signal?.removeEventListener('abort',close);
  }
  session.signal?.addEventListener('abort',close,{once:true});
  return {signals,join,leave,close,stats:()=>link?.stats()};
}
