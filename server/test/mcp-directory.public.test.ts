// What Claude's connector directory asks of `/mcp`
// (https://claude.com/docs/connectors/building/review-criteria), held for every tool the server lists.
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { hostedMcpTools } from '../src/mcp-gateway';
import { notATool, toolListed, toolWithheld } from '../src/mcp-tool-list';
import { route } from '../src/router';

const ISSUER = 'https://tendriller.dev', CLAUDE = 'https://claude.ai/oauth/mcp-oauth-client-metadata', CODE = 'https://claude.ai/oauth/claude-code-client-metadata';
const CHATGPT = 'https://chatgpt.com/oauth/client.json';
type Tool = { name: string; title: string; description: string; annotations: Record<string, unknown>; inputSchema: { properties: Record<string, Record<string, unknown>>; required?: string[] } };
let settings: Env;
beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey) as JsonWebKey;
  settings = { ...env, OAUTH_SIGNING_JWK: JSON.stringify({ ...jwk, kid: 'k', alg: 'RS256' }), OAUTH_CONFIG_JSON: JSON.stringify({ resource: ISSUER + '/mcp',
    clients: [{ id: 'chatgpt', name: 'ChatGPT', redirectUris: ['https://chatgpt.com/cb'], scopes: ['tendrils:list', 'tendrils:create', 'applications:read', 'applications:write'] }] }) };
});
const rpc = async (method: string, params: object = {}) => {
  const response = await route(new Request(ISSUER + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.18.7.7' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), settings);
  expect(response.status).toBe(200);
  return (await response.json() as { result: { tools: Tool[]; [key: string]: unknown } }).result;
};
const listed = async () => (await rpc('tools/list')).tools as Tool[];

describe('the hosted MCP server keeps to the connector directory’s rules', () => {
  it('every tool has a title, a short name and one of the two hints', async () => {
    const tools = await listed();
    expect(tools.map(tool => tool.name).sort()).toEqual(['change', 'manage', 'open_tendriller_inbox', 'read', 'tendril_guide', 'wait_for_messages']);
    for (const tool of tools) {
      expect(tool.name.length, tool.name).toBeLessThanOrEqual(64);
      expect(tool.title, tool.name).toMatch(/^\p{Lu}.{4,}$/u);
      expect(tool.annotations.title, tool.name).toBe(tool.title);
      expect(tool.annotations.readOnlyHint !== tool.annotations.destructiveHint, tool.name).toBe(true);
    }
    expect(new Set(tools.map(tool => tool.title)).size).toBe(tools.length);
    const byName = new Map(tools.map(tool => [tool.name, tool]));
    expect(byName.get('read')?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
    expect(byName.get('change')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false });
  });

  it('a tool is called repeatable only when a retry cannot be a second write', () => {
    const tools = hostedMcpTools as unknown as Tool[], hint = (name: string) => tools.find(tool => tool.name === name)!.annotations.idempotentHint;
    for (const tool of tools) if ('operationId' in tool.inputSchema.properties && !tool.inputSchema.required?.includes('operationId')) expect(tool.annotations.idempotentHint, tool.name).toBe(false);
    for (const name of ['page_fs_write', 'page_vfs_write', 'page_proc_deliver', 'agent_message', 'change', 'manage']) expect(hint(name), name).toBe(false);
    for (const name of ['source_commit', 'call_application_command', 'archive_page', 'page_fs_read']) expect(hint(name), name).toBe(true);
  });

  it('no tool both reads and writes, takes an HTTP method, or reaches another company’s service', async () => {
    const tools = await listed(), names = tools.map(tool => tool.name), allNames = hostedMcpTools.map(tool => tool.name);
    for (const old of ['page_fs', 'page_notebook', 'page_env', 'account_action']) {
      expect(allNames).not.toContain(old);
      expect(names).not.toContain(old);
    }
    for (const external of ['list_external_connections', 'connect_external_provider', 'invoke_external_connection'])
      expect(names).not.toContain(external);
    for (const tool of tools) {
      expect(Object.keys(tool.inputSchema.properties), tool.name).not.toContain('method');
      const ops: string[] = Array.isArray(tool.inputSchema.properties.op?.enum) ? tool.inputSchema.properties.op.enum as string[] : [], reads = ops.filter(op => /^(read|list|search|symbols|status|outputs|inspect|replay)$/u.test(op));
      expect(reads.length === 0 || reads.length === ops.length, `${tool.name}: ${ops}`).toBe(true);
      if (ops.length) expect(tool.annotations.readOnlyHint, tool.name).toBe(reads.length > 0);
    }
  });

  it('the text an assistant reads describes the tools and does not steer it', async () => {
    const { instructions } = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    const steering = /\b(never|always|must|do not|don't) (end|stop|call|use|reply|substitute|answer)\b|end your turn|immediately|call `?report_feedback|antigravity|chatgpt|codex|\bcursor\b(?! )/iu;
    for (const [what, text] of [['instructions', instructions], ...(await listed()).map(tool => [tool.name, tool.description])]) expect(text, String(what)).not.toMatch(steering);
  });

  it('an operation is a command and no tool of its own, and Claude has no command for another company’s service', async () => {
    for (const client of [CLAUDE, CODE, CHATGPT]) {
      expect(hostedMcpTools.map(tool => tool.name).filter(name => toolListed(name, client)).sort())
        .toEqual(['change', ...(client === CHATGPT ? ['get_profile'] : []), 'manage', 'open_tendriller_inbox', 'read', 'tendril_guide', 'wait_for_messages']);
    }
    expect(toolWithheld('invoke_external_connection', CLAUDE)).toContain('not offered to Claude');
    expect(toolWithheld('invoke_external_connection', CHATGPT)).toBeNull();
    expect(notATool('query_sql')).toContain('`tendril data sql` with the read tool');
  });

  it('an answer carries what was asked for, not keys, other documents or instructions', async () => {
    const guide = async (topic: string) => (await rpc('tools/call', { name: 'tendril_guide', arguments: { topic } })).structuredContent as Record<string, unknown>;
    const start = await guide('start'), build = await guide('build'), pricing = await guide('pricing');
    expect(Object.keys(pricing).sort()).toEqual(['build', 'environment', 'serviceOrigin', 'text', 'topic', 'url']);
    // Step 2 of the guide reads this link before anything is installed
    for (const answer of [start, build]) expect(answer).toMatchObject({ readiness: { mode: 'open' }, setup: { readinessUrl: expect.stringMatching(/\/api\/readiness$/u) } });
    // The document itself may say how to build. What comes with it is only facts and links.
    for (const answer of [start.setup, start.readiness, build.setup, build.readiness, { ...pricing, text: '' }]) {
      const said = JSON.stringify(answer);
      expect(said).not.toMatch(/[0-9a-f]{512}/u);
      expect(said).not.toMatch(/\b(do not|don't|never) \w+|active turn/iu);
    }
  });

  it('serves the connector’s page with setup, examples, privacy and help', async () => {
    const response = await route(new Request(ISSUER + '/claude'), settings), html = await response.text();
    expect(response.status).toBe(200);
    for (const part of [ISSUER + '/mcp', 'Set it up', 'Things to ask', '/privacy', '/terms', '/oauth/connections', 'github.com/werg/tendriller/issues']) expect(html).toContain(part);
  });
});
