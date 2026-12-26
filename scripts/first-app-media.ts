// Real reviewed-media helper, encrypted content transfer and an explicitly
// injected fixture inference provider. No claim about physical camera/mic,
// native picker dialogs, model quality or real external inference is made.
import assert from 'node:assert/strict';
import type { Expect, Page } from '@playwright/test';

interface MediaNoteRow {
  text: string;
  author: string;
  source: { sha256: string; reference: { id: string } };
}

interface InferenceStatus {
  calls: number;
  source: { contentId: string; sha256: string };
}

interface TestPeerClient {
  request(name: string): Promise<{ value: MediaNoteRow[] } & InferenceStatus>;
}

export interface QualifyFirstAppMediaInput {
  page: Page;
  peer: TestPeerClient;
  expect: Expect;
  evidencePng: Buffer;
  publicKey: string;
  sha256: (bytes: Uint8Array) => string;
}

export interface QualifyFirstAppMediaResult {
  passed: true;
  fixtureProvider: true;
  sourceHash: string;
  operationId: string | null;
  originalProposal: string;
  explicitAnalysisConsent: true;
  analysisAloneDidNotSave: true;
  reviewedSaveExactlyOnce: true;
  cancelRetainedTypedDraft: true;
  voiceConsentBoundary: string;
  recognitionQualified: false;
  physicalInputsQualified: false;
}

export async function qualifyFirstAppMedia({ page, peer, expect, evidencePng, publicKey, sha256 }: QualifyFirstAppMediaInput): Promise<QualifyFirstAppMediaResult> {
  const rows = async (): Promise<MediaNoteRow[]> => (await peer.request('query')).value;
  // The page was just reloaded: wait until it may write, as a person waits for Save
  try { await expect(page.locator('#submit')).toBeEnabled({ timeout: 60000 }); }
  catch (error) { throw Object.assign(Error(`The page never became ready to save: ${await page.locator('#submission-status').textContent().catch(() => '?')}`), { cause: error }); }
  const before = await rows();
  const calls = (await peer.request('inference-status')).calls;
  await page.goto(new URL('#/attach/photo', page.url()).href);
  await expect(page.locator('#media-file')).toBeAttached();
  await page.locator('#media-file').setInputFiles({ name: 'reviewed-fixture.png', mimeType: 'image/png', buffer: evidencePng });
  try { await expect(page.locator('#media-preview')).toBeVisible(); }
  catch (error) { throw Object.assign(Error(`The photo preview did not appear; the panel says: ${await page.locator('#media-result').textContent().catch(() => '?')}; file input disabled: ${await page.locator('#media-file').isDisabled().catch(() => '?')}`), { cause: error }); }
  assert.match(await page.locator('#media-preview').getAttribute('src') ?? '', /^blob:/u);
  assert.equal(await page.locator('#media-share').isChecked(), false);
  await page.locator('#media-analyze').click();
  await expect(page.locator('#media-result')).toContainText('Choose whether to send');
  assert.equal((await peer.request('inference-status')).calls, calls, 'No consent means no provider invocation');
  assert.deepEqual(await rows(), before, 'Selection and a refused analysis cannot create a durable note');
  await page.locator('#media-share').check();
  await page.locator('#media-analyze').click();
  try { await expect(page.locator('#media-suggestion')).toContainText('Suggested fixture observation', { timeout: 30000 }); }
  catch (error) { throw Object.assign(Error(`No suggestion came back; the panel says: ${await page.locator('#media-result').textContent().catch(() => '?')}; inference phase: ${await page.locator('#media-panel').getAttribute('data-inference-phase').catch(() => '?')}; the agent's service: ${JSON.stringify(await peer.request('inference-status').catch((e: unknown) => e instanceof Error ? e.message : String(e)))}`), { cause: error }); }
  const analyzed = await peer.request('inference-status');
  assert.equal(analyzed.calls, calls + 1);
  assert.match(analyzed.source.contentId, /^[a-f0-9]{64}$/u);
  assert.equal(analyzed.source.sha256, sha256(evidencePng));
  assert.deepEqual(await rows(), before, 'Consented inference returns editable evidence, never an automatic domain command');
  await page.locator('#media-use-suggestion').click();
  await page.locator('#media-review').fill('Human-reviewed fixture observation');
  await page.locator('#media-commit').click();
  await expect(page.locator('#media-result')).toContainText('Saved.', { timeout: 30000 });
  // The saved photo note carries its operation on its receipt, like any other note.
  const closeDialog = async (): Promise<void> => {
    await page.keyboard.press('Escape');
    await expect(page.locator('dialog[open]')).toHaveCount(0);
  };
  await closeDialog();
  await page.locator('#notes a.ds-item').filter({ hasText: 'Human-reviewed fixture observation' }).first().click();
  await expect(page.locator('#receipt [data-step="stored"][data-done="true"]')).toBeVisible({ timeout: 30000 });
  const operationId = await page.locator('#receipt').getAttribute('data-operation-id');
  await closeDialog();
  await page.goto(new URL('#/attach/photo', page.url()).href);
  await expect(page.locator('#media-new')).toBeVisible();
  await expect.poll(async () => (await rows()).filter(row => row.text === 'Human-reviewed fixture observation').length, { timeout: 30000 }).toBe(1);
  const row = (await rows()).find(item => item.text === 'Human-reviewed fixture observation');
  assert.ok(row);
  assert.equal(row.author, publicKey);
  assert.equal(row.source.sha256, sha256(evidencePng));
  assert.equal(row.source.reference.id, analyzed.source.contentId);
  const exact = await page.evaluate(async (id: string | null) => {
    const win = window as unknown as {
      tendril: {
        application: {
          backend: {
            operations: {
              get(id: string | null): Promise<{ inspect(): Promise<{ opId: string; authorTimestampMs: number }> }>;
              retry(id: string | null): Promise<{ inspect(): Promise<{ opId: string; authorTimestampMs: number }> }>;
            };
          };
        };
      };
    };
    const backend = win.tendril.application.backend;
    const original = await (await backend.operations.get(id)).inspect();
    const retry = await (await backend.operations.retry(id)).inspect();
    return { original, retry };
  }, operationId);
  assert.equal(exact.retry.opId, exact.original.opId);
  assert.equal(exact.retry.authorTimestampMs, exact.original.authorTimestampMs);
  assert.equal((await rows()).filter(item => item.text === 'Human-reviewed fixture observation').length, 1);
  await page.locator('#media-new').click();
  assert.equal(await page.locator('#media-share').isChecked(), false, 'A new candidate requires fresh sharing consent');
  await page.locator('#media-file').setInputFiles({ name: 'cancelled-fixture.png', mimeType: 'image/png', buffer: evidencePng });
  await page.locator('#media-cancel').click();
  await expect(page.locator('#media-preview')).toBeHidden();
  assert.equal((await peer.request('inference-status')).calls, calls + 1);
  assert.equal((await rows()).length, before.length + 1, 'Discard/cancel does not dispatch another semantic operation');

  // Deliberate trusted controls exercise consent before any microphone/model
  // acquisition. Missing capability stays an explicit typed-editor fallback.
  const draft = 'Typed editor remains usable after cancelled voice preparation';
  await closeDialog();
  if (await page.locator('#new').isVisible()) await page.locator('#new').click();
  await page.locator('#note').fill(draft);
  await page.goto(new URL('#/attach/voice', page.url()).href);
  const prepare = page.locator('#voice-prepare');
  let consentBoundary = 'capability-unavailable';
  if (await prepare.isVisible() && await prepare.isEnabled()) {
    assert.equal(await page.locator('#voice-consent').isChecked(), false);
    const acquired: string[] = [];
    const observe = (request: { url(): string }): void => {
      if (/\.(?:wasm|bin|gguf)(?:$|\?)/u.test(request.url())) acquired.push(request.url());
    };
    page.on('request', observe);
    try {
      await prepare.click();
      await expect(page.locator('#voice-status')).toContainText('Ready when you are.', { timeout: 15000 });
      assert.equal(acquired.length, 0, 'Refused voice consent cannot acquire a model or microphone engine');
    } finally {
      page.off('request', observe);
    }
    consentBoundary = 'explicit-consent-required';
    await page.locator('#voice-cancel').click();
  }
  await closeDialog();
  await expect(page.locator('#note')).toHaveValue(draft);
  await expect(page.locator('#submit')).toBeEnabled();
  assert.equal((await rows()).length, before.length + 1, 'Voice preparation/cancel never silently saves a draft');
  return {
    passed: true,
    fixtureProvider: true,
    sourceHash: row.source.sha256,
    operationId,
    originalProposal: exact.original.opId,
    explicitAnalysisConsent: true,
    analysisAloneDidNotSave: true,
    reviewedSaveExactlyOnce: true,
    cancelRetainedTypedDraft: true,
    voiceConsentBoundary: consentBoundary,
    recognitionQualified: false,
    physicalInputsQualified: false,
  };
}
