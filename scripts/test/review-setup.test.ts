import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { registerAgentThroughMcp, publicReviewConfiguration } from '../../plugin/review-setup.ts';
import { cleanupFixturePage, readFixtureHandle } from '../review/fixture.ts';
import { tempDir } from './helpers/temp-dir.ts';
import { fake } from './helpers/fake.ts';

const service = 'https://selected.example';
const agent = { id: 'ag_' + 'a'.repeat(26) };
const other = 'f'.repeat(64);
const listed = (id: string, applicationId: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: 'Review checklist',
  page_url: `https://${id}.pages.example/`,
  api: `${service}/api/agent/pages/${id}`,
  application: { id: applicationId },
  scopes: [],
  ...extra,
});

test('the linked-account registration request is a plain bearer JSON-RPC call and a refusal exposes nothing private', async () => {
  const requests: { url: string | URL | Request; init: RequestInit | undefined }[] = [];
  const fetchFn: typeof fetch = async (url, init) => {
    requests.push({ url, init });
    return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: { exitCode: 0, stdout: JSON.stringify({ token: 'ta_' + 'a'.repeat(32), agent: { id: agent.id } }) } } });
  };
  const result = await registerAgentThroughMcp(service, 'PRIVATE_OAUTH', 'tendril account agent review-fixture', { fetch: fetchFn });
  assert.ok('agent' in result);
  assert.equal((result.agent as { id: string }).id, agent.id);
  assert.equal(requests[0].url, service + '/mcp');
  assert.equal((requests[0].init?.headers as Record<string, string>).Authorization, 'Bearer PRIVATE_OAUTH');
  assert.equal(requests[0].init?.redirect, 'error');
  assert.deepEqual(
    JSON.parse(String(requests[0].init?.body)).params,
    { name: 'manage', arguments: { command: 'tendril account agent review-fixture' } },
  );
  for (const refused of [
    Response.json({ error: { code: -32000 } }),
    Response.json({ result: { isError: true } }),
    new Response('nope', { status: 403 }),
  ]) {
    await assert.rejects(
      registerAgentThroughMcp(service, 'PRIVATE_OAUTH', '', { fetch: async () => refused }),
      (error: Error & { code?: string }) =>
        error.message === 'The linked account refused to register the agent' && !error.message.includes('PRIVATE_OAUTH'),
    );
  }
});

test('cleanup of an uncertain creation deletes only the page with the exact retained application ID', async t => {
  const project = tempDir(t, 'review-uncertain-');
  mkdirSync(join(project, '.tendriller/agent'), { recursive: true });
  const token = 'ta_' + 'a'.repeat(32);
  const applicationId = '12'.repeat(32);
  writeFileSync(join(project, '.tendriller/agent/credential.json'), JSON.stringify({ service, token, publicKey: 'ab'.repeat(1952), agent }));
  writeFileSync(join(project, 'tendriller.json'), JSON.stringify({ schemaVersion: 1, service, pages: {} }));
  mkdirSync(join(project, '.tendriller/page-intents/review'), { recursive: true });
  writeFileSync(join(project, '.tendriller/page-intents/review/intent.json'), JSON.stringify({ schemaVersion: 1, service, agentId: agent.id, applicationId, name: 'Review checklist' }));
  assert.equal(readFixtureHandle(project).intendedApplicationId, applicationId);
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (url, options = {}) => {
    const urlStr = String(url);
    calls.push((options.method ?? 'GET') + ' ' + urlStr);
    if (urlStr.startsWith(service + '/api/agent/pages?') || urlStr === service + '/api/agent/pages') {
      return Response.json({ pages: [listed('cccccccccccc', other), listed('bbbbbbbbbbbb', applicationId)], next_cursor: null });
    }
    return new Response(null, { status: 204 });
  };
  assert.deepEqual(await cleanupFixturePage(fake({ project, origin: service, creationAttempted: true, fetch: fetchFn })), []);
  assert.deepEqual(
    calls.filter(call => call.startsWith('DELETE')),
    ['DELETE ' + service + '/api/agent/pages/bbbbbbbbbbbb', 'DELETE ' + service + '/api/agent'],
  );
});

test('the review release provides the Worker a bare page URL even when setup has an owner link', async () => {
  const { refuseLinkKey } = await import('../../docs/tutorial/shared/helpers/public-links.ts');
  const page = { applicationId: '12'.repeat(32), pageUrl: 'https://page.example/s/example-owner-key/' };
  const config = publicReviewConfiguration(page);
  const { pageApiBase } = await import('../../docs/tutorial/shared/helpers/page-api.ts');
  assert.equal(pageApiBase(config, null), 'https://page.example/');
  assert.deepEqual(config, { applicationId: page.applicationId, page_url: 'https://page.example/' });
  const check = (value: unknown) => refuseLinkKey([{ path: 'configuration.json', bytes: Buffer.from(JSON.stringify(value)) }], page.pageUrl);
  check(config);
  assert.throws(() => check({ ...config, page_url: page.pageUrl }), { code: 'public_owner_link' });
});
