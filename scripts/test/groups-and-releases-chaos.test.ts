// Declared Key Groups + Confidential Encrypted Releases Chaos Suite.
//
// Exercises subset-private declared key groups (`agents: false` vault + collaborative `team` group),
// encrypted multi-branch private releases (`privatePub.publish`, `privatePub.route`, `privatePub.open`),
// dynamic group membership grants & revocations with epoch rotation, offline writes across rotation,
// strict host blindness (`RecordingStore.holds`), and multi-peer convergence.
import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryBytesStore, createBuiltinRuntime, createLogIdentity } from '@chronolog/peer-session/log-service';
import { groupExtensions } from '../../session/log-admission.ts';
import { privateReleaseExtensions } from '../../contract/private-publication.ts';
import { createRng, parseSeed } from '../../test/chaos/prng.ts';
import { BASE, handKeys, imports as notesImports, openLogPage, pageHost, topics as notesTopics } from './helpers/log-page-host.ts';

const AGENT = 'agent:chaos-bot';
const COLLAB = 'acct:collab';
const OUTSIDER = 'acct:outsider';

const imports = {
  ...notesImports,
  'app/team': notesImports['app/notes'],
  'app/vault': notesImports['app/notes'],
};
const topics = {
  ...notesTopics,
  team: { module: 'app/team', initialState: [] },
  vault: { module: 'app/vault', initialState: [] },
};
const groups = {
  team: { members: ['owner', `account:${COLLAB}`], topics: ['team'] },
  vault: { members: ['owner'], agents: false, topics: ['vault'] },
};

type OpenedPage = Awaited<ReturnType<typeof openLogPage>>;
type ExtensionMap = Record<string, (...args: unknown[]) => Promise<unknown>>;

const add = (text: string) => ({ command: 'add', arguments: { text } });
const textsOf = (page: OpenedPage, topic: string): string[] =>
  ((page.app.topic(topic) as Array<{ text: string }> | undefined) ?? []).map(n => n.text);
const groupsOf = (page: OpenedPage): ExtensionMap => groupExtensions(page.app).methods as unknown as ExtensionMap;
const privPubOf = (page: OpenedPage): ExtensionMap => privateReleaseExtensions(page.app).methods as unknown as ExtensionMap;
const textBytes = (str: string): Uint8Array => new TextEncoder().encode(str);
const decodeText = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

test('Declared key groups + confidential encrypted releases chaos enforces host blindness, agents:false isolation & convergence', { timeout: 180_000 }, async t => {
  const seed = parseSeed(process.env.GROUPS_CHAOS_SEED) ?? 20261226;
  const rng = createRng(seed);
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  host.agents.add(AGENT);
  host.managers.add(AGENT);
  host.claim('acct:owner');

  const open = async (opts: Record<string, unknown>): Promise<OpenedPage> => {
    const page = await openLogPage({
      base: BASE,
      store: new MemoryBytesStore(),
      imports,
      topics,
      groups,
      builtins,
      syncIntervalMs: 0,
      ...opts,
    });
    t.after(() => page.app.close());
    await page.background;
    return page;
  };

  const owner = await open({ fetch: host.fetchAs('acct:owner') });
  const collab = await open({ fetch: host.fetchAs(COLLAB) });
  const outsider = await open({ fetch: host.fetchAs(OUTSIDER) });
  const agent = await open({
    fetch: host.fetchAs(null),
    identity: createLogIdentity(),
    ...host.agentRoutes('chaos-bot'),
  });

  const syncAll = async (peers: OpenedPage[] = [owner, collab, outsider, agent]): Promise<void> => {
    const shuffled = [...peers];
    for (let pass = 0; pass < 2; pass++) {
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = rng.int(0, i);
        [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
      }
      for (const p of shuffled) await handKeys(p);
    }
    for (const p of peers) await p.app.caughtUp();
  };

  await syncAll();

  const teamGroup = owner.app.groupOfTopic('team');
  const vaultGroup = owner.app.groupOfTopic('vault');
  assert.ok(teamGroup && vaultGroup && teamGroup !== vaultGroup, 'distinct declared group ids required');

  // Verify initial group key distribution:
  // - owner holds default, team, and vault
  // - collab holds default and team, NOT vault
  // - outsider holds default ONLY (neither team nor vault)
  // - agent holds default (and cannot hold vault because agents: false)
  assert.equal(owner.app.holdsGroup(teamGroup), true);
  assert.equal(owner.app.holdsGroup(vaultGroup), true);
  assert.equal(collab.app.holdsGroup(teamGroup), true);
  assert.equal(collab.app.holdsGroup(vaultGroup), false);
  assert.equal(outsider.app.holdsGroup(teamGroup), false);
  assert.equal(outsider.app.holdsGroup(vaultGroup), false);
  assert.equal(agent.app.holdsGroup(vaultGroup), false);

  // 1. Seeded writes across default, team, and vault topics with shuffled syncs.
  const expectedDefault: string[] = [];
  const expectedTeam: string[] = [];
  const expectedVault: string[] = [];
  for (let round = 0; round < 5; round++) {
    const defMsg = `DEFAULT_SECRET_${round}_${rng.u32()}`;
    const teamMsg = `TEAM_SECRET_${round}_${rng.u32()}`;
    const collabTeamMsg = `COLLAB_TEAM_${round}_${rng.u32()}`;
    const vaultMsg = `VAULT_ONLY_SECRET_${round}_${rng.u32()}`;

    await (await owner.app.write('notes', 'add', add(defMsg))).materialized();
    await (await owner.app.write('team', 'add', add(teamMsg))).materialized();
    await (await collab.app.write('team', 'add', add(collabTeamMsg))).materialized();
    await (await owner.app.write('vault', 'add', add(vaultMsg))).materialized();

    expectedDefault.push(defMsg);
    expectedTeam.push(teamMsg, collabTeamMsg);
    expectedVault.push(vaultMsg);
    await syncAll();
  }

  // Verify exact convergence on authorized topics and strict zero-leakage on unauthorized topics.
  for (const p of [owner, collab, outsider, agent]) {
    assert.deepEqual(new Set(textsOf(p, 'notes')), new Set(expectedDefault), 'all members converge on default topic');
  }
  assert.deepEqual(new Set(textsOf(owner, 'team')), new Set(expectedTeam));
  assert.deepEqual(new Set(textsOf(collab, 'team')), new Set(expectedTeam));
  assert.equal(textsOf(outsider, 'team').length, 0, 'outsider must never decrypt team group topic');

  assert.deepEqual(new Set(textsOf(owner, 'vault')), new Set(expectedVault));
  assert.equal(textsOf(collab, 'vault').length, 0, 'collab must never decrypt vault topic');
  assert.equal(textsOf(outsider, 'vault').length, 0, 'outsider must never decrypt vault topic');
  assert.equal(textsOf(agent, 'vault').length, 0, 'agent must never decrypt agents:false vault topic');

  // 2. Publish confidential encrypted releases on multiple branches & set encrypted participant routes.
  const ownerPriv = privPubOf(owner);
  const collabPriv = privPubOf(collab);
  const agentPriv = privPubOf(agent);

  const mainRel = await ownerPriv['privatePub.publish']!({
    branch: 'main',
    entry: 'app.html',
    files: [
      { path: 'app.html', bytes: textBytes('<main>MAIN_CONFIDENTIAL_UI_V1</main>'), type: 'text/html' },
      { path: 'app.mjs', bytes: textBytes('export const ver = "MAIN_JS_MARKER_V1";'), type: 'text/javascript' },
    ],
  });
  const supRel = await ownerPriv['privatePub.publish']!({
    group: teamGroup,
    branch: 'confidential-supervisor-branch',
    entry: 'supervisor.html',
    files: [
      { path: 'supervisor.html', bytes: textBytes('<main>SUPERVISOR_UI_MARKER_99</main>'), type: 'text/html' },
    ],
  });
  const vaultRel = await ownerPriv['privatePub.publish']!({
    group: vaultGroup,
    branch: 'vault-private-branch',
    entry: 'vault.html',
    files: [
      { path: 'vault.html', bytes: textBytes('<main>VAULT_UI_MARKER_77</main>'), type: 'text/html' },
    ],
  });
  assert.ok(mainRel && supRel && vaultRel);

  // Route collaborator to the confidential supervisor branch inside the team group.
  await ownerPriv['privatePub.route']!({
    target: `account:${COLLAB}`,
    branch: 'confidential-supervisor-branch',
    group: teamGroup,
  });

  // Unauthorized peers cannot publish to vault group.
  await assert.rejects(
    agentPriv['privatePub.publish']!({
      group: vaultGroup,
      branch: 'hijack',
      entry: 'x.html',
      files: [{ path: 'x.html', bytes: textBytes('bad') }],
    }),
    err => ['private_release_group_not_held', 'private_release_bind_required'].includes((err as { code?: string } | null)?.code ?? ''),
  );

  await syncAll();

  // Collaborator lists and decrypts both default main release and team supervisor release, NOT vault release.
  type PrivList = { publicationsByGroup?: Record<string, { branches?: Record<string, { current?: unknown }>; routes?: Record<string, string> }> };
  const collabList = (await collabPriv['privatePub.list']!()) as PrivList;
  const teamPubs = collabList?.publicationsByGroup?.[teamGroup];
  assert.ok(teamPubs?.branches?.['confidential-supervisor-branch']?.current, 'collab must see team supervisor release');
  assert.equal(teamPubs?.routes?.[`account:${COLLAB}`], 'confidential-supervisor-branch', 'collab must see its encrypted branch route');
  assert.equal(collabList?.publicationsByGroup?.[vaultGroup], undefined, 'collab must not see vault releases');

  const openedSup = (await collabPriv['privatePub.open']!({
    release: teamPubs.branches['confidential-supervisor-branch'].current,
  })) as { files: Map<string, { bytes: Uint8Array }> | Array<{ path: string; bytes: Uint8Array }> };
  const supHtml = openedSup.files instanceof Map
    ? decodeText(openedSup.files.get('supervisor.html')!.bytes)
    : decodeText(openedSup.files.find(f => f.path === 'supervisor.html')!.bytes);
  assert.equal(supHtml, '<main>SUPERVISOR_UI_MARKER_99</main>');

  // Agent cannot see vault releases either.
  const agentList = (await agentPriv['privatePub.list']!()) as PrivList;
  assert.equal(agentList?.publicationsByGroup?.[vaultGroup], undefined, 'agent must not see vault releases');

  // 3. Dynamic group revocation: remove collab from `team` group (rotates team epoch); post-revocation team
  //    writes must converge to owner's other devices while remaining unreadable to revoked collab!
  await groupsOf(owner)['groups.member']!(teamGroup, `account:${COLLAB}`, { remove: true });
  await syncAll();
  const postRevokeTeamMsg = `POST_REVOKE_TEAM_SECRET_${rng.u32()}`;
  await (await owner.app.write('team', 'add', add(postRevokeTeamMsg))).materialized();
  expectedTeam.push(postRevokeTeamMsg);
  await syncAll();
  assert.equal(textsOf(collab, 'team').includes(postRevokeTeamMsg), false, 'removed group member must never decrypt post-rotation team facts');
  assert.equal(textsOf(owner, 'team').includes(postRevokeTeamMsg), true);

  // 4. Host blindness verification: NONE of the confidential payloads or branch names appear in the host's raw store!
  for (const secret of [
    expectedDefault[0]!,
    expectedTeam[0]!,
    postRevokeTeamMsg,
    expectedVault[0]!,
    'MAIN_CONFIDENTIAL_UI_V1',
    'SUPERVISOR_UI_MARKER_99',
    'VAULT_UI_MARKER_77',
    'confidential-supervisor-branch',
    'vault-private-branch',
  ]) {
    assert.equal(await host.serviceStore.holds(secret), false, `host store must be blind to confidential string "${secret}"`);
  }

  // 5. Cold-joining second owner device replays and decrypts every group + every confidential release identically.
  const ownerPhone = await open({ fetch: host.fetchAs('acct:owner') });
  await syncAll([owner, collab, outsider, agent, ownerPhone]);
  assert.deepEqual(new Set(textsOf(ownerPhone, 'notes')), new Set(expectedDefault));
  assert.deepEqual(new Set(textsOf(ownerPhone, 'team')), new Set(expectedTeam));
  assert.deepEqual(new Set(textsOf(ownerPhone, 'vault')), new Set(expectedVault));
  const phoneList = (await privPubOf(ownerPhone)['privatePub.list']!()) as PrivList;
  assert.ok(phoneList?.publicationsByGroup?.[vaultGroup]?.branches?.['vault-private-branch']?.current, 'second owner device decrypts vault branch');
});
