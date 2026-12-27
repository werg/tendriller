// Optional qualification of the ONE native workspace program. The default
// first-app journey never calls this module or depends on a native participant.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { BrowserContext, Expect, Page } from '@playwright/test';
import type { QualifyFirstAppNetworkOptions } from '../test/e2e/network-qualification/first-app.ts';
import { deviceSubjectOf, principalOfSubject } from '@chronolog/peer-session';
import { QUALIFICATION_SOCKET_ENV, qualificationSocketPath, connectQualificationPeer, qualificationPageSource } from './first-app-peer.ts';
import { createSignalQualification, qualifyFirstAppSignals } from './first-app-signals.ts';
import { qualifyFirstAppMedia } from './first-app-media.ts';
import { qualifyFirstAppPublication } from './first-app-publication.ts';
import { FIRST_APP_SETTLE_WAIT_MS } from './first-app-fixture.ts';

export const EVIDENCE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII=', 'base64');

export interface WorkspaceEvent {
  page?: string;
  state?: string;
  hub?: string;
  publicKey?: string;
  canAuthor?: boolean;
  keyState?: string;
  [key: string]: unknown;
}

export interface WorkspaceProgramHandle {
  child: ChildProcess;
  waitFor(match: (value: WorkspaceEvent) => boolean, label: string, timeoutMs?: number): Promise<WorkspaceEvent>;
  stop(): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

export async function prepareWorkspaceQualification({ app, slug, feedback, network }: {
  app: string;
  slug: string;
  feedback?: boolean;
  network?: boolean | string;
}): Promise<void> {
  const directory = join(app, 'pages', slug);
  const domainFile = existsSync(join(directory, 'domain.ts')) ? 'domain.ts' : 'domain.mjs';
  await writeFile(join(directory, 'agent.mjs'), qualificationPageSource({
    evidenceBase64: EVIDENCE_PNG.toString('base64'),
    networkQualification: Boolean(network),
    qualificationSources: feedback ? [createSignalQualification.toString()] : [],
    domainFile,
  }));
}

export function startWorkspaceProgram({ app, preload, cli, socketDirectory, events }: {
  app: string;
  preload: string;
  cli: string;
  socketDirectory: string;
  events: WorkspaceEvent[];
}): WorkspaceProgramHandle {
  const from = events.length;
  const child = spawn(process.execPath, ['--import', preload, cli, 'agent', 'run'], {
    cwd: app,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, [QUALIFICATION_SOCKET_ENV]: socketDirectory },
  });
  let stderr = '';
  child.stderr.on('data', (bytes: Buffer) => { stderr = (stderr + bytes.toString()).slice(-6000); });
  const waiters = new Set<{ match: (value: WorkspaceEvent) => boolean; resolve: (value: WorkspaceEvent) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
  // Observe spawn failure immediately, including before a caller awaits readiness.
  exited.catch(() => {});
  createInterface({ input: child.stdout }).on('line', line => {
    let value: WorkspaceEvent;
    try { value = JSON.parse(line) as WorkspaceEvent; } catch { return; }
    if (events.length < 4000) events.push(value);
    for (const waiter of waiters) {
      if (waiter.match(value)) { waiters.delete(waiter); clearTimeout(waiter.timer); waiter.resolve(value); }
    }
  });
  return {
    child,
    waitFor(match, label, timeoutMs = 60000) {
      const saved = events.slice(from).find(match);
      if (saved) return Promise.resolve(saved);
      return new Promise<WorkspaceEvent>((resolve, reject) => {
        const waiter = {
          match,
          resolve,
          reject,
          timer: setTimeout(() => {
            waiters.delete(waiter);
            reject(Error(`Agent did not report ${label}; its last reports: ${JSON.stringify(events.slice(from).filter(e => e.state && e.state !== 'running').slice(-12)).slice(0, 4000)}\n${stderr}`));
          }, timeoutMs),
        };
        waiters.add(waiter);
        exited.then(
          ([code]) => { if (waiters.delete(waiter)) { clearTimeout(waiter.timer); reject(Error(`Agent exited ${code} before ${label}: ${stderr}`)); } },
          (error: unknown) => { if (waiters.delete(waiter)) { clearTimeout(waiter.timer); reject(error instanceof Error ? error : Error(String(error))); } },
        );
      });
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      const timer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }, 20000);
      try { const [code, signal] = await exited; return { code, signal }; } finally { clearTimeout(timer); }
    },
  };
}

/** The running agent's page is admitted from its signed host grant by an online browser holder, then holds the keys. */
export function admittedAgent(program: WorkspaceProgramHandle, pageId: string, label: string): Promise<WorkspaceEvent> {
  return program.waitFor(value => value.page === pageId && value.canAuthor === true && value.keyState !== 'missing-keys', `${label}: agent admitted with page keys`, 90000);
}

interface WorkspaceProfile {
  context: BrowserContext;
  page: Page;
}

interface PageDescriptor {
  id: string;
  page_url: string;
}

interface CommandResponse {
  opId: string;
  authorTimestampMs: number;
  materialized?: { outcome?: string };
}

interface QueryResponse {
  value: Array<{ text: string }>;
}

interface SelfResponse {
  identity: { publicKey: string };
  applicationId: string;
}

export interface QualifyFirstAppWorkspaceInput {
  app: string;
  slug: string;
  primary: PageDescriptor;
  journal: PageDescriptor;
  publicKey: string;
  first: WorkspaceProfile;
  second: WorkspaceProfile;
  profile: (size: { width: number; height: number }) => Promise<WorkspaceProfile>;
  setup: (args: string[]) => Promise<PageDescriptor>;
  tendril: (args: string[]) => Promise<Record<string, unknown>>;
  node: (args: string[]) => Promise<string>;
  cli: string;
  preload: string;
  expect: Expect;
  report: Record<string, unknown>;
  transportCounters: QualifyFirstAppNetworkOptions['transportCounters'];
  feedback?: boolean;
  network?: boolean | string;
  checkpoint: (label: string) => void;
  passed: (label: string) => void;
  sha256: (bytes: Uint8Array) => string;
}

export async function qualifyFirstAppWorkspace({
  app, slug, primary, journal, publicKey, first, second, profile, setup, tendril, node, cli, preload,
  expect, report, transportCounters, feedback, network, checkpoint, passed, sha256,
}: QualifyFirstAppWorkspaceInput): Promise<void> {
  const events: WorkspaceEvent[] = [];
  const socketDirectory = process.platform === 'linux' ? `@first-app-${crypto.randomUUID()}` : join(app, '.tendriller', 'qualification-sockets');
  if (!socketDirectory.startsWith('@')) await mkdir(socketDirectory, { mode: 0o700 });
  let program: WorkspaceProgramHandle | undefined;
  let peer: ReturnType<typeof connectQualificationPeer> | undefined;
  let journalProfile: WorkspaceProfile | undefined;
  let lateProfile: WorkspaceProfile | undefined;
  let failure: unknown;
  const start = (): WorkspaceProgramHandle => startWorkspaceProgram({ app, preload, cli, socketDirectory, events });
  const running = (id: string) => (value: WorkspaceEvent): boolean => value.page === id && value.state === 'running';
  const tendrilJson = async (args: string[]): Promise<unknown> => tendril(args);
  const command = async (target: string, id: string, text: string): Promise<CommandResponse> => {
    const result = (await tendrilJson(['--page', target, 'command', 'putNote', JSON.stringify({ noteId: id, text }), '--operation', id, '--wait', 'materialized'])) as CommandResponse;
    assert.equal(result.materialized?.outcome, 'accepted');
    return result;
  };
  // Save through the composer, then read the operation where a person finds it: the note's receipt.
  const receiptOf = async (page: Page, text: string): Promise<string | null> => {
    await page.locator('#notes a.ds-item').filter({ hasText: text }).first().click();
    await expect(page.locator('#receipt [data-step="stored"][data-done="true"]')).toBeVisible({ timeout: 30000 });
    const id = await page.locator('#receipt').getAttribute('data-operation-id');
    await page.keyboard.press('Escape');
    return id;
  };
  const save = async (page: Page, text: string): Promise<string | null> => {
    if (await page.locator('#new').isVisible()) await page.locator('#new').click();
    await page.locator('#note').fill(text);
    await page.locator('#submit').click();
    await expect(page.locator('#note')).toHaveValue('');
    await expect(page.locator('#notes')).toContainText(text);
    return receiptOf(page, text);
  };
  const opened = async (item: PageDescriptor, width = 390): Promise<WorkspaceProfile> => {
    const value = await profile({ width, height: 844 });
    await value.page.goto(item.page_url);
    await expect(value.page.locator('#public-key')).toHaveValue(/^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/, { timeout: 60000 });
    await expect(value.page.locator('#submit')).toBeEnabled({ timeout: 60000 });
    return value;
  };
  const agentId = principalOfSubject(deviceSubjectOf(publicKey));
  try {
    checkpoint('optional workspace: ONE native hub; the browser-created page admits the agent from its signed grant');
    // Other browser data links would invalidate single-link network evidence.
    await second.context.close();
    program = start();
    await program.waitFor(value => value.hub === 'connected', 'one authenticated control hub');
    const primaryOpened = await program.waitFor(running(primary.id), 'primary page opened while awaiting admission');
    assert.equal(primaryOpened.publicKey, publicKey);
    // The owner's online browser verifies the host attestation for the granted agent and signs its admission.
    await admittedAgent(program, primary.id, 'browser-first page');
    // The grant's attestation exists from page creation, so the open browser may admit the agent before it
    // runs; the signed member list (not an ephemeral notice) is the evidence.
    await expect(first.page.locator('#devices .admission-members')).toContainText(`agent · key ${agentId.slice(0, 8)}…${agentId.slice(-4)}`, { timeout: 30000 });
    // The agent-first journal page opened with its own creator keys.
    await admittedAgent(program, journal.id, 'agent-first page');
    peer = connectQualificationPeer(qualificationSocketPath(socketDirectory, slug));
    const browserKey = await first.page.locator('#public-key').inputValue();
    await peer.request('configure', { browserDeviceId: browserKey });
    await peer.request('setup-ready');
    // The page's data path is its log service: the agent syncs with it (no browser-to-agent link)
    report.agent_log_sync = await peer.request('sync-wait');
    assert.equal(((await tendrilJson(['--page', slug, 'self'])) as SelfResponse).identity.publicKey, publicKey);
    const firstCommand = await command(slug, 'workspace-native-exact', 'Optional native workspace author');
    const retry = await command(slug, 'workspace-native-exact', 'Optional native workspace author');
    assert.equal(retry.opId, firstCommand.opId);
    assert.equal(retry.authorTimestampMs, firstCommand.authorTimestampMs);
    try { await expect(first.page.locator('#notes')).toContainText('Optional native workspace author', { timeout: 30000 }); }
    catch (cause) {
      // Where the agent's note stopped: still in the agent's outbox, settled but unread by the browser, or not shown
      const [agent, settled, devices] = await Promise.all([
        peer.request('diagnostics', {}, 5000).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) })) as Promise<Record<string, unknown>>,
        peer.request('settled', { factId: firstCommand.opId }, 5000).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) })),
        first.page.locator('#devices').textContent({ timeout: 2000 }).catch((error: unknown) => String(error)),
      ]);
      report.workspace_native_note = {
        opId: firstCommand.opId,
        agentStatus: agent.status,
        agentSync: agent.sync,
        agentStatusLog: Array.isArray(agent.statusLog) ? agent.statusLog.slice(-12) : undefined,
        settled,
        browserDevices: devices?.slice?.(0, 2000),
      };
      throw cause;
    }
    passed('one hub, agent admitted automatically from its signed grant, exact native retries keep proposal/time and browser convergence through the page log');

    checkpoint('optional workspace: agent-first page; the owner browser is admitted by the running agent');
    journalProfile = await opened(journal);
    await save(journalProfile.page, 'Journal browser operation');
    // The signed membership names the agent as the page creator; the browser joined without any copied artifact.
    await expect(journalProfile.page.locator('#devices .admission-members')).toContainText(`agent · created this page · key ${agentId.slice(0, 8)}…${agentId.slice(-4)}`, { timeout: 30000 });
    await expect(journalProfile.page.locator('#devices .admission-members')).toContainText('this device');
    assert.equal(((await tendrilJson(['--page', 'journal', 'self'])) as SelfResponse).identity.publicKey, publicKey);
    assert.notEqual(
      ((await tendrilJson(['--page', slug, 'self'])) as SelfResponse).applicationId,
      ((await tendrilJson(['--page', 'journal', 'self'])) as SelfResponse).applicationId,
    );
    await expect.poll(async () => ((await tendrilJson(['--page', 'journal', 'query', 'notes', 'null'])) as QueryResponse).value.map(row => row.text), { timeout: 30000 }).toContain('Journal browser operation');
    await command('journal', 'journal-native-exact', 'Journal native operation');
    await expect(journalProfile.page.locator('#notes')).toContainText('Journal native operation');
    assert.equal(((await tendrilJson(['--page', slug, 'query', 'notes', 'null'])) as QueryResponse).value.some(row => row.text.includes('Journal ')), false);
    await journalProfile.context.close();
    journalProfile = undefined;

    checkpoint('optional workspace: a page created and initialized while the agent runs opens without restart');
    const late = await setup(['new', 'late', '--template', 'notes', '--name', 'Created while agent runs', '--agent-handle', 'first-app-late']);
    await setup(['init', 'late']);
    await setup(['deploy', 'late']);
    await admittedAgent(program, late.id, 'late agent-first page');
    lateProfile = await opened(late);
    await save(lateProfile.page, 'Late browser operation');
    await command('late', 'late-native-exact', 'Late native operation');
    await expect(lateProfile.page.locator('#notes')).toContainText('Late native operation');
    await lateProfile.context.close();
    lateProfile = undefined;
    passed('second and late pages retain independent histories and keys under the same running agent and signer');

    checkpoint('optional workspace: stop hub, author browser offline, restart same devices');
    assert.deepEqual(await program.stop(), { code: 0, signal: null });
    program = undefined;
    const offline = await save(first.page, 'Stored with optional agent stopped');
    const originalOffline = await first.page.evaluate(async id => {
      const backend = window.tendril.application.backend as { operations: { get(id: string | null): Promise<{ inspect(): Promise<{ stored: boolean; author: string; opId: string; authorTimestampMs: number; finalized: boolean }> } | null> } };
      const operation = await backend.operations.get(id);
      if (!operation) throw Error('Original offline operation is missing');
      return operation.inspect();
    }, offline);
    assert.equal(originalOffline.stored, true);
    assert.equal(originalOffline.author, browserKey);
    await first.page.reload();
    await expect(first.page.locator('#public-key')).toHaveValue(browserKey, { timeout: 60000 });
    await expect(first.page.locator('#notes')).toContainText('Stored with optional agent stopped');
    assert.equal(await receiptOf(first.page, 'Stored with optional agent stopped'), offline);
    await first.page.locator('#note').fill('Draft survives optional agent restart');
    await first.page.goto('about:blank');
    program = start();
    await program.waitFor(value => value.hub === 'connected', 'hub reconnect');
    await program.waitFor(running(primary.id), 'same retained primary device');
    assert.equal(((await tendrilJson(['--page', slug, 'self'])) as SelfResponse).identity.publicKey, publicKey);
    await command(slug, 'native-browser-closed', 'Native work while browser closed');
    await first.page.goto(primary.page_url);
    await expect(first.page.locator('#public-key')).toHaveValue(browserKey, { timeout: 60000 });
    await expect(first.page.locator('#note')).toHaveValue('Draft survives optional agent restart');
    await peer.request('configure', { browserDeviceId: browserKey });
    await expect(first.page.locator('#notes')).toContainText('Native work while browser closed', { timeout: 60000 });
    await expect.poll(async () => ((await tendrilJson(['--page', slug, 'query', 'notes', 'null'])) as QueryResponse).value.some(row => row.text === 'Stored with optional agent stopped'), { timeout: 60000 }).toBe(true);
    // The agent holds the browser's exact signed write (its fact, author and author time), not a copy
    let importedOffline: { factId: string; authorHex: string; authorTimeMs: number | string } | null = null;
    await expect.poll(async () => {
      importedOffline = (await peer!.request('settled', { factId: originalOffline.opId })) as typeof importedOffline;
      return Boolean(importedOffline);
    }, { timeout: 30000 }).toBe(true);
    assert.ok(importedOffline, 'The native replica must hold the exact browser-authored write in the settled history');
    const settledOffline = importedOffline as { factId: string; authorHex: string; authorTimeMs: number | string };
    assert.equal(settledOffline.factId, originalOffline.opId);
    assert.equal(settledOffline.authorHex, browserKey);
    assert.equal(String(settledOffline.authorTimeMs), String(originalOffline.authorTimestampMs));
    // The page's log service settled the original write: the authoring browser sees it final
    await expect.poll(async () => first.page.evaluate(async ({ id, opId, authorTimestampMs }) => {
      const backend = window.tendril.application.backend as { operations: { get(id: string | null): Promise<{ inspect(): Promise<{ opId: string; authorTimestampMs: number; finalized: boolean }> } | null> } };
      const operation = await backend.operations.get(id);
      if (!operation) throw Error('Original browser operation disappeared');
      const inspection = await operation.inspect();
      if (inspection.opId !== opId || inspection.authorTimestampMs !== authorTimestampMs) throw Error('Original signed intent changed');
      return inspection.finalized;
    }, { id: offline, opId: originalOffline.opId, authorTimestampMs: originalOffline.authorTimestampMs }), { timeout: FIRST_APP_SETTLE_WAIT_MS }).toBe(true);
    passed('native program/hub shutdown is clean, saved local work and draft survive, automatic peer convergence needs no replacement intent');

    if (network) {
      checkpoint('optional network lab: real packet faults, hidden/frozen lifecycle and signed work');
      const { qualifyFirstAppNetwork } = await import('../test/e2e/network-qualification/first-app.ts');
      const { NETWORK_PROFILES } = await import('../test/e2e/network-qualification/scenarios.ts');
      const profiles: unknown[] = [];
      report.network_qualification = { profiles, success: false };
      for (const selected of network === 'suite' ? NETWORK_PROFILES : [network]) {
        try {
          profiles.push(await qualifyFirstAppNetwork({ page: first.page, peer, expect, transportCounters, evidencePng: EVIDENCE_PNG, browserDevice: browserKey, sha256, profile: selected === true ? undefined : selected }));
        } catch (error) {
          const networkReport = (error as { networkReport?: unknown } | null)?.networkReport;
          if (networkReport) profiles.push(networkReport);
          throw error;
        }
      }
      report.network_qualification = { profiles, success: true };
    }
    if (feedback) {
      report.media_qualification = await qualifyFirstAppMedia({
        page: first.page,
        peer: peer as unknown as Parameters<typeof qualifyFirstAppMedia>[0]['peer'],
        expect: expect as unknown as Parameters<typeof qualifyFirstAppMedia>[0]['expect'],
        evidencePng: EVIDENCE_PNG,
        publicKey: browserKey,
        sha256,
      });
      checkpoint('optional feedback: resident signed publication, authentic freshness rejects, live durable continuity');
      report.publication_qualification = await qualifyFirstAppPublication({ page: first.page, pageUrl: primary.page_url, peer, expect, workspace: app, slug, pageDirectory: join(app, 'pages', slug, 'dist'), preload, cli, node });
      report.signal_qualification = await qualifyFirstAppSignals({
        page: first.page,
        peer: peer as unknown as Parameters<typeof qualifyFirstAppSignals>[0]['peer'],
        expect,
        agentKey: agentId,
      });
    }
    report.optional_workspace = { passed: true, sharedSigner: publicKey, pages: [primary.id, journal.id], latePageOpenedWithoutRestart: true, browserSavedWithProgramStopped: offline, exactRetryProposal: firstCommand.opId, events };
    report.native_checks = 'passed';
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const results = await Promise.allSettled([journalProfile?.context.close(), lateProfile?.context.close(), program?.stop()]);
    const errors = results.filter((value): value is PromiseRejectedResult => value.status === 'rejected').map(value => value.reason);
    const stopped = results[2];
    if (stopped.status === 'fulfilled' && stopped.value) {
      report.optional_workspace_shutdown = stopped.value;
      if (stopped.value.code !== 0 || stopped.value.signal !== null) errors.push(Error('Optional native workspace did not shut down cleanly'));
    }
    if (errors.length) {
      throw new AggregateError(failure ? [failure, ...errors] : errors, 'Optional workspace cleanup failed', { cause: failure ?? errors[0] });
    }
  }
}
