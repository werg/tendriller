import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Expect, Page } from '@playwright/test';
import { createFaults } from './faults.ts';
import { createBrowserNetworkControls } from './browser-controls.ts';
import { runNetworkScenario, type NetworkAdapter, type NetworkReport } from './scenarios.ts';
import { activityTimeline, counterDelta, waitForHostQuiet, requestsInSegment, type Counters, type HostCounters } from './evidence.ts';
import { progressWriter } from './idle-progress.ts';

// A page's data path is its log service: the browser and the native agent each sync with it,
// and live signals (requests, photo analysis) are relayed by it. Each profile faults the
// browser's way to the service; the work afterwards proves both devices converged through it.

interface PeerReply {
  value?: unknown;
  outcome?: unknown;
  programId?: unknown;
  calls?: number;
  finalized?: boolean;
  source?: { sha256?: string };
  after?: { ready: boolean };
  [key: string]: unknown;
}

interface PeerClient {
  request: (method: string, args?: Record<string, unknown>, timeoutMs?: number) => Promise<PeerReply>;
}

interface NoteRow {
  operationId: string;
  text: string;
  author: string;
}

interface AppRequestsWindow extends Window {
  appRequests: {
    request: (name: string, payload: Record<string, unknown>, options?: { timeoutMs?: number }) => Promise<{ rows: unknown[] }>;
  };
}

export interface QualifyFirstAppNetworkOptions {
  page: Page;
  peer: PeerClient;
  expect: Expect;
  transportCounters: () => Promise<HostCounters>;
  evidencePng: Buffer;
  browserDevice: string;
  sha256: (bytes: Uint8Array) => string;
  profile?: string;
  faults?: ReturnType<typeof createFaults>;
}

// `receipt` is the note's receipt as the page renders it (#receipt data attributes): its own
// operation, stored locally and accepted. Finality is not awaited: it comes minutes later, when
// the page log's signer anchors the note, and no page flow waits for it.
export function currentOperationApplied(
  priorOperation: string,
  operationId: string,
  receipt: Record<string, string | undefined> | null | undefined,
): boolean {
  return typeof operationId === 'string' && operationId.length > 0 && operationId !== priorOperation &&
    receipt?.operationId === operationId && receipt.stored === 'true' && receipt.outcome === 'accepted';
}

/** Read a note's receipt where a person finds it: open the note, read, close. */
export async function readNoteReceipt(page: Page, expect: Expect, text: string): Promise<Record<string, string | undefined>> {
  await page.locator('#notes a.ds-item').filter({ hasText: text }).first().click();
  const receipt = page.locator('#receipt');
  await expect(receipt.locator('[data-step="stored"][data-done="true"]')).toBeVisible({ timeout: 30_000 });
  const value = await receipt.evaluate(node => ({ ...(node as HTMLElement).dataset }));
  await page.keyboard.press('Escape');
  return value;
}

/**
 * Save a note through the composer. Returns the write as the program and every reader see it
 * (`tx.operationId`, the receipt and the agent's rows: the signed fact's intent id), checked to
 * name the fact the form's own operation id stored, and the one saved before it on this page.
 */
const lastSaved = new WeakMap<Page, string>();
async function saveNote(page: Page, expect: Expect, text: string): Promise<{ priorOperation: string; operationId: string; factId: string }> {
  const priorIntent = await page.locator('#form').getAttribute('data-last-operation') ?? '';
  if (await page.locator('#new').isVisible()) await page.locator('#new').click();
  await page.locator('#note').fill(text);
  await page.locator('#submit').click();
  await expect.poll(async () => await page.locator('#form').getAttribute('data-last-operation') ?? '', { timeout: 30_000 }).not.toBe(priorIntent);
  const intent = await page.locator('#form').getAttribute('data-last-operation');
  assert.ok(intent);
  await expect(page.locator('#notes')).toContainText(text, { timeout: 30_000 });
  const factOf = (id: string) => id ? page.evaluate(async id => (await (await window.tendril.application.backend.operations.get(id))?.inspect())?.opId ?? '', id) : Promise.resolve('');
  const factId = await factOf(intent);
  assert.match(factId, /^[0-9a-f]{64}$/u, 'The saved intent names its signed fact');
  const { operationId } = await readNoteReceipt(page, expect, text);
  assert.ok(operationId);
  assert.equal(await factOf(operationId), factId, 'The receipt names the saved write');
  const priorOperation = priorIntent ? lastSaved.get(page) ?? '' : '';
  lastSaved.set(page, operationId);
  return { priorOperation, operationId, factId };
}

export async function qualifyFirstAppNetwork({
  page,
  peer,
  expect,
  transportCounters,
  evidencePng,
  browserDevice,
  sha256,
  profile,
  faults = createFaults(),
}: QualifyFirstAppNetworkOptions) {
  const browser = await createBrowserNetworkControls(page);
  const timeline = activityTimeline();
  let cleaned = false;
  let retained: { operationId: string; text: string; rows: NoteRow[] } | undefined;
  let offlineNote: { text: string; operationId: string } | undefined;
  let reopenProof: Record<string, unknown> | undefined;
  let backgroundProof: Record<string, unknown> | undefined;
  let hostTraffic: { observedAt: number; httpRequests: number; requestActivity?: HostCounters['requestActivity'] } | undefined;
  let setupReadiness: { after?: { ready: boolean } } | undefined;
  let settleQuiet: Awaited<ReturnType<typeof waitForHostQuiet>> | undefined;
  const syncWaits: Array<Record<string, unknown>> = [];
  /** The agent's last write in the scenario so far. */
  let lastOperation: string | undefined;
  const nativeRows = async (): Promise<NoteRow[]> => (await peer.request('query')).value as NoteRow[];
  const adapter: NetworkAdapter = {
    faults,
    ...browser,
    async snapshot({ signal }): Promise<Counters> {
      signal.throwIfAborted();
      const host = await transportCounters();
      // Reuse the required counter read: never add traffic or idle probes.
      hostTraffic = { observedAt: Date.now(), httpRequests: host.httpRequests, requestActivity: host.requestActivity };
      return { instance: host.instance, hostRequests: host.httpRequests };
    },
    /** Both devices sync with the log service again: the agent says so, and a native write reaches the browser. */
    async waitForSynced({ signal }) {
      signal.throwIfAborted();
      const started = performance.now();
      const evidence: Record<string, unknown> = { started: new Date().toISOString() };
      if (syncWaits.length < 16) syncWaits.push(evidence);
      evidence.agent = await peer.request('sync-wait', {}, 60_000);
      await expect(page.locator('#connection-status')).toHaveAttribute('data-ready', 'author', { timeout: 60_000 });
      const operationId = randomUUID(), text = `Sync probe ${operationId}`;
      assert.equal((await peer.request('command', { text, operationId })).outcome, 'accepted');
      lastOperation = operationId;
      await expect(page.locator('#notes')).toContainText(text, { timeout: 60_000 });
      evidence.elapsedMs = Math.round(performance.now() - started);
      signal.throwIfAborted();
    },
    async setOffline(value, options) {
      if (value) await faults.blockApplicationNetwork();
      else await faults.restoreUdp();
      await browser.setOffline(value, options);
    },
    /** Offline, the browser still saves (stored and accepted on this device); the agent cannot see it yet. */
    async authorOffline({ signal }) {
      signal.throwIfAborted();
      await page.bringToFront();
      const text = `Offline browser ${randomUUID()}`;
      const { operationId } = await saveNote(page, expect, text);
      const receipt = await readNoteReceipt(page, expect, text);
      assert.equal(receipt.operationId, operationId); assert.equal(receipt.stored, 'true'); assert.equal(receipt.outcome, 'accepted');
      assert.notEqual(receipt.finalized, 'true', 'Nothing can settle a write while the log service is out of reach');
      assert.equal((await nativeRows()).some(row => row.operationId === operationId), false, 'The agent cannot have an offline write');
      offlineNote = { text, operationId };
      signal.throwIfAborted();
    },
    async verifyOfflineWork({ signal }) {
      assert.ok(offlineNote);
      await expect.poll(async () => (await nativeRows()).some(row =>
        row.operationId === offlineNote!.operationId && row.text === offlineNote!.text && row.author === browserDevice), { timeout: 30_000 }).toBe(true);
      await expect.poll(async () => currentOperationApplied('', offlineNote!.operationId, await readNoteReceipt(page, expect, offlineNote!.text)), { timeout: 30_000 }).toBe(true);
      signal.throwIfAborted();
    },
    async background(options) {
      const result = await browser.background({
        ...options,
        onHidden: async ({ signal }) => {
          const started = performance.now();
          const before = await browser.diagnostics(), countersBefore = await adapter.snapshot({ signal });
          const proof: Record<string, unknown> = {
            hiddenBefore: await page.evaluate(() => document.hidden),
            hiddenAfter: null,
            nativeApplied: false,
            signalRows: null,
            navigationsBefore: before.navigations,
            completed: false,
            signalBoundMs: 5000,
            readBoundMs: 15000,
          };
          backgroundProof = proof;
          assert.equal(proof.hiddenBefore, true);
          const operationId = randomUUID(), text = `Hidden native ${operationId}`;
          const signalWork = page.evaluate(async () => {
            if (!document.hidden) throw Error('NETWORK_LAB_NOT_HIDDEN');
            const value = await (window as unknown as AppRequestsWindow).appRequests.request('rows', { count: 2, width: 100 }, { timeoutMs: 5000 });
            return { rows: value.rows.length, hidden: document.hidden };
          }).then(value => {
            Object.assign(proof, { signalRows: value.rows, signalReturnedWhileHidden: value.hidden, signalElapsedMs: performance.now() - started });
            assert.equal(value.rows, 2); assert.equal(value.hidden, true);
          });
          const commandWork = (async () => {
            await peer.request('command', { text, operationId });
            // The native peer applied it. A hidden page may pause re-deriving its views (pauseWhenHidden) and
            // catches up in one step when it is visible again, so its notes are read after the foreground below.
            proof.nativeApplied = true;
          })();
          const results = await Promise.allSettled([signalWork, commandWork]);
          proof.hiddenAfter = await page.evaluate(() => document.hidden);
          const after = await browser.diagnostics(), countersAfter = await adapter.snapshot({ signal });
          Object.assign(proof, {
            navigationsAfter: after.navigations,
            elapsedMs: performance.now() - started,
            hostRequestDelta: counterDelta(countersBefore, countersAfter).hostRequests,
          });
          signal.throwIfAborted();
          assert.equal(proof.hiddenAfter, true);
          assert.equal(after.navigations, before.navigations, 'Hidden application work replaced the document');
          const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
          if (failed) throw failed.reason;
          proof.completed = true;
          proof.hiddenNote = text;
          return proof;
        },
      });
      if (result.hiddenObserved && backgroundProof) {
        assert.equal(await page.evaluate(() => document.hidden), false);
        // The note the agent wrote while the page was hidden is in its notes once the page is visible again
        await expect(page.locator('#notes li').filter({ hasText: String(backgroundProof.hiddenNote) })).toHaveCount(1, { timeout: 15_000 });
        backgroundProof.foregroundDomVerified = true;
      }
      return result;
    },
    async exercise({ signal }) {
      signal.throwIfAborted();
      await page.bringToFront();
      const before = await nativeRows();
      const nativeText = `Network native ${randomUUID()}`;
      const { programId: nativeOperation } = await peer.request('command', { text: nativeText, operationId: randomUUID() });
      await expect(page.locator('#notes li').filter({ hasText: nativeText })).toHaveCount(1, { timeout: 15_000 });
      await expect(page.locator('#connection-status')).toHaveAttribute('data-ready', 'author', { timeout: 30_000 });
      const text = `Network browser ${randomUUID()}`;
      const { priorOperation, operationId } = await saveNote(page, expect, text);
      await expect.poll(async () => currentOperationApplied(priorOperation, operationId, await readNoteReceipt(page, expect, text)), { timeout: 30_000 }).toBe(true);
      await expect.poll(async () => (await nativeRows()).some(row =>
        row.operationId === operationId && row.text === text && row.author === browserDevice), { timeout: 15_000 }).toBe(true);
      const rows = await nativeRows();
      assert.ok(rows.some(row => row.operationId === nativeOperation && row.text === nativeText));
      assert.ok(rows.some(row => row.operationId === operationId && row.text === text && row.author === browserDevice));
      assert.ok(rows.length >= before.length + 2);

      const answer = await page.evaluate(() => (window as unknown as AppRequestsWindow).appRequests.request('rows', { count: 2, width: 100 }).then(value => value.rows.length));
      assert.equal(answer, 2, 'Real signal request/reply did not survive');
      const inferenceBefore = await peer.request('inference-status');
      await page.goto(new URL('#/attach/photo', page.url()).href);
      await page.locator('#media-file').setInputFiles({ name: 'network-evidence.png', mimeType: 'image/png', buffer: evidencePng });
      await page.locator('#media-share').check();
      await page.locator('#media-analyze').click();
      try {
        await expect.poll(async () => (await peer.request('inference-status')).calls, { timeout: 30_000 }).toBe((inferenceBefore.calls ?? 0) + 1);
        await expect(page.locator('#media-suggestion')).toContainText('Suggested fixture observation', { timeout: 30_000 });
      } catch (cause) {
        // Name the stage that stopped: the browser's phase (preparing, staging, sending, awaiting-reply),
        // what the panel shows, and whether the native service saw the request.
        const [mediaStatus, mediaResult, browserPhase, inferenceStatus] = await Promise.all([
          page.locator('#media-status').textContent({ timeout: 1000 }).catch(() => null),
          page.locator('#media-result').textContent({ timeout: 1000 }).catch(() => null),
          page.locator('#media-panel').evaluate(panel => {
            panel.dispatchEvent(new Event('tendril:inference-phase'));
            return (panel as HTMLElement).dataset.inferencePhase ?? null;
          }, undefined, { timeout: 1000 }).catch(() => null),
          peer.request('inference-status', {}, 1000).catch(() => null),
        ]);
        throw new Error(`Photo inference did not complete: ${JSON.stringify({
          expectedCalls: (inferenceBefore.calls ?? 0) + 1, observedCalls: inferenceStatus?.calls,
          browserPhase, mediaStatus, mediaResult,
          nativeAdmittedBefore: inferenceBefore.admitted, nativeAdmittedAfter: inferenceStatus?.admitted,
          nativeActive: inferenceStatus?.active, nativeStopped: inferenceStatus?.stopped,
        })}`, { cause });
      }
      const inferenceAfter = await peer.request('inference-status');
      assert.equal(inferenceAfter.source?.sha256, sha256(evidencePng), 'Encrypted sensor bytes changed');
      assert.deepEqual(await nativeRows(), rows, 'Sensor analysis must not create a domain command');
      await page.locator('#media-cancel').click(); await page.keyboard.press('Escape');
      retained = { operationId, text, rows };
      signal.throwIfAborted();
      return { commandApplied: true, remoteRead: true, operationIdentityPreserved: true, signalDelivered: true, cameraDelivered: true };
    },
    async reloadAndVerify({ signal }) {
      signal.throwIfAborted();
      assert.ok(retained);
      const reopening = performance.now();
      reopenProof = { completed: false, scope: 'reload-to-a-fresh-document-that-syncs-and-signals' };
      try {
        await page.reload();
        await expect(page.locator('#public-key')).toHaveValue(browserDevice, { timeout: 30_000 });
        await expect(page.locator('#notes li')).toHaveCount(retained.rows.length, { timeout: 30_000 });
        assert.equal((await readNoteReceipt(page, expect, retained.text)).operationId, retained.operationId);
        await expect(page.locator('#connection-status')).toHaveAttribute('data-ready', 'author', { timeout: 30_000 });
        const rows = await page.evaluate(() => (window as unknown as AppRequestsWindow).appRequests.request('rows', { count: 2, width: 100 }).then(value => value.rows.length));
        assert.equal(rows, 2);
        Object.assign(reopenProof, { signalRows: rows, completed: true, elapsedMs: performance.now() - reopening });
      } catch (error) { reopenProof.elapsedMs = performance.now() - reopening; throw error; }
      signal.throwIfAborted();
      // Repeat the work after reopening: the retained session is usable, not a DOM cache.
      return adapter.exercise({ signal });
    },
    async settle({ signal }) {
      signal.throwIfAborted();
      await expect(page.locator('#connection-status')).toHaveAttribute('data-ready', 'author', { timeout: 30_000 });
      await peer.request('query');
      // The optional native participant must still hold its local storage and key prerequisites.
      setupReadiness = await peer.request('setup-ready', {}, 60_000);
      assert.equal(setupReadiness?.after?.ready, true);
      // The host signs what the last writes owe as their windows pass, and each open page fetches it:
      // the page is idle once its last write is final.
      assert.ok(lastOperation);
      await expect.poll(async () => (await peer.request('operation', { operationId: lastOperation }))?.finalized, { timeout: 80_000, intervals: [1000] }).toBe(true);
      // Converged includes tail work after the last sync. Wait for the host to go quiet; the
      // requests waited out are kept as evidence.
      settleQuiet = await waitForHostQuiet({ counters: transportCounters, signal });
    },
    // Name what a closed segment counted, from the final snapshot's activity ring (no extra read).
    async requestsBetween(before, after, { startedAt } = {}) {
      return requestsInSegment(before, after, hostTraffic?.requestActivity, startedAt).items;
    },
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      const results = await Promise.allSettled([browser.cleanup(), faults.close()]);
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason);
      if (failures.length) throw new AggregateError(failures, 'NETWORK_LAB_APPLICATION_CLEANUP_FAILED');
    },
  };
  const evidence = (report: Record<string, unknown>) => Object.assign(report, { reopenProof, backgroundProof, syncWaits, hostTraffic, setupReadiness, settleQuiet });
  try {
    await adapter.waitForSynced({ signal: AbortSignal.timeout(60_000) });
    const report = await runNetworkScenario(adapter, {
      profile,
      phaseMs: 120_000,
      idleMs: Number(process.env.NETWORK_LAB_IDLE_MS ?? 15_000),
      timeline,
      onProgress: progressWriter(process.env.NETWORK_LAB_PROGRESS),
    });
    report.sensorScope = 'Immutable PNG fixture carried by real encrypted content/inference signals; deterministic native inference, no physical camera/provider billing qualification.';
    evidence(report);
    assert.equal(report.success, true, 'Requested network profile is unsupported in this browser');
    return report;
  } catch (caught) {
    const error = caught as Error & { networkReport?: NetworkReport };
    if (!error.networkReport) {
      timeline.record('startup', 'failure');
      error.networkReport = {
        version: 1,
        profile,
        success: false,
        scope: 'sealed-first-app-browser-network-emulation',
        timeline: timeline.snapshot(),
      };
    }
    evidence(error.networkReport);
    throw error;
  } finally { await adapter.cleanup(); }
}
