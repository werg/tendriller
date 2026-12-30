import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandCall, CommandError, commandHelp, commandUsage, TENDRIL_COMMANDS, type CommandKind } from '../tendril-commands.ts';

const app = { applicationId: { type: 'string' } };
const SCHEMAS: Record<string, { properties: object; required?: string[] }> = {
  query_application: { properties: { ...app, query: { type: 'string' }, input: {} }, required: ['applicationId', 'query', 'input'] },
  query_sql: { properties: { ...app, sql: { type: 'string' }, params: { type: 'array', items: {} }, format: { type: 'string', enum: ['objects', 'rows'] } }, required: ['applicationId', 'sql'] },
  call_application_command: { properties: { ...app, command: { type: 'string' }, input: {}, operationId: { type: 'string' } }, required: ['applicationId', 'command', 'input', 'operationId'] },
  create_page: { properties: { name: { type: 'string' }, publicRead: { type: 'boolean' }, theme_color: { type: 'string' } }, required: ['name'] },
  archive_page: { properties: { page: { type: 'string' } }, required: ['page'] },
  account_action_run: { properties: { action: { type: 'string' }, params: { type: 'object' }, check: { type: 'boolean' } }, required: ['action'] },
  page_env_write: { properties: { ...app, add: { type: 'array', items: { type: 'string' } } }, required: ['applicationId'] },
  list_pages: { properties: { search: { type: 'string' }, limit: { type: 'integer' } } },
  agent_message: { properties: { ...app, text: { type: 'string' } }, required: ['applicationId', 'text'] },
  sandbox_take_back_command: { properties: { ...app, factId: { type: 'string' }, confirmed: { type: 'boolean' } }, required: ['applicationId', 'factId'] },
};
const call = (words: string[], runs: CommandKind[] = ['read', 'change', 'manage'], given: { stdin?: string; page?: boolean } = {}): [string, Record<string, unknown>] => {
  const { tool, args } = commandCall(words, { stdin: given.stdin ?? null, pageId: given.page === false ? null : 'aaaaaaaaaaaa', applicationId: given.page === false ? null : 'app',
    runs, schemaOf: name => SCHEMAS[name] ?? null, newId: () => 'new' });
  return [tool, args];
};

test('words become the fields of the operation', () => {
  assert.deepEqual(call(['data', 'query', 'items']), ['query_application', { input: null, query: 'items', applicationId: 'app' }]);
  assert.deepEqual(call(['data', 'query', 'items', '{"a":[1]}']), ['query_application', { input: { a: [1] }, query: 'items', applicationId: 'app' }]);
  assert.deepEqual(call(['data', 'run', 'add', '-'], ['change'], { stdin: '{"n":1}\n' }), ['call_application_command', { input: { n: 1 }, command: 'add', applicationId: 'app', operationId: 'new' }]);
  assert.deepEqual(call(['data', 'run', 'add', '--operation-id', 'mine'])[1].operationId, 'mine');
  assert.deepEqual(call(['data', 'sql', 'select ?', '--params', '[1]', '--format=rows']), ['query_sql', { sql: 'select ?', params: [1], format: 'rows', applicationId: 'app' }]);
  assert.deepEqual(call(['page', 'new', 'My page', '--public-read', '--theme-color', '#fff'], ['manage'], { page: false }), ['create_page', { name: 'My page', publicRead: true, theme_color: '#fff' }]);
  assert.deepEqual(call(['os', 'env', '--add', 'python3, jq', '--add', 'rg'])[1].add, ['python3', 'jq', 'rg']);
  assert.deepEqual(call(['page', 'list', '--limit', '5'], ['read'], { page: false }), ['list_pages', { limit: 5 }]);
  // The tool's own page, but never for what cannot be undone
  assert.deepEqual(call(['page', 'archive']), ['archive_page', { page: 'aaaaaaaaaaaa' }]);
  assert.deepEqual(call(['page', 'delete', 'bbbbbbbbbbbb']), ['account_action_run', { action: 'page.delete', params: { pageId: 'bbbbbbbbbbbb' } }]);
});

test('a command that does not fit says what does', () => {
  const said = (words: string[], runs?: CommandKind[], given?: { page?: boolean }): string => {
    try { call(words, runs, given); } catch (error) { if (error instanceof CommandError) return `${error.code}: ${error.message}`; throw error; }
    return 'ran';
  };
  assert.match(said(['page', 'archive'], ['read', 'change']), /^wrong_tool: .*manage tool/u);
  assert.match(said(['data', 'run', 'add'], ['read']), /^wrong_tool: .*change tool/u);
  assert.match(said(['data', 'erase']), /^unknown_command: .*tendril data query/u);
  assert.match(said(['nothing']), /^unknown_command: .*tendril help/u);
  assert.match(said(['source', 'log']), /^unknown_command: .*not available on this server/u);
  assert.match(said(['data', 'query']), /^usage: query is missing\. Usage: tendril data query <query> \[input\]/u);
  assert.match(said(['page', 'delete']), /^usage: page is missing/u);
  assert.match(said(['data', 'query', 'a', '1', '2']), /one argument too many/u);
  assert.match(said(['page', 'new', 'a', '--color', 'x']), /has no --color.*\[--theme-color <text>\]/u);
  assert.match(said(['page', 'list', '--limit', 'x']), /--limit needs a number/u);
  assert.match(said(['data', 'run', 'add', '-']), /nothing is/u);
  assert.match(said(['data', 'query', 'items'], ['read'], { page: false }), /^page_required: /u);
});

test('what lets people in or cannot be undone is for manage', () => {
  const change: CommandKind[] = ['read', 'change'], manage: CommandKind[] = ['read', 'manage'];
  const kind = { code: 'wrong_tool', message: /manage tool/u };
  assert.throws(() => call(['page', 'new', 'a', '--public-read'], change), kind);
  assert.throws(() => call(['page', 'new', 'a', '--public-read=true'], change), kind);
  assert.deepEqual(call(['page', 'new', 'a', '--public-read'], manage), ['create_page', { name: 'a', publicRead: true }]);
  assert.deepEqual(call(['page', 'new', 'a', '--public-read=false'], change), ['create_page', { name: 'a', publicRead: false }]);
  assert.throws(() => call(['page', 'new', 'a'], manage), { code: 'wrong_tool', message: /change tool/u });
  assert.deepEqual(call(['os', 'take-back', 'f1'], change), ['sandbox_take_back_command', { factId: 'f1', applicationId: 'app' }]);
  assert.throws(() => call(['os', 'take-back', 'f1', '--confirmed'], change), kind);
  assert.deepEqual(call(['os', 'take-back', 'f1', '--confirmed'], manage), ['sandbox_take_back_command', { factId: 'f1', confirmed: true, applicationId: 'app' }]);
});

test('what a command always sends is no flag of it', () => {
  // Listening would answer with a task, after the message is posted
  assert.throws(() => call(['chat', 'send', 'hi', '--listen-after']), { code: 'usage', message: /has no --listen-after/u });
  assert.deepEqual(call(['chat', 'send', 'hi']), ['agent_message', { text: 'hi', applicationId: 'app' }]);
  // Where it is an argument too, it is one
  assert.deepEqual(call(['data', 'query', 'items', '--input', '[1]'])[1].input, [1]);
  assert.deepEqual(call(['chat', 'send', '--', '--channel'], ['change'])[1].text, '--channel');
  assert.doesNotMatch(commandHelp(['chat', 'send'], name => SCHEMAS[name] ?? null), /listen/u);
});

test('help lists every command under the tool that runs it', () => {
  const all = commandHelp([], () => ({ properties: {} }));
  assert.ok(!commandHelp([], name => SCHEMAS[name] ?? null).includes('source log'), 'only what this server has');
  for (const { name, about } of TENDRIL_COMMANDS) {
    assert.ok(all.includes(`tendril ${name}`), name);
    assert.ok(all.includes(about), name);
  }
  assert.equal(new Set(TENDRIL_COMMANDS.map(({ name }) => name)).size, TENDRIL_COMMANDS.length);
  assert.match(commandHelp(['data', 'sql'], name => SCHEMAS[name] ?? null), /^tendril data sql <sql> \[--params <a,b>\] \[--format <objects\|rows>\]\n/u);
  assert.equal(commandUsage(TENDRIL_COMMANDS.find(({ name }) => name === 'page delete')!, SCHEMAS.account_action_run!), 'tendril page delete <page>');
});
