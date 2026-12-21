import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import { connectLogService, createLog, createLogIdentity, LogApplicationSession, MemoryBytesStore, QuickJsSandbox } from '@chronolog/peer-session/log-service';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { CLOUD_AGENT_MODEL, parseCloudAgentResult, reserveCloudAgentRequest } from '../src/cloud-agent';
import { applyPlanToAccount } from '../src/billing/entitlements';
import { sha256Hex } from '../src/ids';
import { create, inDO, req } from './helpers';
import { creatorOptions } from '../../contract/log-creator.mjs';

const newId = () => crypto.randomUUID();
const errorCode = async (response: Response) => (await response.json<{ error: { code: string } }>()).error.code;
const completion = (data: unknown) => ({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(data), tool_calls: [] } }] });

describe('@cloud coding', () => {
  it('accepts only a bounded answer and one safe proposed basename', () => {
    const requestId = newId();
    const sample = { answer: 'Review the draft.', file: { name: 'cycle.mjs', content: 'export const n = 1;' } };
    expect(parseCloudAgentResult(completion(sample), requestId)).toEqual({ requestId, model: CLOUD_AGENT_MODEL, ...sample });
    for (const bad of [
      { ...sample, command: 'publish' }, { answer: '✦'.repeat(501) },
      { ...sample, file: { ...sample.file, name: '../cycle.mjs' } },
      { ...sample, file: { ...sample.file, name: 'cycle.mjs\n' } },
      { ...sample, file: { ...sample.file, content: '\n'.repeat(10_000) } },
      { ...sample, file: { ...sample.file, content: '\0' } },
      { ...sample, file: { ...sample.file, name: 'client.sh' } },
    ]) expect(() => parseCloudAgentResult(completion(bad), requestId)).toThrow();
    expect(() => parseCloudAgentResult({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{}] } }] }, requestId)).toThrow();
  });

  it('atomically deduplicates and bounds account and shared page reservations', async () => {
    const db = env.ACCOUNTS;
    const a = newId(), target = newId(), duplicate = newId(), now = Date.now() - 86400000;
    const hash = 'a'.repeat(64);
    const claim = (account: string, page: string, id = newId()) => reserveCloudAgentRequest(db, account, page, id, hash, 8, now);
    const complete = (page: string) => db.prepare("UPDATE cloud_agent_requests SET status='failed' WHERE page_id=? AND status='pending'").bind(page).run();
    expect((await Promise.all(Array.from({ length: 10 }, () => claim(a, target, duplicate)))).filter(Boolean)).toHaveLength(1);
    expect(await claim(a, newId())).toBe(false);
    await complete(target);
    expect(await claim(a, target, duplicate)).toBe(false);
    for (let i = 1; i < 8; i++) {
      const page = newId();
      expect(await claim(a, page)).toBe(true);
      await complete(page);
    }
    expect(await claim(a, newId())).toBe(false);
    // Separate page and service budgets from the account test above.
    await db.prepare("DELETE FROM cloud_agent_requests WHERE account_id=?").bind(a).run();
    const page = newId();
    for (let batch = 0; batch < 8; batch++) {
      expect((await Promise.all(Array.from({ length: 6 }, () => claim(newId(), page)))).filter(Boolean)).toHaveLength(3);
      await complete(page);
    }
    expect(await claim(newId(), page)).toBe(false);
    expect(await claim(newId(), newId())).toBe(false);
  });

  it('requires page authorization, direct address and entitlement, and replays only the requester’s result', { timeout: 55_000 }, async () => {
    const h = await create();
    const base = h.page_url.endsWith('/') ? h.page_url : `${h.page_url}/`;
    const origin = new URL(base).origin;
    const cloud = `${base}_tendril/agents/cloud`;
    const host = connectLogService(`${base}_tendril/log`, { fetch: (input, init) => req(input, init) });
    const owner = createLogIdentity();
    const genesis = await createLog(host, { ...creatorOptions(owner, h.account!),
      domains: [{ domain: 'site', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['notes'] }],
    });
    const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(),
      syncIntervalMs: 0, sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
    const ai = vi.fn(async () => ({response: JSON.stringify({ answer: 'Review this file.', file: { name: 'hello.mjs', content: 'export const welcome = "Hello";' } })}));
    const setEnv = (sponsored = false, trial = false) => inDO(h.id, t => {
      t.env = { ...t.env, AI: { run: ai }, CLOUD_AGENT_PAGE_IDS: h.id,
        CLOUD_AGENT_TRIAL_PAGE_IDS: trial ? h.id : undefined,
        CLOUD_AGENT_SPONSORED_PAGE_IDS: sponsored ? h.id : undefined };
    });
    const send = (body: { requestId: string; text: string }, headers: Record<string, string> = {}) =>
      req(cloud, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, ...headers }, body: JSON.stringify(body) });
    try {
      await app.sync();
      await app.setOpenRole('writer');
      expect(await (await req(cloud)).json()).toMatchObject({ available: false, reason: 'disabled' });
      await setEnv(true);
      expect(await (await req(cloud)).json()).toMatchObject({ available: false, reason: 'premium_required' });
      await setEnv(false, true);
      expect(await (await req(cloud)).json()).toMatchObject({available:true, accountDailyLimit:3, sponsored:true, model:'@cf/qwen/qwen2.5-coder-32b-instruct'});
      expect(await (await req(cloud, { anonymous:true })).json()).toMatchObject({available:false});
      await setEnv();
      expect(await (await req(cloud)).json()).toMatchObject({available:false, reason:'premium_required'});
      await applyPlanToAccount(env, h.account!, 'pro');
      await setEnv();
      expect(await (await req(cloud)).json()).toMatchObject({ available: true, model: CLOUD_AGENT_MODEL, accountDailyLimit: 8, pageDailyLimit: 24 });
      expect((await req(cloud, { anonymous: true })).status).toBe(200);
      expect(await (await req(cloud, { anonymous: true })).json()).toMatchObject({ available: false, reason: 'participant_required' });
      expect(await errorCode(await send({ requestId: newId(), text: 'I mentioned @cloud in a sentence' }))).toBe('invalid_request');
      const input = { requestId: newId(), text: '@cloud Propose a hello module.' };
      expect(await errorCode(await send(input, { Origin: 'https://other.example' }))).toBe('bad_origin');
      expect(ai).not.toHaveBeenCalled();
      const pending = { requestId: newId(), text: '@cloud Please propose the draft.' };
      const digest = await sha256Hex('Please propose the draft.');
      expect(await reserveCloudAgentRequest(env.ACCOUNTS, h.account!, h.id, pending.requestId, digest, 8, Date.now())).toBe(true);
      expect(await errorCode(await send(pending))).toBe('request_pending');
      expect(ai).not.toHaveBeenCalled();
      await env.ACCOUNTS.prepare("UPDATE cloud_agent_requests SET status='failed' WHERE request_id=?").bind(pending.requestId).run();
      const submitted = await send(input);
      expect(submitted.status, await submitted.clone().text()).toBe(200);
      const result = await submitted.json();
      expect(result).toMatchObject({ requestId: input.requestId, model: CLOUD_AGENT_MODEL, file: { name: 'hello.mjs' } });
      expect(await (await send(input)).json()).toEqual(result);
      expect(await (await req(`${cloud}?requestId=${input.requestId}`)).json()).toEqual(result);
      expect(await errorCode(await send({ ...input, text: '@cloud Propose different text.' }))).toBe('request_conflict');
      expect(ai).toHaveBeenCalledTimes(1);
      expect(ai).toHaveBeenCalledWith(CLOUD_AGENT_MODEL, expect.objectContaining({
        messages: [{ role: 'system', content: expect.any(String) }, { role: 'user', content: 'Propose a hello module.' }],
        max_tokens: 1200, stream: false, response_format: { type: 'json_object' },
      }), expect.objectContaining({ signal: expect.any(AbortSignal) }));

      const visitor = newId(), secret = newId();
      const hash = await sha256Hex(secret);
      await env.ACCOUNTS.prepare('INSERT INTO accounts(id,created_at,email) VALUES(?,?,?)').bind(visitor, Date.now(), `${visitor}@example.test`).run();
      await inDO(h.id, t => t.db.run('INSERT INTO page_sessions(hash,account_id,role,expires_at) VALUES(?,?,?,?)', hash, visitor, 'guest', t.now() + 60_000));
      const heads = { Cookie: `__Host-tendril=${secret}`, Origin: origin };
      expect(await (await req(cloud, { headers: heads })).json()).toMatchObject({ available: false, reason: 'premium_required' });
      await setEnv(true);
      expect(await (await req(cloud, { headers: heads })).json()).toMatchObject({ available: true, sponsored: true });
      expect(await errorCode(await req(`${cloud}?requestId=${input.requestId}`, { headers: heads }))).toBe('request_not_found');
      const sponsored = await send({ requestId: newId(), text: '@cloud Propose a second file.' }, heads);
      expect(sponsored.status, await sponsored.clone().text()).toBe(200);
      expect(ai).toHaveBeenCalledTimes(2);
      const failed = { requestId: newId(), text: '@cloud Propose a file that cannot be returned.' };
      ai.mockRejectedValueOnce(new Error('provider connection interrupted'));
      expect(await errorCode(await send(failed))).toBe('provider_failed');
      expect(await errorCode(await send(failed))).toBe('provider_failed');
      expect(ai).toHaveBeenCalledTimes(3);
      await app.setOpenRole('reader');
      expect(await (await req(cloud, { headers: heads })).json()).toMatchObject({ available: false, reason: 'participant_required' });
      await app.setAdmissionMode('approval');
      expect(await (await req(cloud)).json()).toMatchObject({ available: false, reason: 'public_page_required' });
      expect(ai).toHaveBeenCalledTimes(3);
    } finally { await app.close(); }
  });
});
