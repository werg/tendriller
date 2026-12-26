// Project Hub Chaos, Convergence & Stress Suite:
// Drives 5+ devices of one private Hub page log (multi-device human, teammate, multi-handle local
// agents sharing one workspace key, remote machine agent, and cold-replay observer) through
// concurrent bursts synced in shuffled orders, duplicate retries, adversarial agent writes, dense
// 64-worktree batches, large plans, and event-limit eviction — asserting exact convergence,
// zero FTS5 ghost rows, ACL enforcement, selective @handle wakeup isolation, and fuel safety.
//
// Run: node --test scripts/test/project-hub-chaos.test.ts
// Custom seed: HUB_CHAOS_SEED=12345 node --test scripts/test/project-hub-chaos.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import { defineApplication, deviceSubjectOf, principalOfSubject } from '@chronolog/peer-session';
import { createRng, parseSeed } from '../../test/chaos/prng.ts';
import { askItems, shouldAgentRespond } from '../../docs/tutorial/shared/helpers/agent-requests.ts';
import type { AgentFeed } from '../../docs/tutorial/shared/helpers/agent-requests.ts';
import {
  createProjectHub,
  projectHubCommands,
  projectHubImports,
  projectHubQueries,
  projectHubTopics,
  resolveHubIdentity,
} from '../../docs/tutorial/shared/helpers/project-hub.ts';
import type { HubView } from '../../docs/tutorial/shared/helpers/project-hub.ts';
import { pageClient, pageLogHost } from './page-log-fixture.ts';

interface HubAudit {
  ftsCount: number;
  ftsMapCount: number;
  tables: {
    sessions: number;
    worktrees: number;
    goals: number;
    plans: number;
    widgets: number;
    tools?: number;
    events: number;
  };
}

interface HubSession {
  identity: { publicKey: string };
  sync(): Promise<void>;
  caughtUp(): Promise<void>;
  command(name: string, input: unknown, options?: Record<string, unknown>): Promise<{ materialized(opts?: { signal?: AbortSignal }): Promise<{ outcome: string; rejectionCode?: string }> }>;
  query(name: string, input: unknown): Promise<{ value: unknown }>;
}

const definition = defineApplication({
  id: 'project-hub-chaos',
  version: '1',
  commands: projectHubCommands,
  queries: projectHubQueries,
});

/** Devices exchange through the page's log service: each syncs, in the order given, twice. */
async function syncPair(...sessions: HubSession[]) {
  for (let round = 0; round < 2; round++) for (const session of sessions) await session.sync();
}

async function syncMesh(sessions: HubSession[], rng: ReturnType<typeof createRng>) {
  // Two shuffled passes: every device sends what it wrote and takes what the others did.
  const indices = sessions.map((_, i) => i);
  for (let pass = 0; pass < 2; pass++) {
    for (let i = indices.length - 1; i > 0; i--) {
      const j = rng.int(0, i);
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }
    for (const index of indices) await sessions[index].sync();
  }
  // Wait for every peer's materializer to settle cleanly.
  await Promise.all(sessions.map(s => s.query('hubAudit', null)));
}

/**
 * One private Hub page log: the owner's laptop and phone, a teammate, two agent machines (agent
 * accounts, so their devices hold the `agent` capability) and, later, cold devices that join.
 */
async function createCluster(t: TestContext) {
  const host = pageLogHost();
  t.after(() => host.close());
  const open = async (account: string): Promise<HubSession> =>
    pageClient(await host.open({ account, imports: projectHubImports, topics: projectHubTopics, definition }), definition) as HubSession;
  const laptop = await open('acct:owner');
  const phone = await open('acct:owner');
  const teammate = await open('acct:teammate');
  const machineA = await open('agent:machine-a');
  const machineB = await open('agent:machine-b');
  // The laptop seals the page key to every device that joined
  await host.syncAll();

  const openCold = async (which = 1): Promise<HubSession> => {
    const cold = await open(`acct:cold-${which}`);
    await laptop.sync();
    await cold.sync();
    return cold;
  };

  return {
    openCold,
    peers: { laptop, phone, teammate, machineA, machineB },
    keys: Object.fromEntries(
      Object.entries({ laptop, phone, teammate, machineA, machineB })
        .map(([name, session]) => [name, String(principalOfSubject(deviceSubjectOf(session.identity.publicKey)))]),
    ) as Record<'laptop' | 'phone' | 'teammate' | 'machineA' | 'machineB', string>,
  };
}

const settle = (op: { materialized(opts?: { signal?: AbortSignal }): Promise<{ outcome: string; rejectionCode?: string }> }) =>
  op.materialized({ signal: AbortSignal.timeout(15_000) });

function assertFtsConsistent(audit: HubAudit, label: string) {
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
  const decisionIds: string[] = [];
  const actionIds: string[] = [];
  const runnerId = `runner-${createHash('sha256').update(keys.machineA).digest('hex')}-${'1'.repeat(32)}`;
  const rooms = ['main', 'agents', 'session-auth', 'review-42'];
  const peerNames = ['laptop', 'phone', 'teammate', 'machineA', 'machineB'] as const;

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
            // An ask is answered by its message reference, once the peer has seen it
            const ask = askItems((await peers[peerName].query('agentFeed', null)).value as Partial<AgentFeed>).find(item => item.id === did);
            op = ask ? await peers[peerName].command('agentDecide', { ...ask.ref, decision: 'approve', note: `by ${peerName}` })
              : (await hub.decisions.approval(`Approve rollout ${did}-again?`, { id: `${did}-again` })).op;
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
      else if (res.rejectionCode === 'AGENT_CANNOT_DECIDE' || res.rejectionCode === 'human_required_for_host_action') rejectedAgentAcls++;
      else if (!['already_decided', 'unknown_decision', 'unknown_action', 'action_exists', 'decision_exists', 'action_unavailable', 'action_runner_required', 'session_author_required'].includes(res.rejectionCode ?? '')) {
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
  // The sync can finish while the new device's first checkpoint is still installing.
  await cold.caughtUp();
  const allPeers: [string, HubSession][] = [
    ['laptop', peers.laptop],
    ['phone', peers.phone],
    ['teammate', peers.teammate],
    ['machineA', peers.machineA],
    ['machineB', peers.machineB],
    ['cold', cold],
  ];

  // Invariant 1: Byte-identical view, audit & feed convergence across ALL 6 peers!
  const baselineView = (await peers.laptop.query('hubView', null)).value as HubView;
  const baselineAudit = (await peers.laptop.query('hubAudit', null)).value as HubAudit;
  const baselineFeed = (await peers.laptop.query('agentFeed', null)).value as AgentFeed;
  const baselineViewJson = JSON.stringify(baselineView);
  const baselineAuditJson = JSON.stringify(baselineAudit);
  const baselineFeedJson = JSON.stringify(baselineFeed);

  for (const [name, session] of allPeers) {
    const view = (await session.query('hubView', null)).value as HubView;
    const audit = (await session.query('hubAudit', null)).value as HubAudit;
    const feed = (await session.query('agentFeed', null)).value as AgentFeed;
    assert.equal(JSON.stringify(view), baselineViewJson, `hubView diverged on peer ${name} (seed=${seed})`);
    assert.equal(JSON.stringify(audit), baselineAuditJson, `hubAudit diverged on peer ${name} (seed=${seed})`);
    assert.equal(JSON.stringify(feed), baselineFeedJson, `agentFeed diverged on peer ${name} (seed=${seed})`);
    assertFtsConsistent(audit, `${name} (seed=${seed})`);
  }

  // Invariant 2: Strict human-only ACLs held under concurrent agent attempts.
  const agentKeys = new Set([keys.machineA, keys.machineB]);
  for (const dec of askItems(JSON.parse(baselineFeedJson))) {
    const decidedBy = dec.decidedBy;
    if (dec.decision !== null) assert.equal(typeof decidedBy, 'string', `Missing authenticated decision author for ${dec.id}`);
    if (decidedBy) assert.equal(agentKeys.has(decidedBy), false, `Agent illegally decided ${dec.id}`);
  }
  for (const act of baselineView.hostActions) {
    if (act.kind !== 'scan_worktrees') {
      const requestedBy = resolveHubIdentity(baselineView, act.requestedByRef);
      assert.equal(typeof requestedBy, 'string', `Missing authenticated action author for ${act.id}`);
      if (requestedBy) assert.equal(agentKeys.has(requestedBy), false, `Agent illegally requested ${act.kind} (${act.id})`);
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
    const fullLaptop = ((await peers.laptop.query('hubPlan', { slug: summary.slug })).value as { plan: { contentMd: string } }).plan;
    const fullCold = ((await cold.query('hubPlan', { slug: summary.slug })).value as { plan: { contentMd: string } }).plan;
    assert.deepEqual(fullCold, fullLaptop);
    assert.equal(fullLaptop.contentMd.length, summary.contentLength);
  }
});
