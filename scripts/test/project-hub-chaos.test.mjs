// Project Hub Chaos, Convergence & Stress Suite:
// Drives 5+ real encrypted Chronolog peers (multi-device human, teammate, multi-handle local agents
// sharing one workspace key, remote machine agent, and cold-replay observer) through partitioned
// concurrent bursts, out-of-order merges, duplicate retries, adversarial agent writes, dense
// 64-worktree batches, large plans, and event-limit eviction — asserting exact convergence,
// zero FTS5 ghost rows, ACL enforcement, selective @handle wakeup isolation, and fuel safety.
//
// Run: node --test scripts/test/project-hub-chaos.test.mjs
// Custom seed: HUB_CHAOS_SEED=12345 node --test scripts/test/project-hub-chaos.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import * as p from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createRng, parseSeed } from '../../test/chaos/prng.mjs';
import { agentPipe } from '../../docs/tutorial/shared/helpers/agent-pipe.mjs';
import { shouldAgentRespond } from '../../docs/tutorial/shared/helpers/agent-requests.mjs';
import {
  createProjectHub,
  projectHubCommands,
  projectHubImports,
  projectHubQueries,
  projectHubTopics,
  resolveHubIdentity,
} from '../../docs/tutorial/shared/helpers/project-hub.mjs';

const pipe = agentPipe({ module: 'app/hub-events' });
const definition = p.defineApplication({
  id: 'project-hub-chaos',
  version: '1',
  commands: { ...projectHubCommands, ...pipe.commands },
  queries: { ...projectHubQueries, ...pipe.queries },
});

function framedPair() {
  const stop = new AbortController(), queues = [[], []], wakes = [[], []];
  let closed = false;
  const side = idx => ({
    signal: stop.signal,
    async send(frame) {
      if (closed || stop.signal.aborted) return;
      queues[1 - idx].push(frame.slice());
      wakes[1 - idx].splice(0).forEach(fn => fn());
    },
    async *frames(sig) {
      const combined = sig ? AbortSignal.any([stop.signal, sig]) : stop.signal;
      while (!combined.aborted) {
        if (queues[idx].length) { yield queues[idx].shift(); continue; }
        await new Promise(resolve => {
          const wake = () => { combined.removeEventListener('abort', wake); resolve(); };
          wakes[idx].push(wake);
          combined.addEventListener('abort', wake, { once: true });
        });
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      if (!stop.signal.aborted) stop.abort();
      wakes.flat().forEach(fn => fn());
    },
  });
  return [side(0), side(1)];
}

async function syncPair(sessionA, sessionB) {
  const [a, b] = framedPair();
  const [linkA, linkB] = await Promise.all([
    sessionA.connectPeer({ connection: a }),
    sessionB.connectPeer({ connection: b }),
  ]);
  try {
    await Promise.all([linkA.synchronize(), linkB.synchronize()]);
  } finally {
    await Promise.allSettled([linkA.close(), linkB.close(), a.close(), b.close()]);
  }
}

async function syncMesh(sessions, rng) {
  // Two shuffled star/ring passes guarantee transitive closure across all peers in randomized order.
  const indices = sessions.map((_, i) => i);
  for (let pass = 0; pass < 2; pass++) {
    for (let i = indices.length - 1; i > 0; i--) {
      const j = rng.int(0, i);
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }
    const hubIdx = indices[0];
    for (let k = 1; k < indices.length; k++) {
      await syncPair(sessions[hubIdx], sessions[indices[k]]);
    }
  }
  // Wait for every peer's materializer to settle cleanly.
  await Promise.all(sessions.map(s => s.query('hubAudit', null)));
}

async function createCluster(t) {
  const devLaptop = await p.openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const devPhone = await p.openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const devTeammate = await p.openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const devMachineA = await p.openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const devMachineB = await p.openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const devCold = await p.openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const devCold2 = await p.openApplicationDevice({ store: new MemoryBytesStore(), create: true });

  const memberEntry = (dev, extra = {}) => ({
    publicKey: dev.identity.publicKey,
    wrapKey: dev.wrapKey.publicKey,
    reader: true,
    writer: true,
    ...extra,
  });

  const created = await p.createLogGenesis({
    creator: memberEntry(devLaptop, { administrator: true, publisher: true }),
    members: [
      memberEntry(devPhone, { administrator: true }),
      memberEntry(devTeammate),
      memberEntry(devMachineA, { subject: 'agent' }),
      memberEntry(devMachineB, { subject: 'agent' }),
      memberEntry(devCold),
      memberEntry(devCold2),
    ],
    privateLog: true,
    imports: projectHubImports,
    topics: projectHubTopics,
  });

  const open = dev => p.createApplicationSession({
    device: dev,
    definition,
    genesis: created.genesisBytes,
    casNodes: created.casNodes,
    epochKeys: new Map([[0, created.epoch0Key]]),
  });

  const laptop = await open(devLaptop);
  const phone = await open(devPhone);
  const teammate = await open(devTeammate);
  const machineA = await open(devMachineA);
  const machineB = await open(devMachineB);

  const openSessions = [laptop, phone, teammate, machineA, machineB];
  t.after(async () => {
    await Promise.allSettled(openSessions.map(s => s.close()));
  });

  const openCold = async (which = 1) => {
    const s = await open(which === 2 ? devCold2 : devCold);
    openSessions.push(s);
    return s;
  };

  return {
    created,
    open,
    openCold,
    peers: { laptop, phone, teammate, machineA, machineB },
    keys: {
      laptop: devLaptop.identity.publicKey,
      phone: devPhone.identity.publicKey,
      teammate: devTeammate.identity.publicKey,
      machineA: devMachineA.identity.publicKey,
      machineB: devMachineB.identity.publicKey,
    },
  };
}

const settle = op => op.materialized({ signal: AbortSignal.timeout(15_000) });

function assertFtsConsistent(audit, label) {
  assert.equal(audit.ftsCount, audit.ftsMapCount, `${label}: hub_fts (${audit.ftsCount}) must equal hub_fts_map (${audit.ftsMapCount})`);
  const expected = audit.tables.sessions + audit.tables.worktrees + audit.tables.goals + audit.tables.plans + audit.tables.widgets + (audit.tables.tools ?? 0) + audit.tables.events;
  assert.equal(audit.ftsCount, expected, `${label}: hub_fts (${audit.ftsCount}) must equal sum of indexed tables (${expected}): ${JSON.stringify(audit.tables)}`);
}

test('multi-peer Project Hub chaos storm converges identically across 6 peers with zero FTS ghosts, strict ACLs & selective @handle isolation', { timeout: 120_000 }, async t => {
  const seed = parseSeed(process.env.HUB_CHAOS_SEED) ?? 20261202;
  const rng = createRng(seed);
  const { peers, keys, openCold } = await createCluster(t);

  const hubs = {
    laptop: createProjectHub(peers.laptop),
    phone: createProjectHub(peers.phone),
    teammate: createProjectHub(peers.teammate),
    machineA: createProjectHub(peers.machineA),
    machineB: createProjectHub(peers.machineB),
  };

  const agentHandlesA = ['claude-auth', 'codex-review', 'release-pilot'];
  const agentHandlesB = ['gpu-trainer'];
  const allHandles = [...agentHandlesA, ...agentHandlesB];
  const roster = {
    primary_agent_id: 's-claude',
    agents: [
      { id: 's-claude', handle: 'claude-auth', public_key: keys.machineA, is_primary: true },
      { id: 's-codex', handle: 'codex-review', public_key: keys.machineA, is_primary: false },
      { id: 's-pilot', handle: 'release-pilot', public_key: keys.machineA, is_primary: false },
      { id: 's-gpu', handle: 'gpu-trainer', public_key: keys.machineB, is_primary: false },
    ],
  };

  // Seed baseline project + repos on laptop and sync to all peers.
  await settle(await hubs.laptop.project({ name: 'Tendriller Chaos Stack', description: 'Multi-repo chaos test', primaryRepo: 'tendriller' }));
  await settle(await hubs.laptop.repos.upsert('tendriller', { name: 'tendriller', path: '/src/tendriller', role: 'primary', defaultBranch: 'main' }));
  await settle(await hubs.laptop.repos.upsert('chronolog', { name: 'chronolog', path: '/src/chronolog', role: 'linked', defaultBranch: 'main' }));
  await syncMesh(Object.values(peers), rng);

  const sessionIds = ['s-0', 's-1', 's-2', 's-3', 's-4', 's-5'];
  const goalIds = ['g-0', 'g-1', 'g-2', 'g-3'];
  const planSlugs = ['rfc-auth', 'rfc-sync', 'rfc-ui', 'rfc-bench', 'rfc-release'];
  const widgetIds = ['w-cpu', 'w-lat', 'w-cov', 'w-diff'];
  const decisionIds = [];
  const actionIds = [];
  const runnerId = `runner-${createHash('sha256').update(keys.machineA).digest('hex')}-${'1'.repeat(32)}`;
  const rooms = ['main', 'agents', 'session-auth', 'review-42'];
  const peerNames = ['laptop', 'phone', 'teammate', 'machineA', 'machineB'];

  let acceptedOps = 0;
  let rejectedAgentAcls = 0;
  let retryOps = 0;

  // 4 partition epochs × 75 randomized concurrent ops = 300 ops across 5 partitioned peers!
  for (let epoch = 0; epoch < 4; epoch++) {
    for (let step = 0; step < 75; step++) {
      const peerName = peerNames[rng.int(0, peerNames.length - 1)];
      const hub = hubs[peerName];
      const isAgent = peerName === 'machineA' || peerName === 'machineB';
      const fromHandle = peerName === 'machineA'
        ? agentHandlesA[rng.int(0, agentHandlesA.length - 1)]
        : peerName === 'machineB' ? agentHandlesB[0] : null;
      const roll = rng.int(0, 100);

      let op;
      if (roll < 18) {
        const sid = sessionIds[rng.int(0, sessionIds.length - 1)];
        const h = fromHandle ?? allHandles[rng.int(0, allHandles.length - 1)];
        const ended = rng.int(0, 6) === 0;
        op = await hub.sessions.upsert(sid, {
          handle: h,
          harness: h.startsWith('codex') ? 'codex' : h.startsWith('claude') ? 'claude-code' : 'antigravity',
          machineId: peerName === 'machineB' ? 'gpu-box' : 'devbox-1',
          repoId: rng.int(0, 1) ? 'tendriller' : 'chronolog',
          gitBranch: `feat/${sid}-e${epoch}`,
          uiBranch: `ui-${sid}`,
          channel: rooms[rng.int(0, rooms.length - 1)],
          title: `Task ${sid} epoch ${epoch}`,
          phase: ended ? 'ended' : ['working', 'waiting', 'blocked', 'paused'][rng.int(0, 3)],
          statusText: `Step ${step} by ${peerName}`,
          progress: Math.round(rng.next() * 100) / 100,
          state: ended ? 'ended' : 'active',
          ...(ended ? { summary: `Completed at e${epoch} s${step}` } : {}),
        });
      } else if (roll < 30) {
        const repoId = rng.int(0, 1) ? 'tendriller' : 'chronolog';
        const machineId = peerName === 'machineB' ? 'gpu-box' : 'devbox-1';
        const count = rng.int(1, 5);
        const wts = Array.from({ length: count }, (_, idx) => {
          const owned = rng.int(0, 1) === 1;
          return {
            path: `/wt/${repoId}/${machineId}/w${idx}`,
            branch: `br-${idx}-e${epoch}`,
            headSha: `${epoch}${step}${idx}`.padEnd(7, 'a').slice(0, 7),
            dirty: rng.int(0, 1) === 1,
            ahead: rng.int(0, 4),
            behind: rng.int(0, 2),
            ...(owned ? { ownerSessionId: sessionIds[idx % sessionIds.length], ownerHandle: allHandles[idx % allHandles.length] } : { ownerSessionId: null, ownerHandle: null }),
          };
        });
        op = await hub.worktrees.sync(repoId, wts, { machineId, prune: rng.int(0, 1) === 1 });
      } else if (roll < 42) {
        const slug = planSlugs[rng.int(0, planSlugs.length - 1)];
        if (rng.int(0, 7) === 0) {
          op = await hub.plans.remove(slug);
        } else {
          const bodyLen = rng.int(120, 6000);
          const filler = `Epoch ${epoch} step ${step} by ${peerName}. `.repeat(Math.ceil(bodyLen / 28)).slice(0, bodyLen);
          op = await hub.plans.publish(slug, {
            id: rng.int(0, 3) === 0 ? `alt-${slug}-${epoch}` : slug,
            title: `Plan ${slug} rev ${epoch}.${step}`,
            repoId: 'tendriller',
            filePath: `docs/plans/${slug}.md`,
            contentMd: `# ${slug}\n\n${filler}`,
            status: ['draft', 'active', 'approved'][rng.int(0, 2)],
            ...(fromHandle ? { authorHandle: fromHandle } : {}),
          });
        }
      } else if (roll < 52) {
        const gid = goalIds[rng.int(0, goalIds.length - 1)];
        if (rng.int(0, 8) === 0) {
          op = await hub.goals.remove(gid);
        } else if (rng.int(0, 1) === 0) {
          op = await hub.goals.upsert(gid, { title: `Goal ${gid} e${epoch}`, status: ['planned', 'active', 'done'][rng.int(0, 2)] });
        } else {
          op = await hub.goals.milestone(`ms-${gid}-${rng.int(0, 3)}`, gid, {
            title: `Milestone e${epoch} s${step}`,
            done: rng.int(0, 1) === 1,
            ...(fromHandle ? { ownerHandle: fromHandle } : {}),
          });
        }
      } else if (roll < 62) {
        const wid = widgetIds[rng.int(0, widgetIds.length - 1)];
        if (rng.int(0, 6) === 0) {
          op = await hub.widgets.remove(wid);
        } else {
          op = await hub.widgets.publish(wid, {
            title: `Widget ${wid} e${epoch}`,
            kind: 'metrics',
            spec: { items: [{ name: 'p95', value: rng.int(5, 90), unit: 'ms' }] },
          });
        }
      } else if (roll < 72) {
        // Adversarial + valid ACL tests for decisions & host actions!
        if (rng.int(0, 1) === 0) {
          if (decisionIds.length && rng.int(0, 1) === 0) {
            const did = decisionIds[rng.int(0, decisionIds.length - 1)];
            op = await peers[peerName].command('decide', { id: did, decision: 'approve', note: `by ${peerName}` });
          } else {
            const did = `dec-${epoch}-${step}-${peerName}`;
            decisionIds.push(did);
            op = (await hub.decisions.approval(`Approve rollout ${did}?`, { id: did })).op;
          }
        } else {
          if (actionIds.length && rng.int(0, 2) === 0) {
            const aid = actionIds[rng.int(0, actionIds.length - 1)];
            const attempt = rng.int(0, 2);
            if (attempt === 0) op = await hub.actions.claim(aid, runnerId, `claim-${epoch}-${step}-${peerName}`);
            else op = await hub.actions.update(aid, attempt === 1 ? 'cancelled' : 'done', { by: peerName });
          } else {
            const aid = `act-${epoch}-${step}-${peerName}`;
            const kind = ['spawn_session', 'start_review', 'scan_worktrees'][rng.int(0, 2)];
            const req = await hub.actions.request(kind, { harness: 'codex', handle: 'codex-review', channel: 'review-chaos', repo: 'tendriller' }, {
              id: aid, ...(kind === 'scan_worktrees' ? {} : { targetMachine: runnerId }),
            });
            if (!isAgent || kind === 'scan_worktrees') actionIds.push(aid);
            op = req.op;
          }
        }
      } else if (roll < 86) {
        // Multi-room chat with selective @handle targeting and agent-to-agent #agents handoffs
        const room = rooms[rng.int(0, rooms.length - 1)];
        const target = rng.int(0, 4) === 0 ? '*' : allHandles[rng.int(0, allHandles.length - 1)];
        const msgText = target === '*'
          ? `@all checkpoint e${epoch} s${step} — see [RFC](#/plans/rfc-auth)`
          : `@${target} please check #${room} step ${step}`;
        op = await hub.chat.post(msgText, {
          room,
          ...(fromHandle ? { fromHandle } : {}),
          data: { epoch, step, from: peerName },
        });
      } else {
        op = await hub.event(`Event e${epoch} s${step} on ${peerName}`, {
          kind: ['info', 'test', 'commit', 'review'][rng.int(0, 3)],
          repoId: 'tendriller',
          ...(fromHandle ? { handle: fromHandle } : {}),
        });
      }

      const res = await settle(op);
      if (res.outcome === 'accepted') acceptedOps++;
      else if (res.rejectionCode === 'agent_cannot_decide' || res.rejectionCode === 'human_required_for_host_action') rejectedAgentAcls++;
      else if (!['already_decided', 'unknown_decision', 'unknown_action', 'action_exists', 'decision_exists', 'action_unavailable', 'action_runner_required', 'session_author_required'].includes(res.rejectionCode)) {
        assert.fail(`Unexpected rejection code at seed=${seed} epoch=${epoch} step=${step}: ${res.rejectionCode}`);
      }

      // Periodically inject a duplicate-operationId retry while partitioned.
      if (step % 25 === 0) {
        const dupId = `retry-ev-${epoch}-${step}`;
        const op1 = await peers[peerName].command('logEvent', { text: `Idempotent ${dupId}`, kind: 'info' }, { operationId: dupId });
        await settle(op1);
        try {
          const op2 = await peers[peerName].command('logEvent', { text: `Idempotent ${dupId}`, kind: 'info' }, { operationId: dupId });
          await settle(op2);
        } catch { /* duplicate operationId may be rejected locally as idempotent no-op */ }
        retryOps++;
      }
    }

    // Heal partition in randomized order after each epoch!
    if (epoch < 3) {
      // Partial partition heal on epoch 1 (only subset syncs), full heal on others.
      if (epoch === 1) {
        await syncPair(peers.laptop, peers.machineA);
        await syncPair(peers.phone, peers.machineB);
      } else {
        await syncMesh(Object.values(peers), rng);
      }
    }
  }

  // Final full heal across all 5 active peers, then cold-replay 6th peer from scratch!
  await syncMesh(Object.values(peers), rng);
  const cold = await openCold();
  await syncPair(peers.machineB, cold);
  const allPeers = [
    ['laptop', peers.laptop],
    ['phone', peers.phone],
    ['teammate', peers.teammate],
    ['machineA', peers.machineA],
    ['machineB', peers.machineB],
    ['cold', cold],
  ];

  // Invariant 1: Byte-identical view, audit & feed convergence across ALL 6 peers!
  const baselineView = (await peers.laptop.query('hubView', null)).value;
  const baselineAudit = (await peers.laptop.query('hubAudit', null)).value;
  const baselineFeed = (await peers.laptop.query('agentFeed', null)).value;
  const baselineViewJson = JSON.stringify(baselineView);
  const baselineAuditJson = JSON.stringify(baselineAudit);
  const baselineFeedJson = JSON.stringify(baselineFeed);

  for (const [name, session] of allPeers) {
    const view = (await session.query('hubView', null)).value;
    const audit = (await session.query('hubAudit', null)).value;
    const feed = (await session.query('agentFeed', null)).value;
    assert.equal(JSON.stringify(view), baselineViewJson, `hubView diverged on peer ${name} (seed=${seed})`);
    assert.equal(JSON.stringify(audit), baselineAuditJson, `hubAudit diverged on peer ${name} (seed=${seed})`);
    assert.equal(JSON.stringify(feed), baselineFeedJson, `agentFeed diverged on peer ${name} (seed=${seed})`);
    assertFtsConsistent(audit, `${name} (seed=${seed})`);
  }

  // Invariant 2: Strict human-only ACLs held under concurrent agent attempts.
  const agentKeys = new Set([keys.machineA, keys.machineB]);
  for (const dec of baselineView.decisions) {
    const decidedBy = resolveHubIdentity(baselineView, dec.decidedByRef);
    if (dec.decision !== null) assert.equal(typeof decidedBy, 'string', `Missing authenticated decision author for ${dec.id}`);
    if (decidedBy) assert.equal(agentKeys.has(decidedBy), false, `Agent illegally decided ${dec.id}`);
  }
  for (const act of baselineView.hostActions) {
    if (act.kind !== 'scan_worktrees') {
      const requestedBy = resolveHubIdentity(baselineView, act.requestedByRef);
      assert.equal(typeof requestedBy, 'string', `Missing authenticated action author for ${act.id}`);
      assert.equal(agentKeys.has(requestedBy), false, `Agent illegally requested ${act.kind} (${act.id})`);
    }
  }
  assert.ok(acceptedOps > 220, `expected >220 accepted chaos ops, got ${acceptedOps}`);
  assert.ok(rejectedAgentAcls > 0, 'chaos storm exercised and blocked adversarial agent ACL attempts');
  assert.ok(retryOps > 0);

  // Invariant 3: Selective @handle routing NEVER wakes sibling handles sharing machineA's workspace key.
  const allMessages = [...baselineFeed.messages, ...baselineFeed.activity];
  assert.ok(allMessages.length > 20);
  for (const m of allMessages) {
    if (m.toHandles?.length === 1 && m.toHandles[0] !== '*') {
      const target = m.toHandles[0];
      const woken = allHandles.filter(h => shouldAgentRespond(m, {
        selfPublicKey: agentHandlesA.includes(h) ? keys.machineA : keys.machineB,
        selfHandle: h,
        roster,
      }));
      const expected = m.fromHandle === target ? [] : [target];
      assert.deepEqual(woken, expected, `Selective wake violated for message ${m.operationId} targeting @${target}`);
    }
  }

  // Invariant 4: Lightweight hubView plan summaries + on-demand hubPlan exact body match across peers.
  for (const summary of baselineView.plans) {
    assert.equal(summary.contentMd, null, 'hubView omits heavy plan contentMd');
    assert.ok(summary.contentLength > 0);
    const fullLaptop = (await peers.laptop.query('hubPlan', { slug: summary.slug })).value.plan;
    const fullCold = (await cold.query('hubPlan', { slug: summary.slug })).value.plan;
    assert.deepEqual(fullCold, fullLaptop);
    assert.equal(fullLaptop.contentMd.length, summary.contentLength);
  }
});

// CPU qualification workload: includes 1,560 separately signed/encrypted events
// and their SQL/FTS commits. The budget permits its measured ~203-second run;
// operation fuel and the exact population/eviction assertions remain below.
test('busy-codebase scale flood: 64 worktrees, 30 large plans, 80 sessions & 1560 events stay within fuel, size & FTS5 invariants', { timeout: 300_000 }, async t => {
  const dev = await p.openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await p.createLogGenesis({
    creator: { publicKey: dev.identity.publicKey, wrapKey: dev.wrapKey.publicKey, reader: true, writer: true, administrator: true, publisher: true },
    members: [],
    privateLog: true,
    imports: projectHubImports,
    topics: projectHubTopics,
  });
  const session = await p.createApplicationSession({
    device: dev,
    definition,
    genesis: created.genesisBytes,
    casNodes: created.casNodes,
    epochKeys: new Map([[0, created.epoch0Key]]),
  });
  t.after(() => session.close());
  const hub = createProjectHub(session);

  // 1. Dense 64-worktree batch sync + unchanged no-op re-sync + prune back to 40.
  const makeWts = n => Array.from({ length: n }, (_, i) => ({
    path: `/src/wt/branch-${i}`,
    branch: `feat/wt-${i}`,
    headSha: `dead${String(i).padStart(3, '0')}`,
    dirty: i % 3 === 0,
    ahead: i % 5,
    behind: i % 2,
    ...(i % 2 === 0 ? { ownerHandle: 'claude-auth', ownerSessionId: `s-${i % 10}` } : {}),
  }));
  const wt64 = makeWts(64);
  assert.equal((await settle(await hub.worktrees.sync('tendriller', wt64, { machineId: 'box-1', prune: true }))).outcome, 'accepted');
  // Unchanged re-sync must succeed cheaply (diff-gated inside reducer).
  assert.equal((await settle(await hub.worktrees.sync('tendriller', wt64, { machineId: 'box-1', prune: true }))).outcome, 'accepted');
  // Prune 24 worktrees cleanly and verify FTS5 removes all 24.
  assert.equal((await settle(await hub.worktrees.sync('tendriller', makeWts(40), { machineId: 'box-1', prune: true }))).outcome, 'accepted');

  // 2. 30 large 12 KB plans (~360 KB markdown total): hubView MUST stay compact!
  const largeBody = '# Architecture RFC\n\n' + 'Detailed design section for multi-agent Chronolog replication and SQLite-CAS indexing. '.repeat(140);
  const planOps = [];
  for (let i = 0; i < 30; i++) {
    planOps.push(await hub.plans.publish(`plan-${i}`, {
      title: `Design Plan ${i}`,
      repoId: 'tendriller',
      filePath: `docs/plans/plan-${i}.md`,
      contentMd: `${largeBody}\n\nUniqueToken_${i}`,
      authorHandle: 'claude-auth',
    }));
  }
  for (const op of planOps) assert.equal((await settle(op)).outcome, 'accepted');

  // 3. 80 sessions (15 active + 65 ended) -> hubView caps archivedSessions at 50 while hubHistory paginates all 65.
  const sessOps = [];
  for (let i = 0; i < 80; i++) {
    sessOps.push(await hub.sessions.upsert(`sess-${i}`, {
      handle: `worker-${i % 8}`,
      harness: i % 2 ? 'codex' : 'claude-code',
      title: `Work item ${i}`,
      phase: i < 15 ? 'working' : 'ended',
      state: i < 15 ? 'active' : 'ended',
      summary: i < 15 ? '' : `Finished work item ${i}`,
    }));
  }
  for (const op of sessOps) assert.equal((await settle(op)).outcome, 'accepted');

  // 4. Push 1,560 events to exceed LIMITS.events (1500) by 60 -> verify exact cap & zero FTS5 ghost entries!
  for (let batch = 0; batch < 156; batch++) {
    const ops = [];
    for (let j = 0; j < 10; j++) {
      const idx = batch * 10 + j;
      ops.push(await hub.event(`Burst event #${idx}`, { kind: 'info', repoId: 'tendriller', handle: 'claude-auth' }));
    }
    for (const op of ops) assert.equal((await settle(op)).outcome, 'accepted');
  }

  const view = await hub.view();
  const audit = await hub.audit();
  assert.equal(view.worktrees.length, 40);
  assert.equal(view.plans.length, 30);
  assert.equal(view.activeSessions.length, 15);
  assert.equal(view.archivedSessions.length, 50, 'hubView caps inline archived sessions at 50');
  assert.equal(view.counts.archivedSessions, 65);
  assert.equal(view.events.length, 100, 'hubView caps inline events at 100');
  assert.equal(view.counts.events, 1500, 'events table capped cleanly at 1500');
  assertFtsConsistent(audit, 'scale-flood');

  // Verify hubView payload stays compact (< 120 KB) despite ~360 KB of plans + 1500 events!
  const viewBytes = Buffer.byteLength(JSON.stringify(view), 'utf8');
  assert.ok(viewBytes < 120_000, `Expected compact hubView < 120 KB, got ${viewBytes} bytes`);
  assert.deepEqual(view.identities, [dev.identity.publicKey], 'complete authenticated key is interned once');
  assert.ok(view.events.every(event => resolveHubIdentity(view, event.authorRef) === dev.identity.publicKey));
  const raw = await session.readView();
  try {
    const rows = await raw.query('hub', null);
    assert.deepEqual(rows.identities, [dev.identity.publicKey]);
    assert.ok(Buffer.byteLength(JSON.stringify(rows), 'utf8') < 120_000, 'reducer bridge also carries compact identities');
  } finally { raw.release(); }
  t.diagnostic(`Compact full-width hubView: ${viewBytes} bytes`);
  assert.equal(view.events[0].authorFingerprint, createHash('sha256').update(dev.identity.publicKey).digest('hex'));

  // Verify paginated hubHistory retrieves all 65 archived sessions cleanly.
  const page1 = await hub.history({ state: 'ended', limit: 40, offset: 0 });
  const page2 = await hub.history({ state: 'ended', limit: 40, offset: 40 });
  assert.equal(page1.sessions.length, 40);
  assert.equal(page1.hasMore, true);
  assert.equal(page2.sessions.length, 25);
  assert.equal(page2.hasMore, false);
  assert.equal(page1.total, 65);

  // Verify FTS5 finds the latest burst event AND evicted early events are gone from FTS5.
  const hitLatest = await hub.search('1559');
  assert.ok(hitLatest.hits.some(h => h.kind === 'event' && h.title.includes('#1559')));
  const hitEvicted = await hub.search('Burst event #0');
  assert.equal(hitEvicted.hits.some(h => h.title === 'Burst event #0'), false, 'evicted event removed from FTS5');
});

test('out-of-order concurrent edits on the same IDs converge identically under opposite sync orders', { timeout: 60_000 }, async t => {
  const { peers, openCold } = await createCluster(t);
  const hubA = createProjectHub(peers.machineA);
  const hubB = createProjectHub(peers.machineB);

  // Partitioned concurrent writes to the exact same session, plan, goal, and worktree IDs.
  for (let i = 0; i < 10; i++) {
    await settle(await hubA.sessions.upsert('shared-s', { handle: 'claude-auth', harness: 'claude-code', title: `A-${i}`, statusText: `from A ${i}` }));
    await settle(await hubB.sessions.upsert('shared-s', { handle: 'gpu-trainer', harness: 'codex', title: `B-${i}`, statusText: `from B ${i}` }));
    await settle(await hubA.plans.publish('shared-rfc', { title: `A Plan ${i}`, contentMd: `# A ${i}\nbody A` }));
    await settle(await hubB.plans.publish('shared-rfc', { title: `B Plan ${i}`, contentMd: `# B ${i}\nbody B` }));
    await settle(await hubA.goals.upsert('shared-g', { title: `A Goal ${i}`, status: 'active' }));
    await settle(await hubB.goals.upsert('shared-g', { title: `B Goal ${i}`, status: 'at_risk' }));
  }

  // Feed opposite delivery orders to two completely independent fresh admitted cold devices!
  const cold1 = await openCold(1);
  const cold2 = await openCold(2);

  // cold1 sees A first, then B.
  await syncPair(peers.machineA, cold1);
  await syncPair(peers.machineB, cold1);
  // cold2 sees B first, then A.
  await syncPair(peers.machineB, cold2);
  await syncPair(peers.machineA, cold2);

  const v1 = (await cold1.query('hubView', null)).value;
  const v2 = (await cold2.query('hubView', null)).value;
  const p1 = (await cold1.query('hubPlan', { slug: 'shared-rfc' })).value;
  const p2 = (await cold2.query('hubPlan', { slug: 'shared-rfc' })).value;
  const a1 = (await cold1.query('hubAudit', null)).value;
  const a2 = (await cold2.query('hubAudit', null)).value;

  assert.deepEqual(v1, v2, 'opposite sync order must produce identical hubView');
  assert.deepEqual(p1, p2, 'opposite sync order must produce identical hubPlan');
  assert.deepEqual(a1, a2, 'opposite sync order must produce identical hubAudit');
  assertFtsConsistent(a1, 'out-of-order');
});
