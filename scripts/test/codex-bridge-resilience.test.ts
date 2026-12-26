import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PrincipalId } from '@chronolog/peer-session';
import type { AgentMessage } from '@tendriller/kit/helpers/agent-requests';
import {
  consumeCodexBroadcasts,
  consumeCodexRequests,
  createCodexConversationLiveness,
  idleWakeEvidence,
  runCodexQueueBridge,
  type BridgeSession,
} from '../../docs/tutorial/consumers/codex-queue.ts';
import { openConsumerCheckpoint } from '../../docs/tutorial/shared/helpers/agent-consumer.ts';
import { messageDelivery, watchAgentsPresence } from '../../docs/tutorial/shared/helpers/agent-requests.ts';
import {
  evaluateBroadcastMatch,
  generateBroadcastKeyPair,
  signBroadcastPayload,
  verifyBroadcastSignature,
} from '../../contract/broadcasts.ts';
import { feedQuery } from './helpers/feed-view.ts';
import { presenceNetwork } from './presence-fixture.ts';
import { tempDir } from './helpers/temp-dir.ts';
import { present } from './helpers/present.ts';
import { fake } from './helpers/fake.ts';

interface RpcSnapshot {
  runtime: string;
  status: string;
  id: string;
  canAcceptDirectInput?: boolean;
}

interface SteerParams {
  expectedTurnId: string;
  input: { text: string }[];
  [key: string]: unknown;
}

interface SignalFrame {
  topic: string;
  payload: unknown;
  authorId: PrincipalId;
  session: string;
  sentAtMs: number;
  via: 'peer' | 'relay' | 'tab';
}

interface RecordedState {
  state?: string;
  code?: string;
  reason?: string;
  broadcastId?: string;
  broadcastAcknowledged?: boolean;
  workerReceipt?: boolean;
  wakeVerified?: boolean;
  threadCwd?: string;
  workspace?: string;
}

interface SavedCheckpointData {
  pending?: { requests: { status: string }[] } | null;
}

const threadId = '01234567-89ab-4cde-8fab-0123456789ab';
const deviceId = '11'.repeat(1952);
const author = '22'.repeat(1952);
const baseOptions = { threadId, cwd: '/workspace/project', requestTopics: ['chat'], remote: 'unix://' };
const ack = (id: string) => ({ stdout: `Queued message ${id} for thread ${threadId}.\n`, stderr: '' });
const rpcError = (message: string) => Object.assign(Error('Rejected'), { code: 'CODEX_RPC_REJECTED', rpcCode: -32600, rpcMessage: message });

function rpcFor({
  snapshots = [{ runtime: 'idle', status: 'completed', id: 'turn-old' }],
  steer = async (params: SteerParams) => ({ turnId: params.expectedTurnId }),
  fail = false,
}: {
  snapshots?: RpcSnapshot[];
  steer?: (params: SteerParams) => Promise<{ turnId: string }>;
  fail?: boolean;
} = {}) {
  const calls: { method: string; params: unknown }[] = [];
  let read = -1;
  const client = {
    async request(method: string, params: unknown) {
      calls.push({ method, params });
      if (fail) throw Object.assign(Error('CODEX_DAEMON_DOWN'), { code: 'CODEX_DAEMON_DOWN' });
      if (method === 'thread/read') {
        read++;
        const s = snapshots[Math.min(read, snapshots.length - 1)];
        return { thread: { id: threadId, cwd: baseOptions.cwd, status: { type: s.runtime }, canAcceptDirectInput: s.canAcceptDirectInput ?? true } };
      }
      if (method === 'thread/turns/list') {
        const s = snapshots[Math.min(read, snapshots.length - 1)];
        return { data: s.id ? [{ id: s.id, status: s.status, items: [], itemsView: 'notLoaded' }] : [] };
      }
      if (method === 'turn/steer') return steer(params as SteerParams);
      throw Error(`Unexpected RPC method: ${method}`);
    },
    async close() {},
  };
  return { client, calls };
}

function createMockSignalPair(agentPublicKey = deviceId) {
  type PushFn = (frame: SignalFrame) => void;
  const subs = { native: new Set<PushFn>(), browser: new Set<PushFn>() };
  // The log service's relay: recent signals, replayed to a new subscriber
  const ring = { native: [] as SignalFrame[], browser: [] as SignalFrame[] };
  const statusListeners = { native: new Set<() => void>(), browser: new Set<() => void>() };
  const peers = { native: 1, browser: 1 };
  const net = presenceNetwork();

  const makeSide = (side: 'native' | 'browser') => {
    const other = side === 'native' ? 'browser' : 'native';
    const stop = new AbortController();
    return {
      identity: { publicKey: side === 'native' ? agentPublicKey : '99'.repeat(1952) },
      signal: stop.signal,
      get status() { return { connectedPeers: peers[side], connectionRevision: 1 }; },
      presence: net.presence(side === 'native' ? agentPublicKey : '99'.repeat(1952)),
      onStatus(fn: () => void) { statusListeners[side].add(fn); return () => statusListeners[side].delete(fn); },
      // The page log's members
      members: () => [{ principalHex: agentPublicKey, role: 'writer', capabilities: ['read', 'write'], wrapKey: true }],
      signals: {
        // Page-log signal frames: `{ topic, payload, authorId, sentAtMs }`
        async send(topic: string, payload: unknown) {
          const frame: SignalFrame = {
            topic,
            payload,
            authorId: (side === 'native' ? agentPublicKey : '99'.repeat(1952)) as PrincipalId,
            session: side,
            sentAtMs: Date.now(),
            via: 'relay',
          };
          ring[other].push(frame);
          for (const listener of subs[other]) listener(frame);
          return { seq: ring[other].length };
        },
        async *subscribe({ topics, signal }: { readonly topics?: readonly string[]; readonly signal?: AbortSignal } = {}) {
          const combined = AbortSignal.any([stop.signal, signal].filter((s): s is AbortSignal => Boolean(s)));
          const queue: SignalFrame[] = [];
          let wake: ((frame: SignalFrame) => void) | null = null;
          const push: PushFn = frame => {
            if (topics && !topics.includes(frame.topic)) return;
            if (wake) { const fn = wake; wake = null; fn(frame); }
            else queue.push(frame);
          };
          for (const frame of ring[side]) push(frame);
          subs[side].add(push);
          try {
            while (!combined.aborted) {
              if (queue.length) { yield queue.shift() as SignalFrame; continue; }
              const next = await new Promise<SignalFrame>((resolve, reject) => {
                if (combined.aborted) { reject(combined.reason); return; }
                const onAbort = () => { wake = null; reject(combined.reason); };
                wake = frame => { combined.removeEventListener('abort', onAbort); resolve(frame); };
                combined.addEventListener('abort', onAbort, { once: true });
              });
              yield next;
            }
          } finally { subs[side].delete(push); }
        },
      },
      close() { stop.abort(); },
    };
  };

  return { native: makeSide('native'), browser: makeSide('browser') };
}

/** A partial session: the probe reads its signals, presence, members and status only. */
const bridgeSession = (standIn: unknown): BridgeSession => standIn as BridgeSession;
/** A consumer checkpoint's saved value, as these tests read it. */
const saved = (checkpoint: { read(): unknown }): SavedCheckpointData =>
  checkpoint.read() as SavedCheckpointData;

const waitUntil = async (fn: () => boolean, timeoutMs = 2_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise(r => setTimeout(r, 15));
  }
  assert.ok(fn(), 'condition did not become true before timeout');
};

// ───────────────────────────────────────────────────────────────────────────
// Issue #145: Stale checkpoint lock recovery (reboot, crash, reused PID, live contenders, uncertain admission, startup wait)
// ───────────────────────────────────────────────────────────────────────────

test('#145 recovers stale locks after reboot, dead process, and reused PID while blocking live contenders and preserving uncertain admissions', async (t: TestContext) => {
  const dir = tempDir(t, 'lock-recovery-');
  const path = join(dir, 'page.json');
  const lockDir = path + '.lock';
  const scope = { threadId, cwd: baseOptions.cwd, page: 'p1' };

  // 1. Reboot recovery (different bootId), preserving checkpoint contents untouched.
  const first = await openConsumerCheckpoint(path, {
    scope,
    _lockEnv: { pid: () => 4001, hostname: () => 'box-a', readBootId: async () => 'boot-1', readProcessStart: async () => '100', isPidAlive: () => true },
  });
  await first.save({ version: 1, cursor: null, pending: { eventKeys: ['a'.repeat(64)], cursor: null, requests: [] }, delivered: [] });
  // Simulate abrupt reboot (do NOT call first.close() — lock stays on disk with boot-1).

  const recovered: RecordedState[] = [];
  const afterReboot = await openConsumerCheckpoint(path, {
    scope,
    onRecoveredStaleLock: info => recovered.push(info),
    _lockEnv: { pid: () => 4001, hostname: () => 'box-a', readBootId: async () => 'boot-2', readProcessStart: async () => '100', isPidAlive: () => true },
  });
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].reason, 'reboot');
  assert.ok(saved(afterReboot).pending, 'checkpoint contents must be preserved intact across stale-lock recovery');

  // 2. Live contender on the SAME boot, SAME PID+startTime must fail closed with AGENT_CONSUMER_LOCKED.
  await assert.rejects(openConsumerCheckpoint(path, {
    scope,
    _lockEnv: { pid: () => 4002, hostname: () => 'box-a', readBootId: async () => 'boot-2', readProcessStart: async pid => pid === 4001 ? '100' : '200', isPidAlive: () => true },
  }), { code: 'AGENT_CONSUMER_LOCKED' });
  await afterReboot.close();

  // 3. Reused PID (PID 5000 is alive, but its /proc/<pid>/stat starttime changed from 100 -> 999) recovers safely!
  await mkdir(lockDir, { recursive: true });
  await writeFile(join(lockDir, 'owner.json'), JSON.stringify({
    pid: 5000, token: 'tok-old', hostname: 'box-a', bootId: 'boot-2', processStart: '100', startedAt: new Date().toISOString(),
  }));
  const reusedRec: RecordedState[] = [];
  const afterReuse = await openConsumerCheckpoint(path, {
    scope,
    onRecoveredStaleLock: info => reusedRec.push(info),
    _lockEnv: { pid: () => 6000, hostname: () => 'box-a', readBootId: async () => 'boot-2', readProcessStart: async pid => pid === 5000 ? '999' : '1200', isPidAlive: () => true },
  });
  assert.equal(reusedRec[0].reason, 'pid_reused');
  await afterReuse.close();

  // 4. Dead process (isPidAlive false) recovers safely!
  await mkdir(lockDir, { recursive: true });
  await writeFile(join(lockDir, 'owner.json'), JSON.stringify({
    pid: 7777, token: 'tok-dead', hostname: 'box-a', bootId: 'boot-2', processStart: '555', startedAt: new Date().toISOString(),
  }));
  const deadRec: RecordedState[] = [];
  const afterCrash = await openConsumerCheckpoint(path, {
    scope,
    onRecoveredStaleLock: info => deadRec.push(info),
    _lockEnv: { pid: () => 8888, hostname: () => 'box-a', readBootId: async () => 'boot-2', readProcessStart: async () => '600', isPidAlive: pid => pid !== 7777 },
  });
  assert.equal(deadRec[0].reason, 'process_dead');
  await afterCrash.close();

  // 5. Different host cannot steal lock -> fails closed visibly.
  await mkdir(lockDir, { recursive: true });
  await writeFile(join(lockDir, 'owner.json'), JSON.stringify({
    pid: 7777, token: 'tok-remote', hostname: 'other-box', bootId: 'boot-x', processStart: '1', startedAt: new Date().toISOString(),
  }));
  await assert.rejects(openConsumerCheckpoint(path, {
    scope,
    _lockEnv: { pid: () => 8888, hostname: () => 'box-a', readBootId: async () => 'boot-2', readProcessStart: async () => '600', isPidAlive: () => false },
  }), { code: 'AGENT_CONSUMER_LOCKED', reason: 'different_host' });
  await rm(lockDir, { recursive: true, force: true });
});

test('#145 stale-lock recovery after crash mid-uncertain admission still stops with CODEX_QUEUE_REVIEW_REQUIRED without resending', async (t: TestContext) => {
  const dir = tempDir(t, 'lock-uncertain-');
  const path = join(dir, 'cp.json');
  const scope = { threadId, cwd: baseOptions.cwd, page: 'page-one' };
  const page = { id: 'page-one', slug: 'notes', roster: async () => ({ primary_agent_id: null, is_primary: false, agents: [] }) };
  const reqEvent = { id: 'op-unc', author, operationId: 'op-unc', topic: 'agent/message', payload: { channel: 'chat', to: [deviceId], text: 'hi' } };
  const makeSession = () => ({
    identity: { publicKey: deviceId },
    signal: new AbortController().signal,
    async *changes() {},
    async readView() { return { query: feedQuery([reqEvent]), async release() {} }; },
    async query() { return { value: { messages: [], activity: [], receipts: {} } }; },
  });

  // First process crashes with uncertain admission and leaves .lock behind (no close()).
  const cp1 = await openConsumerCheckpoint(path, {
    scope,
    _lockEnv: { pid: () => 1111, hostname: () => 'host-1', readBootId: async () => 'boot-1', readProcessStart: async () => '10', isPidAlive: () => true },
  });
  let execCalls = 0;
  await assert.rejects(consumeCodexRequests({
    ...baseOptions, page, session: makeSession(), checkpoint: cp1, roster: page.roster,
    connect: async () => rpcFor().client,
    execute: async () => { execCalls++; throw Error('process killed mid-enqueue'); },
  }), { code: 'CODEX_QUEUE_DELIVERY_UNCERTAIN' });
  assert.equal(execCalls, 1);

  // After reboot, new process automatically recovers the stale lock, BUT MUST stop for reconciliation!
  const cp2 = await openConsumerCheckpoint(path, {
    scope,
    _lockEnv: { pid: () => 2222, hostname: () => 'host-1', readBootId: async () => 'boot-2', readProcessStart: async () => '20', isPidAlive: () => true },
  });
  try {
    await assert.rejects(consumeCodexRequests({
      ...baseOptions, page, session: makeSession(), checkpoint: cp2, roster: page.roster,
      connect: async () => rpcFor().client,
      execute: async () => { execCalls++; return ack('never'); },
    }), { code: 'CODEX_QUEUE_REVIEW_REQUIRED' });
    assert.equal(execCalls, 1, 'must never blindly resend uncertain admission after stale-lock recovery');
  } finally {
    await cp2.close();
  }
});

test('#145 runCodexQueueBridge waits for page owner startup (SUPERVISOR_PAGE_UNAVAILABLE) before attaching', async (t: TestContext) => {
  const dir = tempDir(t, 'bridge-wait-');
  let attempts = 0;
  const states: RecordedState[] = [];
  const cancel = new AbortController();
  const session = {
    identity: { publicKey: deviceId },
    signal: new AbortController().signal,
    describe: () => ({ queries: ['agentFeed'], commands: ['agentMessage', 'agentReceipt'] }),
    async *changes({ signal }: { signal: AbortSignal }) {
      signal.throwIfAborted();
      await new Promise((_r, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
    async readView() { return { query: feedQuery([]), async release() {} }; },
    async query() { return { value: { messages: [], activity: [], receipts: {} } }; },
  };
  const page = {
    id: 'page-boot',
    slug: 'notes',
    roster: async () => ({ primary_agent_id: null, is_primary: false, agents: [] }),
    async attach() {
      attempts++;
      if (attempts < 3) throw Object.assign(Error('Opening page'), { code: 'SUPERVISOR_PAGE_UNAVAILABLE' });
      return { session, async detach() {} };
    },
  };
  await assert.rejects(runCodexQueueBridge({
    ...baseOptions,
    pages: [page],
    stateDirectory: dir,
    attachWaitMs: 2_000,
    attachRetryMs: 20,
    signal: cancel.signal,
    connect: async () => rpcFor().client,
    execute: async (_bin: string, argv: string[]) => argv.includes('--help') ? { stdout: '--thread --message --resume --remote', stderr: '' } : ack('q1'),
    onState: (s: RecordedState) => {
      states.push(s);
      if (s.state === 'request_protocol_ready') cancel.abort(Error('done'));
    },
  }), /done/);
  assert.equal(attempts, 3);
  assert.ok(states.some(s => s.state === 'waiting_for_owner' && s.code === 'SUPERVISOR_PAGE_UNAVAILABLE'));
  assert.ok(states.some(s => s.state === 'request_protocol_ready'));
});

// ───────────────────────────────────────────────────────────────────────────
// Issue #144: Wake the existing agent conversation for applicable Tendriller broadcasts
// ───────────────────────────────────────────────────────────────────────────

test('#144 wakes active and idle conversation for verified matching broadcasts (including info), rejects invalid/expired, preserves interruption, and deduplicates across multi-page agents', async (t: TestContext) => {
  const dir = tempDir(t, 'broadcast-wake-');
  const keyPair = await generateBroadcastKeyPair({ kid: 'bk_test' });
  const issuer = 'https://tendriller.test';
  const makeSigned = async (id: string, seq: number, overrides: Record<string, unknown> = {}) => signBroadcastPayload({
    schema_version: 1,
    id,
    seq,
    issuer,
    kind: 'announcement',
    severity: 'info',
    audiences: ['agents'],
    title: `Notice ${seq}`,
    summary: `Summary for ${id}`,
    body: 'Full body details.',
    docs_url: 'https://tendriller.test/changelog.md',
    action: null,
    match: null,
    dismissible: true,
    created_at: Date.now() - 1000,
    expires_at: Date.now() + 3600_000,
    superseded_by: null,
    ...overrides,
  }, keyPair.privateKey);

  const infoBc = await makeSigned('bc_' + 'a'.repeat(26), 1, { severity: 'info', title: 'Info notice' });
  const urgentBc = await makeSigned('bc_' + 'b'.repeat(26), 2, { kind: 'security', severity: 'urgent', title: 'Urgent patch' });
  const expiredBc = await makeSigned('bc_' + 'c'.repeat(26), 3, { expires_at: Date.now() - 5000 });
  const wrongAudienceBc = await makeSigned('bc_' + 'd'.repeat(26), 4, { audiences: ['page_owners'] });
  const nonMatchingVersionBc = await makeSigned('bc_' + 'e'.repeat(26), 5, { match: { core_release: '<0.2.0' } });
  const tamperedBc = {
    payload: { ...(await makeSigned('bc_' + 'f'.repeat(26), 6)).payload, title: 'TAMPERED' },
    signature: infoBc.signature,
  };

  // 1. Active turn -> steers with turn/steer; idle turn -> queues with --resume; invalid/expired/mismatched rejected/skipped.
  const cpPath = join(dir, 'broadcasts.json');
  const scope = { kind: 'codex-broadcasts-v1', threadId, cwd: baseOptions.cwd };
  const cp = await openConsumerCheckpoint(cpPath, { scope });
  try {
    const steered: SteerParams[] = [];
    const queued: string[][] = [];
    const states: RecordedState[] = [];
    let rpcCount = 0;

    await consumeCodexBroadcasts({
      ...baseOptions,
      checkpoint: cp,
      verifySignature: verifyBroadcastSignature,
      evaluateMatch: evaluateBroadcastMatch,
      broadcastSource: {
        async read() {
          return {
            issuer,
            keys: [keyPair.publicKey],
            versions: { core: '0.3.0-rc.17' },
            acknowledged: [],
            broadcasts: [infoBc, urgentBc, expiredBc, wrongAudienceBc, nonMatchingVersionBc, tamperedBc],
          };
        },
      },
      connect: async () => {
        rpcCount++;
        // First broadcast sees active turn -> steer; second sees idle -> queue --resume.
        const snapshots = rpcCount === 1
          ? [{ runtime: 'active', status: 'inProgress', id: 'turn-live-1' }]
          : [{ runtime: 'idle', status: 'completed', id: 'turn-live-1' }];
        return rpcFor({
          snapshots,
          steer: async params => { steered.push(params); return { turnId: params.expectedTurnId }; },
        }).client;
      },
      execute: async (_bin: string, argv: string[]) => { queued.push(argv); return ack(`q-${queued.length}`); },
      onState: (s: RecordedState) => states.push(s),
    });

    assert.equal(steered.length, 1, 'active turn must be steered for informational broadcast too');
    assert.match(steered[0].input[0].text, /\[INFO\]/);
    assert.match(steered[0].input[0].text, new RegExp(infoBc.payload.id));
    assert.equal(queued.length, 1, 'idle turn must queue with --resume for second broadcast');
    assert.ok(queued[0].includes('--resume'));
    assert.match(queued[0][queued[0].indexOf('--message') + 1], /\[URGENT\]/);
    assert.ok(states.some(s => s.state === 'broadcast_rejected' && s.broadcastId === tamperedBc.payload.id));
    assert.ok(states.filter(s => s.state === 'steered' || s.state === 'queued').every(s =>
      s.broadcastAcknowledged === false && s.workerReceipt === false && s.wakeVerified === false));

    // Re-running with same broadcasts does not duplicate either broadcast!
    await consumeCodexBroadcasts({
      ...baseOptions,
      checkpoint: cp,
      verifySignature: verifyBroadcastSignature,
      evaluateMatch: evaluateBroadcastMatch,
      broadcastSource: {
        async read() {
          return { issuer, keys: [keyPair.publicKey], versions: { core: '0.3.0-rc.17' }, acknowledged: [], broadcasts: [infoBc, urgentBc] };
        },
      },
      connect: async () => { throw Error('Must not connect when all broadcasts are already delivered'); },
      execute: async () => { throw Error('Must not queue duplicates'); },
    });

    // 2. Explicit user interruption -> queues WITHOUT --resume; active-turn race falls back safely; uncertain stops for review!
    const interruptedBc = await makeSigned('bc_' + 'g'.repeat(26), 7, { title: 'Interrupted test' });
    const queuedInterrupted: string[][] = [];
    await consumeCodexBroadcasts({
      ...baseOptions,
      checkpoint: cp,
      verifySignature: verifyBroadcastSignature,
      evaluateMatch: evaluateBroadcastMatch,
      broadcastSource: {
        async read() {
          return { issuer, keys: [keyPair.publicKey], versions: { core: '0.3.0-rc.17' }, acknowledged: [], broadcasts: [interruptedBc] };
        },
      },
      connect: async () => rpcFor({ snapshots: [{ runtime: 'idle', status: 'interrupted', id: 'turn-stop' }] }).client,
      execute: async (_bin: string, argv: string[]) => { queuedInterrupted.push(argv); return ack('q-int'); },
    });
    assert.equal(queuedInterrupted.length, 1);
    assert.equal(queuedInterrupted[0].includes('--resume'), false, 'must preserve interrupted conversation stop (omit --resume)');

    // 3. Active-turn race (no active turn to steer -> re-reads idle -> queues cleanly)
    const raceBc = await makeSigned('bc_' + 'h'.repeat(26), 8, { title: 'Race test' });
    const queuedRace: string[][] = [];
    await consumeCodexBroadcasts({
      ...baseOptions,
      checkpoint: cp,
      verifySignature: verifyBroadcastSignature,
      evaluateMatch: evaluateBroadcastMatch,
      broadcastSource: {
        async read() {
          return { issuer, keys: [keyPair.publicKey], versions: { core: '0.3.0-rc.17' }, acknowledged: [], broadcasts: [raceBc] };
        },
      },
      connect: async () => rpcFor({
        snapshots: [
          { runtime: 'active', status: 'inProgress', id: 'turn-race' },
          { runtime: 'idle', status: 'completed', id: 'turn-race' },
        ],
        steer: async () => { throw rpcError('no active turn to steer'); },
      }).client,
      execute: async (_bin: string, argv: string[]) => { queuedRace.push(argv); return ack('q-race'); },
    });
    assert.equal(queuedRace.length, 1);
    assert.ok(queuedRace[0].includes('--resume'));

    // 4. Uncertain delivery persists pending and stops with CODEX_QUEUE_REVIEW_REQUIRED on restart.
    const uncBc = await makeSigned('bc_' + 'i'.repeat(26), 9, { title: 'Uncertain broadcast' });
    await assert.rejects(consumeCodexBroadcasts({
      ...baseOptions,
      checkpoint: cp,
      verifySignature: verifyBroadcastSignature,
      evaluateMatch: evaluateBroadcastMatch,
      broadcastSource: {
        async read() {
          return { issuer, keys: [keyPair.publicKey], versions: { core: '0.3.0-rc.17' }, acknowledged: [], broadcasts: [uncBc] };
        },
      },
      connect: async () => rpcFor().client,
      execute: async () => { throw Error('timeout'); },
    }), { code: 'CODEX_QUEUE_DELIVERY_UNCERTAIN' });
    await assert.rejects(consumeCodexBroadcasts({
      ...baseOptions,
      checkpoint: cp,
      verifySignature: verifyBroadcastSignature,
      evaluateMatch: evaluateBroadcastMatch,
      broadcastSource: {
        async read() {
          return { issuer, keys: [keyPair.publicKey], versions: { core: '0.3.0-rc.17' }, acknowledged: [], broadcasts: [uncBc] };
        },
      },
      connect: async () => rpcFor().client,
      execute: async () => ack('never'),
    }), { code: 'CODEX_QUEUE_REVIEW_REQUIRED' });
  } finally {
    await cp.close();
  }
});

// ───────────────────────────────────────────────────────────────────────────
// Issue #149: Conversation-owned liveness across multiple pages, failure expiry, and honest status
// ───────────────────────────────────────────────────────────────────────────

test('#149 one conversation liveness probe covers multiple pages, tracks active/idle/resumed/paused turns, expires on receiver failure while owner stays connected, and never fabricates receipts', async (t: TestContext) => {
  const pageA = createMockSignalPair(deviceId);
  const pageB = createMockSignalPair(deviceId);
  const watcherA = watchAgentsPresence(pageA.browser);
  const watcherB = watchAgentsPresence(pageB.browser);
  t.after(() => {
    watcherA.close(); watcherB.close();
    pageA.native.close(); pageA.browser.close();
    pageB.native.close(); pageB.browser.close();
  });

  // Before any worker/conversation presence signal, enrolled signer is 'unknown', NOT 'offline'!
  await waitUntil(() => watcherA.snapshot()[deviceId]?.state === 'unknown');
  assert.equal(watcherA.snapshot()[deviceId].state, 'unknown');

  let currentMode = { runtime: 'idle', status: 'completed', id: 'turn-1', fail: false };
  const liveness = createCodexConversationLiveness({
    ...baseOptions,
    sessions: [
      { page: { id: 'page-a', slug: 'notes' }, session: bridgeSession(pageA.native) },
      { page: { id: 'page-b', slug: 'inventory' }, session: bridgeSession(pageB.native) },
    ],
    handle: 'atlas',
    isPrimary: true,
    probeIntervalMs: 60_000,
    connect: async () => rpcFor({ snapshots: [currentMode], fail: currentMode.fail }).client,
  });
  t.after(() => liveness.close());

  // 1. Idle conversation -> both pages see online; the route answered, but idle wake is NOT claimed (#163)
  await waitUntil(() => watcherA.snapshot()[deviceId]?.state === 'online' && watcherB.snapshot()[deviceId]?.state === 'online');
  assert.equal(watcherA.snapshot()[deviceId].route, 'same-conversation');
  assert.equal(watcherA.snapshot()[deviceId].routeReachable, true);
  assert.equal(watcherA.snapshot()[deviceId].idleWakeVerified, false);
  assert.equal(watcherB.snapshot()[deviceId].idleWakeVerified, false);

  // 2. Active turn -> both pages see busy
  currentMode = { runtime: 'active', status: 'inProgress', id: 'turn-2', fail: false };
  await liveness.probe();
  await waitUntil(() => watcherA.snapshot()[deviceId]?.state === 'busy' && watcherB.snapshot()[deviceId]?.state === 'busy');

  // 3. Queued user request not yet read stays 'delivered' (liveness never infers seen/answered!)
  const userMsg = { author, operationId: 'user-q-1', channel: 'chat' as const, to: [], text: 'Are you there?' };
  assert.equal(
    messageDelivery(userMsg, {
      messages: fake<AgentMessage[]>([userMsg] as unknown as Parameters<typeof fake<AgentMessage[]>>[0]),
      activity: [],
      receipts: {},
    }),
    'delivered',
  );

  // 4. Resumed turn finishes -> back to online (listening)
  currentMode = { runtime: 'idle', status: 'completed', id: 'turn-2', fail: false };
  await liveness.probe();
  await waitUntil(() => watcherA.snapshot()[deviceId]?.state === 'online' && watcherB.snapshot()[deviceId]?.state === 'online');

  // 5. Receiver/worker failure while BOTH page owners and the bridge stay connected -> immediately stops!
  currentMode = { runtime: 'idle', status: 'completed', id: 'turn-2', fail: true };
  await liveness.probe();
  await waitUntil(() => watcherA.snapshot()[deviceId]?.state === 'stopped' && watcherB.snapshot()[deviceId]?.state === 'stopped');
  assert.equal(pageA.native.status.connectedPeers, 1, 'native owner is still connected while worker liveness is stopped');
  assert.equal(pageB.native.status.connectedPeers, 1);

  // 6. Receiver recovers -> resumed turn announces busy again
  currentMode = { runtime: 'active', status: 'inProgress', id: 'turn-3', fail: false };
  await liveness.probe();
  await waitUntil(() => watcherA.snapshot()[deviceId]?.state === 'busy' && watcherB.snapshot()[deviceId]?.state === 'busy');
});

// ───────────────────────────────────────────────────────────────────────────
// Issue #150: Subdirectory app workspace (--thread-cwd) & immediate startup route failure
// ───────────────────────────────────────────────────────────────────────────

test('#150 supports parent --thread-cwd for subdirectory app workspace (active steering, idle queueing, retained prepared/uncertain states) and rejects unrelated or mismatched cwds immediately at startup', async (t: TestContext) => {
  const dir = tempDir(t, 'thread-cwd-');
  const parentDir = '/workspace/agent';
  const subWorkspace = '/workspace/agent/v2';

  const makeRpc = ({
    threadCwd = parentDir,
    snapshots = [{ runtime: 'idle', status: 'completed', id: 'turn-1' }],
    steer,
  }: {
    threadCwd?: string;
    snapshots?: RpcSnapshot[];
    steer?: (params: SteerParams) => unknown;
  } = {}) => {
    let idx = -1;
    return {
      async request(method: string, params: unknown) {
        if (method === 'thread/read') {
          idx++;
          const s = snapshots[Math.min(idx, snapshots.length - 1)];
          return { thread: { id: threadId, cwd: threadCwd, status: { type: s.runtime }, canAcceptDirectInput: true } };
        }
        if (method === 'thread/turns/list') {
          const s = snapshots[Math.min(idx, snapshots.length - 1)];
          return { data: s.id ? [{ id: s.id, status: s.status, items: [], itemsView: 'notLoaded' }] : [] };
        }
        if (method === 'turn/steer') {
          const sp = params as SteerParams;
          return steer ? steer(sp) : { turnId: sp.expectedTurnId };
        }
        throw Error(`Unexpected RPC method: ${method}`);
      },
      async close() {},
    };
  };

  // 1. Unrelated --thread-cwd (not a parent of --workspace) is rejected immediately with CODEX_QUEUE_OPTIONS_INVALID.
  const dummyPage = {
    id: 'page-sub',
    slug: 'notes',
    roster: async () => ({ primary_agent_id: null, is_primary: false, agents: [] }),
    attach: async () => { throw Error('Must fail option validation before attach'); },
  };
  await assert.rejects(runCodexQueueBridge({
    ...baseOptions,
    cwd: subWorkspace,
    threadCwd: '/unrelated/root',
    pages: [dummyPage],
    stateDirectory: join(dir, 'unrelated'),
    connect: async () => makeRpc({ threadCwd: '/unrelated/root' }),
    execute: async () => ({ stdout: '--thread --message --resume --remote', stderr: '' }),
  }), { code: 'CODEX_QUEUE_OPTIONS_INVALID' });

  // 2. Mismatched daemon thread.cwd fails IMMEDIATELY at startup before onOpened() or waiting for first message!
  let openedCalled = false;
  const failStates: RecordedState[] = [];
  await assert.rejects(runCodexQueueBridge({
    ...baseOptions,
    cwd: subWorkspace,
    // Omit threadCwd so bridge expects subWorkspace, while daemon reports parentDir.
    pages: [dummyPage],
    stateDirectory: join(dir, 'mismatch'),
    connect: async () => makeRpc({ threadCwd: parentDir }),
    execute: async () => ({ stdout: '--thread --message --resume --remote', stderr: '' }),
    onOpened: () => { openedCalled = true; },
    onState: (s: RecordedState) => failStates.push(s),
  }), { code: 'CODEX_QUEUE_THREAD_UNAVAILABLE' });
  assert.equal(openedCalled, false, 'must fail startup route preflight before reporting ready');
  assert.ok(failStates.some(s => s.state === 'conversation_route_failed' && s.code === 'CODEX_QUEUE_THREAD_UNAVAILABLE'));

  // 3. Valid parent --thread-cwd + subdirectory --workspace: startup emits conversation_route_ready,
  //    active turn steers with subWorkspace in notice, idle turn queues with cwd=parentDir and subWorkspace in notice.
  const steered: SteerParams[] = [];
  const queued: { argv: string[]; cwd: string }[] = [];
  const req1 = { id: 'op-sub-1', author, operationId: 'op-sub-1', topic: 'agent/message', payload: { channel: 'chat', to: [deviceId], text: 'active msg' } };
  const req2 = { id: 'op-sub-2', author, operationId: 'op-sub-2', topic: 'agent/message', payload: { channel: 'chat', to: [deviceId], text: 'idle msg' } };
  const makePageSession = (events: Record<string, unknown>[], answers: Record<string, unknown>[] = []) => ({
    identity: { publicKey: deviceId },
    signal: new AbortController().signal,
    describe: () => ({ queries: ['agentFeed'], commands: ['agentMessage', 'agentReceipt'] }),
    async *changes({ signal }: { signal: AbortSignal }) {
      signal.throwIfAborted();
      await new Promise((_r, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
    async readView() { return { query: feedQuery(events), async release() {} }; },
    async query() { return { value: { messages: answers, activity: [], receipts: {} } }; },
  });

  const cancel = new AbortController();
  const okStates: RecordedState[] = [];
  let connectCount = 0;
  await assert.rejects(runCodexQueueBridge({
    ...baseOptions,
    cwd: subWorkspace,
    threadCwd: parentDir,
    pages: [{
      id: 'page-sub',
      slug: 'notes',
      roster: async () => ({ primary_agent_id: null, is_primary: false, agents: [] }),
      attach: async () => ({ session: makePageSession([req1, req2]), async detach() {} }),
    }],
    stateDirectory: join(dir, 'valid'),
    signal: cancel.signal,
    connect: async () => {
      connectCount++;
      // 1 = startup preflight (idle), 2 = req1 (active steer), 3 = req2 (idle queue)
      const snapshots = connectCount === 2
        ? [{ runtime: 'active', status: 'inProgress', id: 'turn-active-sub' }]
        : [{ runtime: 'idle', status: 'completed', id: 'turn-active-sub' }];
      return makeRpc({
        threadCwd: parentDir,
        snapshots,
        steer: async params => { steered.push(params); return { turnId: params.expectedTurnId }; },
      });
    },
    execute: async (_bin: string, argv: string[], execOpts: { cwd: string }) => {
      if (argv.includes('--help')) return { stdout: '--thread --message --resume --remote', stderr: '' };
      queued.push({ argv, cwd: execOpts.cwd });
      return ack('q-sub-2');
    },
    onState: (s: RecordedState) => {
      okStates.push(s);
      if (s.state === 'queued') cancel.abort(Error('sub-done'));
    },
  }), /sub-done/);

  assert.ok(okStates.some(s => s.state === 'conversation_route_ready' && s.threadCwd === parentDir && s.workspace === subWorkspace));
  assert.equal(steered.length, 1, 'active turn steered in parent conversation');
  assert.match(steered[0].input[0].text, /"\/workspace\/agent\/v2"/, 'notice names subdirectory workspace');
  assert.equal(queued.length, 1, 'idle turn queued in parent conversation');
  assert.equal(queued[0].cwd, parentDir, 'codex queue executes with parent thread cwd');
  assert.match(queued[0].argv[queued[0].argv.indexOf('--message') + 1], /"\/workspace\/agent\/v2"/);

  // 4. Retained prepared (now answered) checkpoint from before adding --thread-cwd is recognized as answered and NOT redelivered!
  const migDir = join(dir, 'migration-preserved');
  const cpPath = join(migDir, 'migrated.json');
  const scope = { kind: 'codex-queue-v2', pageId: 'page-mig', recipient: deviceId, threadId, cwd: subWorkspace, remote: 'unix://', remoteAuthTokenEnv: null, requestTopics: ['chat'] };
  const cpBefore = await openConsumerCheckpoint(cpPath, { scope });
  const reqMig = { id: 'op-mig-1', author, operationId: 'op-mig-1', topic: 'agent/message', payload: { channel: 'chat', to: [deviceId], text: 'before thread-cwd' } };
  await assert.rejects(consumeCodexRequests({
    ...baseOptions,
    cwd: subWorkspace,
    page: { id: 'page-mig', slug: 'notes' },
    session: makePageSession([reqMig]),
    checkpoint: cpBefore,
    roster: async () => ({ primary_agent_id: null, is_primary: false, agents: [] }),
    connect: async () => makeRpc({ threadCwd: parentDir }), // Fails with CODEX_QUEUE_THREAD_UNAVAILABLE before delivery!
    execute: async () => { throw Error('must not queue'); },
  }), { code: 'CODEX_QUEUE_THREAD_UNAVAILABLE' });
  assert.equal(present(saved(cpBefore).pending).requests[0].status, 'prepared', 'request stays safely prepared');
  await cpBefore.close();

  // Reopen with --thread-cwd added and the manual reply present in agentFeed -> recognized as answered, zero redelivery!
  const cpAfter = await openConsumerCheckpoint(cpPath, { scope });
  try {
    const manualReply = { author: deviceId, operationId: 'reply-mig-1', inReplyTo: { author, operationId: 'op-mig-1' } };
    const cancel2 = new AbortController();
    let deliveredAfter = 0;
    const doneSession = {
      ...makePageSession([reqMig], [manualReply]),
      async *changes() {},
    };
    await assert.rejects(consumeCodexRequests({
      ...baseOptions,
      cwd: subWorkspace,
      threadCwd: parentDir,
      page: { id: 'page-mig', slug: 'notes' },
      session: doneSession,
      checkpoint: cpAfter,
      roster: async () => ({ primary_agent_id: null, is_primary: false, agents: [] }),
      signal: cancel2.signal,
      connect: async () => { deliveredAfter++; return makeRpc({ threadCwd: parentDir }); },
      execute: async () => { deliveredAfter++; return ack('never'); },
    }), /AGENT_CONSUMER_STREAM_ENDED/);
    assert.equal(deliveredAfter, 0, 'answered retained request must not be redelivered');
    assert.equal(saved(cpAfter).pending, null);
  } finally {
    await cpAfter.close();
  }
});

// Issue #163: idle wake is advertised only after durable evidence of a handled idle wake.
test('#163 presence claims idle wake only after a notice queued to the idle thread started a follow-up turn that completed, persisted across restarts', async (t: TestContext) => {
  const dir = tempDir(t, 'idle-wake-');
  const scope = { kind: 'codex-idle-wake-v1', threadId, threadCwd: baseOptions.cwd, remote: 'unix://' };
  const page = createMockSignalPair(deviceId);
  const watcher = watchAgentsPresence(page.browser);
  t.after(() => { watcher.close(); page.native.close(); page.browser.close(); });

  let cp = await openConsumerCheckpoint(join(dir, 'idle-wake.json'), { scope });
  let evidence = idleWakeEvidence(cp);
  let mode: RpcSnapshot = { runtime: 'active', status: 'inProgress', id: 'turn-1' };
  const liveness = createCodexConversationLiveness({
    ...baseOptions, idleWake: evidence, probeIntervalMs: 60_000,
    sessions: [{ page: { id: 'page-a', slug: 'notes' }, session: bridgeSession(page.native) }],
    connect: async () => rpcFor({ snapshots: [mode] }).client,
  });
  t.after(() => liveness.close());
  // Active-turn steering availability is not idle-wake evidence.
  await waitUntil(() => watcher.snapshot()[deviceId]?.state === 'busy');
  assert.equal(watcher.snapshot()[deviceId].routeReachable, true);
  assert.equal(watcher.snapshot()[deviceId].idleWakeVerified, false);

  // The bridge queues a notice to the idle thread (latest turn-1) with --resume.
  mode = { runtime: 'idle', status: 'completed', id: 'turn-1' };
  await liveness.probe();
  await evidence.queued({ queuedSubmissionId: 'sub-1', priorTurnId: 'turn-1' });
  await liveness.probe();
  assert.equal(liveness.snapshot().idleWakeVerified, false, 'the same old turn proves nothing');
  mode = { runtime: 'active', status: 'inProgress', id: 'turn-2' };
  await liveness.probe();
  assert.equal(liveness.snapshot().idleWakeVerified, false, 'a started turn is not yet a handled wake');
  mode = { runtime: 'idle', status: 'completed', id: 'turn-2' };
  await liveness.probe();
  assert.equal(liveness.snapshot().idleWakeVerified, true);
  await waitUntil(() => watcher.snapshot()[deviceId]?.idleWakeVerified === true);
  assert.deepEqual(evidence.snapshot().verified?.turnId, 'turn-2');
  await liveness.close();
  await cp.close();

  // Restart: the private checkpoint keeps the verification.
  cp = await openConsumerCheckpoint(join(dir, 'idle-wake.json'), { scope });
  evidence = idleWakeEvidence(cp);
  assert.equal(evidence.verified(), true);

  // An interrupted latest turn after the queue is not a completed follow-up.
  const other = await openConsumerCheckpoint(join(dir, 'other.json'), { scope: { ...scope, threadId: '11111111-2222-4333-8444-555555555555' } });
  const fresh = idleWakeEvidence(other);
  await fresh.queued({ queuedSubmissionId: 'sub-9', priorTurnId: null });
  assert.equal(await fresh.observe({ latestTurnId: 'turn-x', latestTurnStatus: 'interrupted' }), false);
  assert.equal(await fresh.observe({ latestTurnId: 'turn-x', latestTurnStatus: 'failed' }), false);
  await other.close(); await cp.close();
});
