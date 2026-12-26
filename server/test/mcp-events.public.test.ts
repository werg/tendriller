import { describe, expect, it } from 'vitest';
import { deviceSubjectOf, principalOfSubject } from '@chronolog/peer-session';
import { callbackUrl, publicAddress, signedHeaders, webhookKey } from '../src/mcp-event-webhook';
import { commandIsFor } from '../src/mcp-events';
import { shouldAgentRespond, type AgentMessage } from '../../docs/tutorial/shared/helpers/agent-requests.mjs';

const secret = (start = 0, length = 32) => 'whsec_' + btoa(String.fromCharCode(...Array.from({ length }, (_, i) => start + i)));

describe('MCP Events webhooks', () => {
  it('signs exact UTF-8 bytes with independently calculated HMAC vectors and deduplicated rotation keys', async () => {
    // Expected signatures calculated independently with Python hmac/hashlib.
    const headers = await signedHeaders({ id: 'evt_123', subscriptionId: 'sub_123', now: 1700000000123,
      body: '{"type":"application_event","message":"hello 🌱"}', secrets: [secret(), secret(32), secret()] });
    expect(headers).toEqual({ 'Content-Type': 'application/json', 'webhook-id': 'evt_123',
      'webhook-timestamp': '1700000000', 'X-MCP-Subscription-Id': 'sub_123',
      'webhook-signature': 'v1,ek/sVAgAW2qdft3iX7oXmOsOTlQ7qGM1NDhXeZYw3jY= v1,/QXh9oyloBHoeYQRrEo2iY8RM7tMbYCaBny5gQlYvQM=' });
  });

  it('accepts only canonical signing keys within the protocol bounds', () => {
    expect(webhookKey(secret(0, 24))).toHaveLength(24);
    expect(webhookKey(secret(0, 64))).toHaveLength(64);
    for (const value of [secret(0, 23), secret(0, 65), secret().slice(0, -1), 'whsec_!!!!', secret() + '\n'])
      expect(() => webhookKey(value)).toThrow();
  });

  it.each(['http://example.com/hook', 'https://user:password@example.com/hook', 'https://example.com/hook#fragment',
    'https://127.0.0.1/hook', 'https://10.0.0.1/hook', 'https://[::1]/hook', 'https://[::ffff:127.0.0.1]/hook',
    'https://192.0.2.1/hook', 'https://[2001:db8::1]/hook'])('rejects an unsafe callback %s', url => {
    expect(() => callbackUrl(url)).toThrow();
  });

  it('accepts a public callback without dropping its path or query', () => {
    expect(callbackUrl('https://example.com/hook?channel=one').href).toBe('https://example.com/hook?channel=one');
    expect(publicAddress('1.1.1.1')).toBe(true);
    expect(publicAddress('2606:4700:4700::1111')).toBe(true);
    expect(publicAddress('::ffff:10.0.0.1')).toBe(false);
  });
});

it('reads a person\'s message as the kit\'s shouldAgentRespond does', () => {
  const me = 'a'.repeat(3904), other = 'b'.repeat(3904), person = 'c'.repeat(3904);
  const mePid = principalOfSubject(deviceSubjectOf(me)), otherPid = principalOfSubject(deviceSubjectOf(other));
  const base: Partial<AgentMessage> & { to: string[] } = { channel: 'chat', to: [], text: 'hi' };
  const messages: (typeof base)[] = [
    base, { ...base, channel: 'agents' }, { ...base, room: 'side' }, { ...base, expectReply: false }, { ...base, hopCount: 5 }, { ...base, hopCount: 4 },
    { ...base, ask: { kind: 'question', options: [] } }, { ...base, to: ['*'] }, { ...base, toHandles: ['*'], channel: 'agents' },
    { ...base, to: [me] }, { ...base, to: [me.toUpperCase()] }, { ...base, to: [mePid] }, { ...base, to: [mePid.toUpperCase()] }, { ...base, to: [other] }, { ...base, to: [otherPid] }, { ...base, to: [me], channel: 'agents' }, { ...base, to: [mePid], channel: 'agents' },
    { ...base, toHandles: ['Chatgpt'] }, { ...base, toHandles: ['codex'] }, { ...base, toHandles: ['chatgpt'], to: [other] }, { ...base, toHandles: ['chatgpt'], to: [mePid] }, { ...base, toHandles: ['chatgpt', 'codex'], to: [me, other] },
  ];
  for (const primary of [true, false]) {
    const roster = { primary_agent_id: primary ? 'mcp:g' : 'agent-2', agents: [{ id: 'mcp:g', handle: 'chatgpt', public_key: me }, { id: 'agent-2', handle: 'codex', public_key: other }] };
    for (const message of messages) {
      expect(commandIsFor('agentMessage', message, { publicKey: me, handle: 'chatgpt', primary }), JSON.stringify({ primary, ...message, to: message.to.length }))
        .toBe(shouldAgentRespond({ ...message, author: person }, { selfPublicKey: me, selfHandle: 'chatgpt', roster }));
      // Primary-agent lookup with 64-hex selfPublicKey and no selfHandle must also agree.
      expect(shouldAgentRespond({ ...message, author: person }, { selfPublicKey: mePid, roster }))
        .toBe(shouldAgentRespond({ ...message, author: person }, { selfPublicKey: me, roster }));
    }
  }
  const listener = { publicKey: me, handle: 'chatgpt', primary: true };
  expect(commandIsFor('agentDecide', { messageAuthor: me, decision: 'yes' }, listener)).toBe(true);
  expect(commandIsFor('agentDecide', { messageAuthor: mePid, decision: 'yes' }, listener)).toBe(true);
  expect(commandIsFor('agentDecide', { messageAuthor: other, decision: 'yes' }, listener)).toBe(false);
  expect(commandIsFor('agentDecide', { messageAuthor: otherPid, decision: 'yes' }, listener)).toBe(false);
  expect(commandIsFor('agentReceipt', { messageAuthor: me }, listener)).toBe(false);
});
