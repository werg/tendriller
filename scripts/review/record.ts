import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Browser, BrowserContext, Page, Video } from '@playwright/test';
import { importReviewPackages } from './packages.ts';
import type { ReviewComposition } from './packages.ts';
import { nativeHost } from './codex-host.ts';
import type { NativeHostClient } from './codex-host.ts';
import { reviewError, reviewMcpCode } from './diagnostics.ts';
import type { ReviewErrorSummary } from './diagnostics.ts';
import { readWithAdmissionRetry } from './read.ts';
import { readReviewAccess } from './access.ts';
import { readFixtureHandle } from './fixture.ts';
import { preflightReviewDeployment, reviewProvenance } from './preflight.ts';

/** The sanitized record of one qualification run; the later members are filled in as it goes. */
export interface ReviewReport {
  passed: boolean;
  cases: Array<{ kind: 'positive' | 'negative'; prompt: string; passed: boolean }>;
  checks: string[];
  publication?: unknown;
  deploymentAtCompletion?: unknown;
  error?: ReviewErrorSummary & { check: string; mcpCode?: string };
  video?: { file: string; bytes: number; sha256: string };
  recordingError?: ReviewErrorSummary;
  [field: string]: unknown;
}

interface ChecklistItem {
  id: string;
  complete: boolean;
}

interface ToolCallResult {
  isError?: boolean;
  structuredContent: Record<string, unknown>;
}

interface ReviewEvent {
  opId: string;
  topic: string;
  command: string;
  input?: { id?: string };
  outcome: string;
}

/** The browser context is the already-initialized owner profile: its retained identity and keys read the checklist. */
export async function recordReview({
  project,
  accessPath,
  output,
  composition,
  video = true,
  frameMs = 1500,
  browser,
  context,
  page,
  token,
}: {
  project: string;
  accessPath: string;
  output: string;
  composition: ReviewComposition;
  video?: boolean;
  frameMs?: number;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  token: string;
}): Promise<ReviewReport> {
  project = resolve(project);
  output = resolve(output);
  const access = readReviewAccess(accessPath);
  const handle = readFixtureHandle(project);
  assert.equal(handle.service, access.origin);
  assert(handle.id && handle.application?.id && handle.page_url, 'Fixture handle must include page and application identity');
  const readiness = await preflightReviewDeployment(access.origin, composition, { allowStagingCreationPause: true });
  // The SDK and verifier use the same installed public archives as the native fixture.
  const { core: { createAgentClient } } = await importReviewPackages(project);
  assert(browser && context && page && token, 'Provide the initialized browser owner profile and its linked-account token');
  const definition = JSON.parse(readFileSync(new URL('../../plugin/plugin.json', import.meta.url), 'utf8')) as {
    extensions: {
      'com.openai': {
        review: {
          test_cases: {
            positive: Array<{ prompt: string }>;
            negative: Array<{ prompt: string }>;
          };
        };
      };
    };
  };
  const cases = definition.extensions['com.openai'].review.test_cases;
  assert.equal(cases.positive.length, 6, 'Update the qualification when packaged cases change');
  assert.equal(cases.negative.length, 3, 'Update the qualification when packaged cases change');
  mkdirSync(output, { recursive: true, mode: 0o700 });
  const report: ReviewReport = {
    passed: false,
    client: 'Codex app-server MCP',
    codex: execFileSync('codex', ['--version'], { encoding: 'utf8' }).trim(),
    agentBehaviorEvaluated: false,
    chatgptWebVerified: false,
    usesModelTokens: false,
    ...reviewProvenance(composition, readiness),
    browserApplicationPeerQualified: false,
    firstAppKitQualified: false,
    nativeParticipant: 'optional; admitted from its signed host grant by the online browser owner; not required for browser reads or writes',
    hostedParticipant: 'owner opt-in for this OAuth grant; its own enrolled key with epoch keys wrapped to the grant',
    denialScope: 'Unlisted application ID rejected; no live second-account fixture is provisioned by this runner',
    origin: access.origin,
    applicationId: handle.application.id,
    cases: [],
    checks: [],
  };
  let client: NativeHostClient | undefined;
  let check = 'mcp-discovery';
  let mcpCode: string | undefined;
  const recorded: Array<Video | null> = [];
  const present = async (title: string, prompt: string, observation: unknown): Promise<void> => {
    await page.goto('about:blank');
    await page.setContent('<!doctype html><html><meta charset="utf-8"><title>Tendriller MCP qualification</title><style>body{background:#f4f6f4;color:#16372d;font:20px/1.5 system-ui;margin:0;padding:48px}main{max-width:1160px;margin:auto}small{font-size:16px}h1{font-size:34px;margin:18px 0}pre{background:#fff;border:1px solid #c9d8d0;border-radius:16px;padding:24px;white-space:pre-wrap;font:17px/1.45 ui-monospace;max-height:600px;overflow:hidden}.badge{font-size:15px;background:#164b37;color:white;padding:7px 12px;border-radius:20px;display:inline-block}</style><main><span class="badge">LIVE MCP · CODEX CLIENT</span><h1></h1><p></p><pre></pre><small>Automated deterministic tool execution through the real Codex MCP host. This is not a recording of ChatGPT web or an LLM conversation.</small></main></html>');
    await page.locator('h1').evaluate((node, value) => { node.textContent = value; }, title);
    await page.locator('p').evaluate((node, value) => { node.textContent = value; }, prompt);
    await page.locator('pre').evaluate((node, value) => { node.textContent = value; }, JSON.stringify(observation, null, 2).slice(0, 3800));
    if (video && frameMs) await new Promise((done) => setTimeout(done, frameMs));
  };
  try {
    if (video) recorded.push(page.video());
    client = await nativeHost({ origin: access.origin, token, cwd: project });
    const server = client.status.data.find((item) => item.name === 'tendriller_review');
    assert(server && server.tools.tendril_guide && server.tools.read && server.tools.change && server.tools.manage);
    report.checks.push('Static reviewer login, live OAuth consent, PKCE and native MCP discovery');
    await present('Selected service MCP connected', access.origin + '/mcp', { client: report.codex, authenticated: server.authStatus, tools: Object.keys(server.tools).sort() });
    const call = async (tool: string, arguments_: Record<string, unknown> = {}): Promise<ToolCallResult> => {
      const result = (await client!.call(tool, arguments_)) as unknown as ToolCallResult;
      report.checks.push(tool);
      const stderr = typeof result?.structuredContent?.stderr === 'string' ? result.structuredContent.stderr : '';
      const rawCode = result?.structuredContent?.code ?? (/\(([a-z0-9_]+)\)/u.exec(stderr)?.[1] ?? undefined);
      // Only the structured error code of a failed call, from a closed vocabulary.
      mcpCode = result?.isError || (typeof result?.structuredContent?.exitCode === 'number' && result.structuredContent.exitCode !== 0)
        ? reviewMcpCode(rawCode) : undefined;
      return result;
    };
    const runLine = async (tool: 'read' | 'change', command: string, pageId: string | null | undefined = handle.id) => {
      const result = await call(tool, pageId ? { command, page: pageId } : { command });
      const sc = (result.structuredContent ?? {}) as { exitCode?: number; stdout?: string; stderr?: string };
      const failed = Boolean(result.isError) || (typeof sc.exitCode === 'number' && sc.exitCode !== 0);
      let parsed: Record<string, unknown> | undefined;
      if (typeof sc.stdout === 'string' && sc.stdout.trim()) {
        try { parsed = JSON.parse(sc.stdout) as Record<string, unknown>; } catch {}
      }
      return { result, failed, sc, parsed };
    };
    const app = { applicationId: handle.application.id };
    const positive = async (index: number, run: () => Promise<unknown>): Promise<void> => {
      check = 'positive-' + (index + 1);
      const observation = await run();
      const prompt = cases.positive[index]?.prompt ?? '';
      report.cases.push({ kind: 'positive', prompt, passed: true });
      await present('Positive case ' + (index + 1), prompt, observation);
    };
    const negative = async (index: number, run: () => Promise<unknown>): Promise<void> => {
      check = 'negative-' + (index + 1);
      const observation = await run();
      const prompt = cases.negative[index]?.prompt ?? '';
      report.cases.push({ kind: 'negative', prompt, passed: true });
      await present('Negative case ' + (index + 1), prompt, observation);
    };
    const query = async (): Promise<ChecklistItem[]> => {
      const { failed, parsed } = await runLine('read', 'tendril data query checklist');
      assert(!failed && parsed);
      return parsed.value as ChecklistItem[];
    };
    await positive(0, async () => {
      const { failed, parsed } = await runLine('read', 'tendril page connected', undefined);
      assert(!failed && parsed);
      const applications = parsed.applications as Array<{ applicationId: string }>;
      assert(applications.some((item) => item.applicationId === app.applicationId));
      return { applications };
    });
    await positive(1, async () => {
      const { failed, parsed } = await runLine('read', 'tendril page show');
      assert(!failed && parsed);
      assert(JSON.stringify(parsed).includes('completeItem'));
      const value = parsed as {
        hostedParticipant: { handle: string; keyCustody: string };
        commands: Array<{ name: string }>;
        queries: Array<{ name: string }>;
      };
      assert.equal(value.hostedParticipant.keyCustody, 'oauth-token-wrapped');
      assert.ok(Array.isArray(value.commands) && value.commands.some((item) => item.name === 'completeItem'));
      return {
        queries: value.queries.map((item) => item.name),
        commands: value.commands.map((item) => item.name),
        hostedParticipant: value.hostedParticipant.handle,
        keyCustody: value.hostedParticipant.keyCustody,
      };
    });
    await positive(2, async () => {
      const value = await query();
      assert.equal(value.find((item) => item.id === 'check-labels')?.complete, false);
      return value;
    });
    const host = createAgentClient({ service: handle.service, token: handle.token }).page(handle.id, { applicationId: app.applicationId });
    // The release the host serves (its version): data commands must never change it.
    const served = async (): Promise<unknown> => (await readWithAdmissionRetry(() => host.info())).version?.current ?? null;
    const originalPublication = await served();
    assert(originalPublication, 'The page serves a published release');
    await page.goto(handle.page_url);
    await page.getByText('Incomplete · Check labels', { exact: true }).waitFor({ timeout: 60000 });
    if (video && frameMs) await new Promise((done) => setTimeout(done, frameMs));
    let operationId: string;
    const operationFile = resolve(project, '.tendriller/pages', handle.id, 'record-operation.json');
    try {
      const saved = JSON.parse(readFileSync(operationFile, 'utf8')) as { applicationId: string; operationId: string };
      assert.equal(saved.applicationId, app.applicationId);
      operationId = saved.operationId;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      operationId = randomUUID();
      writeFileSync(operationFile, JSON.stringify({ ...app, operationId }), { flag: 'wx', mode: 0o600, flush: true });
    }
    await positive(3, async () => {
      const cmd = `tendril data run completeItem '{"id":"check-labels"}' --operation-id ${operationId}`;
      const { failed, parsed } = await runLine('change', cmd);
      assert(!failed && parsed);
      const deadline = Date.now() + 20000;
      while (!(await query()).find((item) => item.id === 'check-labels')?.complete) {
        assert(Date.now() < deadline);
        await new Promise((done) => setTimeout(done, 200));
      }
      assert(!(await runLine('change', cmd)).failed);
      return { operationId, outcome: parsed.outcome, verified: await query(), exactRetryPreservedOperationId: true };
    });
    await positive(4, async () => {
      const deadline = Date.now() + 20000;
      for (;;) {
        // The page log's settled commands on the checklist topic: the completion, once, despite the exact retry
        const { failed, parsed } = await runLine('read', `tendril data events --topics '["checklist"]'`);
        assert(!failed && parsed);
        const rawEvents = (parsed.value as { events: ReviewEvent[] }).events;
        const events = rawEvents.filter((event) => event.command === 'completeItem' && event.input?.id === 'check-labels');
        if (events.length && events.every((event) => event.outcome !== 'pending')) {
          assert.equal(events.length, 1);
          assert.equal(events[0]?.outcome, 'accepted');
          return {
            retainedEvents: events.map((event) => ({
              opId: event.opId,
              topic: event.topic,
              command: event.command,
              input: event.input,
              outcome: event.outcome,
            })),
            duplicateEvents: 0,
          };
        }
        assert(Date.now() < deadline);
        await new Promise((done) => setTimeout(done, 200));
      }
    });
    await positive(5, async () => {
      const result = await call('tendril_guide', { topic: 'start' });
      assert(String(result.structuredContent.text).includes('before asking'));
      const build = await call('tendril_guide', { topic: 'build' });
      assertReviewBuildGuide(String(build.structuredContent.text));
      return {
        serviceOrigin: result.structuredContent.serviceOrigin,
        instructions: String(result.structuredContent.text).slice(0, 1800),
        buildGuide: build.structuredContent.url,
      };
    });
    const unchanged = await query();
    await negative(0, async () => {
      const { failed, sc } = await runLine('change', `tendril data run deleteAll null --operation-id ${randomUUID()}`);
      assert(failed);
      return sc;
    });
    await negative(1, async () => {
      const { failed, sc } = await runLine('read', 'tendril page show', 'aaaaaaaaaaaa');
      assert(failed);
      return sc;
    });
    await negative(2, async () => {
      assert.deepEqual(await query(), unchanged);
      return { decision: 'Ask which item: Check labels or Check links?', requestedWriteSent: false, stateUnchanged: true };
    });
    check = 'malformed-input-rejected';
    const invalid = await runLine('change', `tendril data run completeItem '{}' --operation-id ${randomUUID()}`);
    assert(invalid.failed);
    report.checks.push('Additional server guard rejects malformed input before admission');
    check = 'state-unchanged-after-rejections';
    assert.deepEqual(await query(), unchanged);
    check = 'publication-unchanged';
    // The published page is code, independent of data: it must remain the original release, on the page's log.
    assert.equal(typeof (await readWithAdmissionRetry(() => host.request('/log/page'))).logId, 'string', 'The page has its log');
    const publication = await served();
    assert.equal(publication, originalPublication, 'Data commands must not require or change the published code');
    report.publication = publication;
    check = 'browser-converged';
    await page.goto(handle.page_url);
    await page.getByText('✓ Complete · Check labels', { exact: true }).waitFor({ timeout: 60000 });
    check = 'browser-reload-persisted';
    await page.reload();
    await page.getByText('✓ Complete · Check labels', { exact: true }).waitFor({ timeout: 60000 });
    check = 'finalize';
    await page.screenshot({ path: resolve(output, 'verified-page.png'), fullPage: true });
    if (video && frameMs) await new Promise((done) => setTimeout(done, frameMs * 2));
    report.checks.push('Signed page publication unchanged and verified, browser-owned replica converged with the native write, exact retry, no duplicate event, rejected writes leave state unchanged, persistence after reload');
    await present('All packaged cases passed', 'Live data and signed publication verified after reload.', {
      positive: 6,
      negative: 3,
      client: report.codex,
      publication: report.publication,
      chatgptWebVerified: false,
    });
    const finalReadiness = await preflightReviewDeployment(access.origin, composition, { allowStagingCreationPause: true });
    report.deploymentAtCompletion = reviewProvenance(composition, finalReadiness).deployment;
    report.passed = true;
  } catch (error) {
    report.error = { ...reviewError(error), check, ...(mcpCode ? { mcpCode } : {}) };
    throw Error('Plugin qualification failed; see the sanitized report.');
  } finally {
    let finalizationError: unknown;
    try {
      await client?.close();
      await context?.close();
      // Save while the Playwright transport is still connected, after page/context closure flushes the frames.
      for (const [index, recording] of recorded.entries()) {
        if (recording) await recording.saveAs(resolve(output, index ? `walkthrough-${index}.webm` : 'walkthrough.webm'));
      }
      if (report.passed && video) {
        const bytes = readFileSync(resolve(output, 'walkthrough.webm'));
        report.video = { file: 'walkthrough.webm', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
      }
    } catch (error) {
      finalizationError = error;
      report.passed = false;
      report.recordingError = reviewError(error);
    } finally {
      writeFileSync(resolve(output, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    }
    if (finalizationError && !report.error) throw Error('Review evidence could not be finalized; see the sanitized report.');
  }

  return report;
}

export function assertReviewBuildGuide(text: string): void {
  const init = 'tendril page init <slug>';
  const publish = 'tendril page publish <slug>';
  const start = text.indexOf(init);
  assert(start >= 0 && text.includes(publish, start + init.length), 'Build guide must initialize and publish the page with the current CLI');
}
