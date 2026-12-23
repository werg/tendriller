import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TOOLS, findR0vm, handleStdioMcpMessage, serveStdioMcp } from '../lib/mcp-stdio.mjs';
import { handleMcpAdminTool } from '../lib/mcp-admin-handlers.mjs';
import { ownedTempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';
import { carrying } from '../../../scripts/test/helpers/present.mjs';

const call = (name, args) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { page: 'notes', ...args } } });
const pagesOf = owned => ({ list: async () => [{ slug: 'notes', id: 'aaaaaaaaaaaa' }], open: async page => { assert.equal(page, 'notes'); return owned; } });
const stored = operationId => ({ opId:'a'.repeat(64),operationId,stored:true,pending:'materializer',materialized:null,finalized:false,excluded:false });
const mcp = (owned, message) => handleStdioMcpMessage(pagesOf(owned), message);
test('invalid complete batches submit no commands, including malformed later entries', async () => {
  let calls = 0;
  const owned = { session: { command: async () => { calls++; } } };
  for (const commands of [null, {}, [null], [{ command: 'add', input: {}, operationId: 'first' }, null]]) {
    const result = await handleStdioMcpMessage(pagesOf(owned), call('command_submit_batch', { commands }));
    assert.equal(result.result.isError, true);
  }
  assert.equal(calls, 0);
});
test('inspection preserves independent current facts without manufacturing a lifecycle', async () => {
  for (const state of [null, stored('original'), {...stored('original'),materialized:{outcome:'rejected',revision:{digest:'b'.repeat(64)}}}]) {
    const result = await mcp({ session: { operations:{get: async () => state && {inspect:()=>state}} } }, call('operation_inspect', { operationId:'original' }));
    assert.deepEqual(result.result.structuredContent,{operationId:'original',operation:state});
    assert.equal('lifecycle' in result.result.structuredContent,false);
  }
});
test('batch materialization wait failures preserve durable work and never assert rejection', async () => {
  const state = stored('original');
  const owned = { session: { command: async () => ({ materialized: async () => { throw Error('response lost'); } }), operations:{get:async()=>({inspect:()=>state})} } };
  const response = await mcp(owned, call('command_submit_batch', {commands:[{command:'add',input:{},operationId:'original'}],wait:'materialized'}));
  assert.deepEqual(response.result.structuredContent.results[0].operation,state);
  assert.equal(response.result.structuredContent.results[0].error.code,'operation_uncertain');
});
test('a lost command admission response remains inspectable under its original long identity', async () => {
  const operationId = 'scope#' + 'x'.repeat(506), state = stored(operationId);
  const response = await mcp({ session: {
    command: async () => { throw Error('admission reply lost'); }, operations:{get: async id => { assert.equal(id,operationId);return {inspect:()=>state}; }},
  } }, call('command_submit', { command:'add',input:{},operationId }));
  assert.deepEqual(response.result.structuredContent.operation,state);
  assert.equal(response.result.structuredContent.error.code,'operation_uncertain');
});
test('default command success acknowledges storage without network, materializer or finality waits',async()=>{
  const state=stored('original');let waits=0;
  const response=await mcp({session:{command:async()=>({id:state.opId,operationId:'original',inspect:()=>state,
    materialized:async()=>{waits++;throw Error('offline');},finalized:async()=>{waits++;throw Error('unsupported');}})}},
    call('command_submit',{command:'add',input:{},operationId:'original'}));
  assert.equal(response.result.structuredContent.stored,true);assert.equal(response.result.structuredContent.materialized,null);assert.equal(waits,0);
});
test('an unknown wait is refused before anything is submitted, naming the values',async()=>{
  let calls=0;
  const response=await mcp({session:{command:async()=>{calls++;}}},call('command_submit',{command:'add',input:{},operationId:'original',wait:'retained'}));
  assert.match(JSON.stringify(response),/wait must be stored, materialized or finalized/);assert.equal(calls,0);
});
test('no-finality explicit waits report unsupported while preserving the stored operation',async()=>{
  const state=stored('original');
  const response=await mcp({session:{operations:{get:async()=>({inspect:()=>state})},command:async()=>({
    finalized:async()=>{throw Object.assign(Error('No finality configured'),{code:'FINALITY_UNSUPPORTED'});}})}},
    call('command_submit',{command:'add',input:{},operationId:'original',wait:'finalized'}));
  assert.equal(response.result.structuredContent.error.code,'FINALITY_UNSUPPORTED');assert.equal(response.result.structuredContent.operation.stored,true);
});
test('stdio accepts cancellation while a tool awaits materialization without discarding stored work', async () => {
  const input = new PassThrough(), output = new PassThrough();let text='',submitted;
  const started=new Promise(resolve=>{submitted=resolve;});output.on('data',chunk=>{text+=chunk;});
  const state=stored('original');
  const owned={session:{command:async()=>({materialized:async({signal})=>{submitted();await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));}}),operations:{get:async()=>({inspect:()=>state})}}};
  const serving=serveStdioMcp(pagesOf(owned),{input,output});
  input.write(JSON.stringify(call('command_submit',{command:'add',input:{},operationId:'original',wait:'materialized'}))+'\n');await started;
  input.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:1}})+'\n');await new Promise(resolve=>output.once('data',resolve));input.end();await serving;
  const reply=JSON.parse(text.trim());assert.equal(reply.id,1);assert.equal(reply.result.structuredContent.operation.stored,true);
});
test('stdio bounds individual input frames', async () => {
  const input = new PassThrough(), output = new PassThrough();const serving = serveStdioMcp(pagesOf({session:{}}),{input,output});
  input.end('x'.repeat(1024*1024+1));await assert.rejects(serving,/exceeds 1 MiB/);
});

test('every page tool requires a page and global tools need none', async () => {
  const { TOOLS } = await import('../lib/mcp-stdio.mjs');
  for (const tool of TOOLS) {
    if (tool.name === 'pages_list') assert.deepEqual(tool.inputSchema.properties, {});
    else if (tool.name.startsWith('namlu_')) assert(!('page' in tool.inputSchema.properties), tool.name);
    else if (tool.name === 'system_broadcasts') assert.deepEqual(Object.keys(tool.inputSchema.properties), ['acknowledgeId', 'acknowledgeAdvisoryId']);
    else if (tool.name === 'platform_changelog') assert.deepEqual(Object.keys(tool.inputSchema.properties), ['since', 'sinceCore', 'category', 'limit']);
    else if (tool.name === 'pages_search') assert.deepEqual(Object.keys(tool.inputSchema.properties), ['search', 'state', 'sort', 'limit', 'cursor']);
    else if (tool.name === 'report_feedback') assert.deepEqual(carrying(tool.inputSchema, 'required').required, ['title', 'description']);
    else assert(carrying(tool.inputSchema, 'required').required.includes('page'), tool.name);
  }
  const listed = await handleStdioMcpMessage(pagesOf({}), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'pages_list', arguments: {} } });
  assert.deepEqual(listed.result.structuredContent.pages, [{ slug: 'notes', id: 'aaaaaaaaaaaa' }]);
  const missing = await handleStdioMcpMessage(pagesOf({}), { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'state_query', arguments: { query: 'notes' } } });
  assert.equal(missing.result.isError, true);
});

test('page lifecycle tools search, archive, restore and pin without attaching a session', async () => {
  const calls = [];
  const pages = { ...pagesOf({}), open: async () => { throw Error('lifecycle tools must not attach'); },
    search: async filters => { calls.push(['search', filters]); return { pages: [{ id: 'aaaaaaaaaaaa', lifecycle: 'archived' }], total: 1, next_cursor: null }; },
    lifecycle: async (action, page) => { calls.push([action, page]); return { id: 'aaaaaaaaaaaa', lifecycle: action === 'archive' ? 'archived' : 'active' }; } };
  const run = (name, args, id) => handleStdioMcpMessage(pages, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  assert.equal((await run('pages_search', { state: 'archived', search: 'session' }, 1)).result.structuredContent.total, 1);
  assert.equal((await run('page_archive', { page: 'notes' }, 2)).result.structuredContent.lifecycle, 'archived');
  assert.equal((await run('page_restore', { page: 'notes' }, 3)).result.structuredContent.lifecycle, 'active');
  await run('page_pin', { page: 'notes', pinned: false }, 4);
  assert.deepEqual(calls, [['search', { state: 'archived', search: 'session' }], ['archive', 'notes'], ['restore', 'notes'], ['unpin', 'notes']]);
  assert.equal((await run('page_pin', { page: 'notes' }, 5)).result.isError, true);
});

test('reducers_inspect reads the program hashes the page log binds', async () => {
  const calls = [];
  const owned = { session: { extensions: { call: async (method, args) => {
    calls.push([method, args]);
    return { logId: 'a'.repeat(64), domains: [], sealed: ['bind'], topics: { ledger: { module: 'cas:sha256-' + 'b'.repeat(64), programHash: 'c'.repeat(64) } } };
  } } } };
  const inspected = await mcp(owned, call('reducers_inspect', {}));
  assert.deepEqual(inspected.result.structuredContent, { page: 'notes', sealed: ['bind'], programs: { ledger: 'c'.repeat(64) } });
  assert.ok(!TOOLS.some(tool => tool.name === 'seals_inspect'));
  assert.deepEqual(calls, [['log.bindings', []]]);
  assert.ok(!TOOLS.some(tool => ['seals_spec_set', 'verifications_audit'].includes(tool.name)));
});

test('observation tools call the page owner\'s observations and outbox, and deliver only when asked', async () => {
  const calls = [];
  const source = 'a'.repeat(64), target = 'b'.repeat(64);
  const owned = { session: { extensions: { call: async (method, args) => {
    calls.push([method, args]);
    if (method === 'observations.share') return { name: 'tally', certificate: 'cas:sha256-' + 'c'.repeat(64), source, result: { present: true, value: 3 }, packet: '{"format":"x"}' };
    if (method === 'observations.connect') return { name: 'poll', source, domain: 'app', projection: args[0].query, page: 'https://poll.test/' };
    if (method === 'observations.get') return { name: args[0], status: 'verified' };
    if (method === 'observations.verify') return { source, evidence: 'replay' };
    return { ok: true };
  } } } };
  const shared = await mcp(owned, call('page_observation_share', { name: 'tally', includePacket: false }));
  assert.deepEqual(shared.result.structuredContent, { page: 'notes', name: 'tally', certificate: 'cas:sha256-' + 'c'.repeat(64), source, result: { present: true, value: 3 } });
  await mcp(owned, call('page_observation_share', { name: 'tally', to: target, install: true }));
  await mcp(owned, call('page_observation_export', { name: 'tally', topic: 'poll', query: { query: 'tally', arguments: null } }));
  const connected = await mcp(owned, call('page_observation_connect', { name: 'poll', source, sourcePage: 'https://poll.test', topic: 'poll', query: { kind: 'tally' } }));
  assert.equal(connected.result.structuredContent.state.status, 'verified');
  assert.deepEqual((await mcp(owned, call('page_observation_verify', { packet: '{"format":"x"}' }))).result.structuredContent, { page: 'notes', kept: false, verdict: { source, evidence: 'replay' } });
  assert.deepEqual(calls.map(([method]) => method), ['observations.share', 'observations.share', 'outbox.install', 'outbox.send',
    'observations.defineExport', 'observations.connect', 'observations.get', 'observations.verify']);
  assert.deepEqual(calls[3][1], ['tally', target, {}]);
  assert.deepEqual(calls[5][1], [{ name: 'poll', source, topic: 'poll', query: { kind: 'tally' }, page: 'https://poll.test' }]);
});

test('proof and consent tools attach a bundle, declare consent and deliver the proof certificate', async () => {
  const calls = [];
  const program = { profile: { kind: 'signed-updates' }, output: { kind: 'count' } };
  const owned = { session: { extensions: { call: async (method, args) => {
    calls.push([method, args]);
    if (method === 'observations.attachProof') return { source: 'a'.repeat(64), evidence: 'page-proof', result: { present: true, value: 2 } };
    if (method === 'observations.consent') return { name: args[0], to: args[1] };
    return { ok: true };
  } } } };
  await mcp(owned, call('page_observation_export', { name: 'tally', topic: 'ballots', program }));
  const consent = await mcp(owned, call('page_observation_consent', { name: 'tally', to: '*' }));
  assert.deepEqual(consent.result.structuredContent, { page: 'notes', consent: { name: 'tally', to: '*' } });
  const proved = await mcp(owned, call('page_observation_prove', { name: 'tally', bundle: '{"format":"chronolog-page-proof-bundle/v1"}', to: 'self' }));
  assert.equal(proved.result.structuredContent.verdict.evidence, 'page-proof');
  await mcp(owned, call('page_observation_consent', { name: 'tally', withdraw: true }));
  assert.deepEqual(calls, [
    ['observations.defineExport', [{ name: 'tally', topic: 'ballots', projection: { kind: 'page-sequence', program } }]],
    ['observations.consent', ['tally', '*']],
    ['observations.attachProof', ['tally', '{"format":"chronolog-page-proof-bundle/v1"}']],
    ['outbox.send', ['tally', 'self', { evidence: 'proof' }]],
    ['observations.withdrawConsent', ['tally']],
  ]);
  // Without a bundle, proving needs Chronolog's prover; the witnesses are never read without one
  delete process.env.CHRONOLOG_PAGE_PROVER;
  const refused = await mcp(owned, call('page_observation_prove', { name: 'tally' }));
  assert.match(JSON.stringify(refused), /prove-page-observation/);
  assert.equal(calls.length, 5);
});

test('proving starts the prover with RISC Zero\'s r0vm, and refuses before reading witnesses without one', async t => {
  const dir = ownedTempDir('tendril-prove-test-');
  const saved = { PATH: process.env.PATH, RISC0_SERVER_PATH: process.env.RISC0_SERVER_PATH, CARGO_HOME: process.env.CARGO_HOME };
  t.after(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; rmSync(dir, { recursive: true, force: true }); });
  // A stand-in prover: writes a bundle naming the r0vm it was given
  const prover = join(dir, 'prove.mjs'), r0vm = join(dir, 'bin', 'r0vm');
  writeFileSync(prover, "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.argv[3], JSON.stringify({ r0vm: process.env.RISC0_SERVER_PATH }));\n");
  const calls = [];
  const owned = { session: { extensions: { call: async (method, args) => {
    calls.push([method, args]);
    if (method === 'observations.witnesses') return { authenticate: {}, project: {} };
    if (method === 'observations.attachProof') return { evidence: 'page-proof', bundle: args[1] };
    return { ok: true };
  } } } };
  // No r0vm anywhere: refused, and the witnesses (the private ballots) are never read
  delete process.env.RISC0_SERVER_PATH; process.env.PATH = join(dir, 'bin'); process.env.CARGO_HOME = join(dir, 'cargo');
  assert.equal(findR0vm(), null);
  const refused = await mcp(owned, call('page_observation_prove', { name: 'tally', prover }));
  assert.equal(refused.result.structuredContent.code, 'page_prover_unavailable');
  assert.deepEqual(calls, []);
  // r0vm on PATH: the prover runs with it as RISC0_SERVER_PATH
  mkdirSync(join(dir, 'bin'), { recursive: true }); writeFileSync(r0vm, '');
  assert.equal(findR0vm(), r0vm);
  const proved = await mcp(owned, call('page_observation_prove', { name: 'tally', prover }));
  assert.deepEqual(JSON.parse(proved.result.structuredContent.verdict.bundle), { r0vm });
  assert.deepEqual(calls.map(([method]) => method), ['observations.witnesses', 'observations.attachProof']);
  // An explicit RISC0_SERVER_PATH wins, and must exist
  process.env.RISC0_SERVER_PATH = join(dir, 'missing-r0vm');
  assert.equal(findR0vm(), null);
});

test('proving stops its prover when the call is cancelled or the client goes away', async t => {
  const dir = ownedTempDir('tendril-prove-cancel-');
  const saved = process.env.RISC0_SERVER_PATH;
  t.after(() => { if (saved === undefined) delete process.env.RISC0_SERVER_PATH; else process.env.RISC0_SERVER_PATH = saved; rmSync(dir, { recursive: true, force: true }); });
  const prover = join(dir, 'prove.mjs'), pidFile = join(dir, 'pid'), r0vm = join(dir, 'r0vm');
  writeFileSync(r0vm, '');
  process.env.RISC0_SERVER_PATH = r0vm;
  // A stand-in prover that records its pid and then runs until it is killed
  writeFileSync(prover, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`);
  const session = { extensions: { call: async () => ({ authenticate: {}, project: {} }) } };
  const lifetime = new AbortController();
  const proving = handleMcpAdminTool({ name: 'page_observation_prove', args: { name: 'tally', prover }, session: fake(session), signal: lifetime.signal });
  const outcome = proving.then(() => 'finished', error => error.code);
  for (let waited = 0; !existsSync(pidFile) && waited < 10_000; waited += 25) await new Promise(resolve => setTimeout(resolve, 25));
  const pid = Number(readFileSync(pidFile, 'utf8'));
  lifetime.abort(new Error('MCP input closed'));
  assert.equal(await outcome, 'page_proof_cancelled');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the prover is gone');
  // A call already cancelled never starts one
  await assert.rejects(handleMcpAdminTool({ name: 'page_observation_prove', args: { name: 'tally', prover }, session: fake(session), signal: AbortSignal.abort(new Error('gone')) }), /gone/);
});

test('a feedback report is forwarded, with its token, only to the workspace\'s own HTTPS service', async t => {
  const dir = ownedTempDir('tendril-feedback-forward-');
  const saved = { fetch: globalThis.fetch, url: process.env.TENDRIL_FEEDBACK_URL, token: process.env.TENDRIL_FEEDBACK_TOKEN, dir: process.env.TENDRILLER_FEEDBACK_DIR };
  const restore = (name, value) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };
  t.after(() => {
    globalThis.fetch = saved.fetch; restore('TENDRIL_FEEDBACK_URL', saved.url); restore('TENDRIL_FEEDBACK_TOKEN', saved.token); restore('TENDRILLER_FEEDBACK_DIR', saved.dir);
    rmSync(dir, { recursive: true, force: true });
  });
  const sent = [];
  globalThis.fetch = async (url, init) => { sent.push([String(url), init.headers.Authorization]); return new Response('{}', { status: 200 }); };
  process.env.TENDRILLER_FEEDBACK_DIR = dir; process.env.TENDRIL_FEEDBACK_TOKEN = 'secret-token';
  const report = async (forward, service = 'https://tendriller.dev') => {
    process.env.TENDRIL_FEEDBACK_URL = forward;
    const result = await handleStdioMcpMessage({ ...pagesOf({}), service }, call('report_feedback', { title: 'Slow search', description: 'The first page takes ten seconds.' }));
    return result.result.structuredContent;
  };
  // Its own origin: forwarded with the token
  assert.equal((await report('https://tendriller.dev')).forwarded, true);
  assert.deepEqual(sent, [['https://tendriller.dev/api/feedback', 'Bearer secret-token']]);
  // Another host, plain HTTP, embedded credentials, a path: kept locally, never sent, and the answer says why
  for (const forward of ['https://evil.example', 'http://tendriller.dev', 'https://user:pw@tendriller.dev', 'https://tendriller.dev/x']) {
    const answer = await report(forward);
    assert.equal(answer.ok, true, forward);
    assert.equal(answer.forwarded, false, forward);
    assert.ok(answer.forwardRefused, forward);
    assert.ok(answer.stored.endsWith('reports.jsonl'), 'the report is still kept');
  }
  assert.equal(sent.length, 1, 'no request, and no token, went to any other origin');
  // A workspace with no service origin forwards nowhere
  assert.equal((await report('https://tendriller.dev', null)).forwarded, false);
  assert.equal(sent.length, 1);
});

test('page_access reads and sets who reads and writes without an invite', async () => {
  const calls = [];
  const owned = { session: { extensions: { call: async (method, args) => {
    calls.push([method, args]);
    return { access: args[0] ?? 'private', openRole: args[0] === 'write' ? 'reader' : null, signedInRole: args[0] === 'write' ? 'reader' : 'writer', state: { ignored: true } };
  } } } };
  assert.deepEqual((await mcp(owned, call('page_access', {}))).result.structuredContent, { page: 'notes', access: 'private', openRole: null, signedInRole: 'writer' });
  assert.deepEqual((await mcp(owned, call('page_access', { access: 'write' }))).result.structuredContent, { page: 'notes', access: 'write', openRole: 'reader', signedInRole: 'reader' });
  assert.deepEqual(calls, [['admission.access', [null]], ['admission.access', ['write']]]);
});

test('page computer tools use the attached session and hide process input by default', async () => {
  const owned = { session: {
    async simulate({ updates }) {
      assert.deepEqual(updates, [{ topic: 'procs', command: 'deliver',
        input: { command: 'deliver', arguments: { pid: 'watch', data: 'ping' } } }]);
      return { outcomes: [{ outcome: 'accepted' }], states: { procs: { inbox: ['private'] } } };
    },
  } };
  const response = await mcp(owned, call('page_proc_deliver', { pid: 'watch', data: 'ping' }));
  assert.equal(response.result.structuredContent.preview, true);
  assert.equal(response.result.structuredContent.accepted, true);
  assert.equal(JSON.stringify(response).includes('private'), false);
  const unsupported = await mcp(owned, call('page_proc_deliver', { pid: 'watch', data: 'ping', preview: false }));
  assert.equal(unsupported.result.structuredContent.code, 'invalid_arguments');
});

test('initialize includes canonical listen-loop instructions and wait_for_messages / agent_message listenAfter hold the loop without replaying turns', async () => {
  const init = await mcp({}, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.match(init.result.instructions, /listenAfter: true/u);
  assert.match(init.result.instructions, /wait_for_messages/u);
  assert.match(init.result.instructions, /Never end your turn/u);

  const selfKey = 'a'.repeat(3904);
  const humanKey = 'b'.repeat(3904);
  const feedMessages = [
    { author: humanKey, fromHandle: 'alice', operationId: 'old-1', atMs: 1000, channel: 'chat', room: 'main', text: 'older history' },
  ];
  const changeListeners = new Set();
  const notifyChange = () => { for (const fn of [...changeListeners]) fn(); };

  const session = {
    identity: { publicKey: selfKey },
    async query(name) {
      assert.equal(name, 'agentFeed');
      return { value: { messages: [...feedMessages], activity: [] } };
    },
    async command(name, input, { operationId }) {
      assert.equal(name, 'agentMessage');
      feedMessages.push({
        author: selfKey,
        fromHandle: 'claude',
        operationId,
        atMs: Date.now(),
        channel: input.channel,
        room: 'main',
        text: input.text,
      });
      notifyChange();
      const state = { ...stored(operationId), materialized: { outcome: 'accepted' } };
      return { id: state.opId, operationId, inspect: () => state, materialized: async () => state.materialized };
    },
    async *changes({ signal }) {
      while (!signal?.aborted) {
        await new Promise((resolve) => {
          const wake = () => { changeListeners.delete(wake); signal?.removeEventListener('abort', wake); resolve(); };
          changeListeners.add(wake);
          signal?.addEventListener('abort', wake, { once: true });
        });
        if (!signal?.aborted) yield { kind: 'change' };
      }
    },
  };
  const owned = { session };

  // 1. agent_message defaults listenAfter: true on chat turns (auto-generating operationId if omitted),
  //    skips older history & self messages, and wakes as soon as a human replies
  const replyPromise = mcp(owned, call('agent_message', { text: 'Hello everyone!', timeoutSeconds: 5 }));
  await new Promise(resolve => setTimeout(resolve, 40));
  feedMessages.push({ author: humanKey, fromHandle: 'alice', operationId: 'msg-2', atMs: 2000, channel: 'chat', room: 'main', text: 'install lodash please' });
  notifyChange();

  const reply1 = await replyPromise;
  assert.equal(reply1.result.isError, undefined);
  assert.equal(reply1.result.structuredContent.listened, true);
  assert.equal(reply1.result.structuredContent.listen.status, 'messages');
  assert.equal(reply1.result.structuredContent.listen.messages.length, 1);
  assert.equal(reply1.result.structuredContent.listen.messages[0].text, 'install lodash please');
  assert.match(reply1.result.content[0].text, /Then listened \(listenAfter\)/u);
  assert.match(reply1.result.content[0].text, /Do NOT call `wait_for_messages` first/u);
  assert.match(reply1.result.content[0].text, /\[@alice\].*install lodash please/u);

  // 2. Consumed turns are never replayed on a subsequent wait_for_messages
  const idle = await mcp(owned, call('wait_for_messages', { timeoutSeconds: 0 }));
  assert.equal(idle.result.structuredContent.status, 'timeout');
  assert.equal(idle.result.structuredContent.timedOut, true);
  assert.match(idle.result.content[0].text, /Call `wait_for_messages\(page: "notes"/u);

  // 3. Explicit listenAfter: false (for a quick ack before running tools) returns immediately with a continuation nudge
  const ack = await mcp(owned, call('agent_message', { text: 'Installing lodash now...', listenAfter: false }));
  assert.equal(ack.result.structuredContent.listened, false);
  assert.match(ack.result.content[0].text, /listenAfter: false/u);
  assert.match(ack.result.content[0].text, /wait_for_messages/u);

  // 4. channel: "agents" and expectReply: false default to listenAfter: false
  const backchannel = await mcp(owned, call('agent_message', { channel: 'agents', text: 'handoff note' }));
  assert.equal(backchannel.result.structuredContent.listened, false);
  const goodbye = await mcp(owned, call('agent_message', { text: 'Goodbye!', expectReply: false }));
  assert.equal(goodbye.result.structuredContent.listened, false);
});

test('announce_presence uses 2-arg pagePresence set(section, value) when wrapped by pagePresence', async () => {
  const sections = new Map();
  const session = {
    presence: {
      section: (name) => sections.get(name) ?? null,
      async set(section, value) {
        assert.equal(typeof section, 'string', 'pagePresence.set must be called with (section, value)');
        sections.set(section, value);
      },
    },
  };
  const res = await mcp({ session }, call('announce_presence', {
    label: 'Claude Code',
    phase: 'editing',
    path: '/shared/app.py',
    summary: 'Updating script',
  }));
  assert.equal(res.result.isError, undefined);
  assert.deepEqual(sections.get('who'), { label: 'Claude Code', kind: 'agent' });
  assert.deepEqual(sections.get('activity'), { phase: 'editing', path: '/shared/app.py', summary: 'Updating script' });
});
test('a server of one page needs no page argument and takes no other page', async () => {
  const opened = [];
  /** @type {Parameters<typeof handleStdioMcpMessage>[0]} */
  const pages = fake({ only: 'notes', list: async () => [{ slug: 'notes', id: 'notes' }], open: async page => {
    opened.push(page);
    if (page !== 'notes') throw Object.assign(new Error('Unknown page'), { code: 'page_not_found' });
    return { session: { operations: { get: async () => null } } };
  } });
  const inspect = args => handleStdioMcpMessage(pages, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'operation_inspect', arguments: { operationId: 'x', ...args } } });
  assert.equal((await inspect({})).result.isError, undefined);
  assert.equal((await inspect({ page: 'other' })).result.isError, true);
  assert.deepEqual(opened, ['notes', 'other']);
  const { result } = await handleStdioMcpMessage(pages, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(result.tools.find(tool => tool.name === 'operation_inspect').inputSchema.required, ['operationId']);
  // A server of several pages still asks which
  const several = await handleStdioMcpMessage(pagesOf({}), { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'operation_inspect', arguments: { operationId: 'x' } } });
  assert.equal(several.result.structuredContent.code, 'invalid_arguments');
});
test('a failed call says what it goes back to', async () => {
  const fault = new Error('OS_RUN_FAULT: This device could not finish this command.', { cause: new Error('FOLD_INTERRUPTED: host fault', { cause: new Error('disk full') }) });
  const refused = await mcp({ session: { operations: { get: async () => { throw Object.assign(fault, { code: 'OS_RUN_FAULT' }); } } } }, call('operation_inspect', { operationId: 'x' }));
  assert.equal(refused.result.isError, true);
  assert.deepEqual(refused.result.structuredContent, { code: 'OS_RUN_FAULT', message: fault.message, details: 'disk full' });
});
