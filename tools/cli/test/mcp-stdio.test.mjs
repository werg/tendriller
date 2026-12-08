import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PassThrough } from 'node:stream';
import { handleStdioMcpMessage, serveStdioMcp } from '../lib/mcp-stdio.mjs';

const call = (name, args) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { page: 'notes', ...args } } });
const pagesOf = owned => ({ list: async () => [{ slug: 'notes', id: 'aaaaaaaaaaaa' }], open: async page => { assert.equal(page, 'notes'); return owned; } });
const stored = operationId => ({ opId:'a'.repeat(64),operationId,stored:true,pending:'materializer',materialized:null,retained:[],finalized:false,excluded:false });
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
    materialized:async()=>{waits++;throw Error('offline');},retained:async()=>{waits++;throw Error('offline');},finalized:async()=>{waits++;throw Error('unsupported');}})}},
    call('command_submit',{command:'add',input:{},operationId:'original'}));
  assert.equal(response.result.structuredContent.stored,true);assert.equal(response.result.structuredContent.materialized,null);assert.equal(waits,0);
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
    else if (tool.name === 'system_broadcasts') assert.deepEqual(Object.keys(tool.inputSchema.properties), ['acknowledgeId']);
    else if (tool.name === 'platform_changelog') assert.deepEqual(Object.keys(tool.inputSchema.properties), ['since', 'sinceCore', 'category', 'limit']);
    else if (tool.name === 'pages_search') assert.deepEqual(Object.keys(tool.inputSchema.properties), ['search', 'state', 'sort', 'limit', 'cursor']);
    else if (tool.name.startsWith('sandbox_')) assert.equal(tool.inputSchema.properties.page, undefined);
    else assert(tool.inputSchema.required.includes('page'), tool.name);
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

test('seals_inspect, seals_spec_set and verifications_audit expose $seals.specs and verification audits over stdio MCP', async () => {
  const submitted = [];
  const state = stored('seal-op-1');
  const owned = {
    session: {
      seals: () => ({ reducers: { ledger: true }, paths: {} }),
      topic: name => {
        if (name === '$seals') return { reducers: { ledger: true }, paths: {}, specs: { ledger: { core: { kind: 'prop-suite', governance: 'sealed' } } } };
        if (name === '$reducers') return { topics: { ledger: { module: 'cas:sha256-' + 'a'.repeat(64), closedImports: true, verifications: { core: { drvRef: 'cas:sha256-' + 'b'.repeat(64), outputRef: 'cas:sha256-' + 'c'.repeat(64) } } } } };
        return null;
      },
      verificationAuditMismatches: [],
      verificationAuditSkipped: [{ topic: 'ledger', specId: 'lean', drvRef: 'cas:sha256-' + 'd'.repeat(64), reason: 'wasi_runner_missing' }],
      auditTopicVerifications: async () => [],
      submit: async req => {
        submitted.push(req);
        return { id: state.opId, operationId: req.operationId, inspect: async () => ({ ...state, materialized: { outcome: 'accepted' } }), materialized: async () => undefined };
      },
    },
  };

  const inspected = await mcp(owned, call('seals_inspect', {}));
  assert.equal(inspected.result.structuredContent.specs.ledger.core.governance, 'sealed');
  assert.equal(inspected.result.structuredContent.bindings.ledger.closedImports, true);
  assert.equal(inspected.result.structuredContent.audit.skipped.length, 1);

  const audited = await mcp(owned, call('verifications_audit', {}));
  assert.equal(audited.result.structuredContent.ok, true);
  assert.equal(audited.result.structuredContent.skipped[0].reason, 'wasi_runner_missing');

  const invalidSpec = await mcp(owned, call('seals_spec_set', { spec: { topic: 'ledger' }, operationId: 'bad-1' }));
  assert.equal(invalidSpec.result.isError, true);

  const sealed = await mcp(owned, call('seals_spec_set', { spec: { topic: 'ledger', specId: 'core', kind: 'prop-suite' }, operationId: 'seal-op-1' }));
  assert.equal(sealed.result.structuredContent.materialized.outcome, 'accepted');
  assert.equal(submitted[0].updates[0].topic, '$seals');
  assert.equal(submitted[0].updates[0].input.action, 'sealSpec');
});
