// The lines of the command tools `read`, `change` and `manage` (src/mcp-commands.ts), on a page made up here.
import { describe, expect, it } from 'vitest';
import { TENDRIL_COMMANDS, type CommandKind } from '../../contract/tendril-commands.ts';
import { HttpError } from '../src/http';
import { COMMAND_TOOLS, runCommandLine, type CommandHost } from '../src/mcp-commands';
import { hostedMcpTools, hostedToolUnported } from '../src/mcp-gateway';
import { toolListed } from '../src/mcp-tool-list';

const schemaOf = (name: string) => hostedMcpTools.find(tool => tool.name === name)?.inputSchema ?? null;

interface Shell {
  /** What programs of the line ask `tendril` for, one after the other: the words, and what is piped in. */
  readonly asks?: readonly (readonly [words: string, stdin?: string])[];
  readonly out?: string;
  readonly code?: number;
  readonly writes?: string;
}

/** Run `line`; `shell` says what the page's shell makes of it. Null: no shell. */
async function run(kind: CommandKind, line: string, shell: Shell | (() => never) | null = {}, page = true) {
  const calls: unknown[] = [], ran: string[] = [], told: string[] = [];
  const host: CommandHost = {
    page: page ? { pageId: 'aaaaaaaaaaaa', applicationId: 'f'.repeat(64) } : null,
    schemaOf,
    call: async (tool, args) => {
      calls.push([tool, args]);
      if (args.query === 'refused') throw new HttpError(403, 'operation_not_approved', 'The owner did not approve that.');
      if (args.query === 'busy') throw new HttpError(429, 'rate_limited');
      if (tool === 'page_check') return { value: { ok: false, problems: [{ path: 'page.ts', line: 1 }] }, text: null };
      if (args.query === 'broken') throw new TypeError('a private detail');
      return tool === 'source_read' ? { value: { path: args.path, content: 'one\ntwo\n' }, text: null } : { value: { tool }, text: null };
    },
    fault: error => error instanceof HttpError ? error.code : 'a fault (reference r1)',
    shell: shell && (async ({ cmd, stdin, keep, answers = [], answer }) => {
      if (typeof shell === 'function') return shell();
      const { asks = [], out = '', code = 0, writes } = shell;
      if (answer) told.push(answer.body);
      const now = [...answers, ...(answer ? [answer.to.digest] : [])], next = asks[now.length];
      if (next) return { asks: { digest: `d${now.length}`, method: 'POST', url: 'https://tendril.internal/', body: `${next[0].split(' ').join('\n')}\n\n${next[1] ?? ''}` }, answers: now };
      ran.push(`${cmd}${stdin === undefined ? '' : ` < ${JSON.stringify(stdin)}`}${now.length > 0 ? ` with ${now.join(' ')}` : ''}`);
      return { exitCode: code, stdout: out, stderr: '', cwd: '/src', changes: writes !== undefined, files: writes ? [writes] : [], kept: keep && writes !== undefined };
    }),
  };
  return { ...await runCommandLine(kind, { line }, host), calls, ran, told };
}
const tools = (calls: readonly unknown[]) => calls.map(call => (call as [string])[0]);

describe('a line of a command tool', () => {
  it('goes to the shell whole, with its folder and files', async () => {
    expect(await run('change', 'sed -i s/a/b/ x.ts; echo ok', { out: 'ok\n', writes: '/x.ts' })).toMatchObject({ exitCode: 0, stdout: 'ok\n', stderr: '', cwd: '/src', files: ['/x.ts'], ran: ['sed -i s/a/b/ x.ts; echo ok'] });
    expect(await run('read', 'tendril source read a.ts | wc -l', { out: '2\n' })).toMatchObject({ stdout: '2\n', ran: ['tendril source read a.ts | wc -l'], calls: [] });
  });

  it('answers what programs in it ask for, each once, and passes on what was answered', async () => {
    const line = 'for q in a b; do tendril data query $q; done; ./add', said = await run('change', line, { asks: [['data query a'], ['data query refused'], ['data run count -', '2']], out: 'done\n', writes: '/o' });
    expect(said.calls).toEqual([['query_application', { input: null, query: 'a', applicationId: 'f'.repeat(64) }], ['query_application', { input: null, query: 'refused', applicationId: 'f'.repeat(64) }],
      ['call_application_command', { command: 'count', input: 2, applicationId: 'f'.repeat(64), operationId: expect.stringMatching(/^mcp\./u) }]]);
    expect(said.told).toEqual(['0 \n{"tool":"query_application"}\n', '1 tendril:\\0040The\\0040owner\\0040did\\0040not\\0040approve\\0040that.\\0040(operation_not_approved)\\0012\n', '0 \n{"tool":"call_application_command"}\n']);
    expect(said).toMatchObject({ exitCode: 0, stdout: 'done\n', files: ['/o'], ran: [`${line} with d0 d1 d2`] });
  });

  it('needs no shell for tendril commands alone, and follows && and || on what each came to', async () => {
    const refused = await run('read', 'tendril data query refused && tendril page show || tendril people agents', null);
    expect(tools(refused.calls)).toEqual(['query_application', 'agents_list']);
    expect(refused).toMatchObject({ exitCode: 0, stderr: 'tendril: The owner did not approve that. (operation_not_approved)\n' });
    expect(await run('read', 'tendril page check && tendril page show')).toMatchObject({ exitCode: 1, ran: [], calls: [['page_check', expect.anything()]], stdout: expect.stringContaining('page.ts') });
    expect((await run('change', "tendril data run count - <<'END'\n2\nEND", null)).calls).toEqual([['call_application_command', expect.objectContaining({ input: 2 })]]);
    expect(await run('read', 'tendril help data', null, false)).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('tendril data sql') });
  });

  it('changes nothing from the read tool, and deletes only from manage', async () => {
    expect(await run('read', 'echo a > /mnt/a', { writes: '/a' })).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('this tool only reads') });
    for (const asks of [undefined, [['chat send hi']] as const]) {
      const { calls, stderr, told } = await run('read', asks ? './say' : 'tendril chat send hi', { asks });
      expect([calls, stderr + told.join('')]).toEqual([[], expect.stringMatching(/change(?: |\\0040)tool/u)]);
    }
    expect(await run('change', 'tendril page archive')).toMatchObject({ exitCode: 2, calls: [], stderr: expect.stringContaining('manage tool') });
    expect((await run('manage', 'tendril page archive')).calls).toEqual([['archive_page', { page: 'aaaaaaaaaaaa' }]]);
    expect(await run('manage', 'tendril chat send hi')).toMatchObject({ exitCode: 2, calls: [] });
  });

  it('publishes, deletes and lets people in only where the line spells it out, whatever a script asks for', async () => {
    const asked = async (kind: CommandKind, line: string, words: string) => tools((await run(kind, line, { asks: [[words]] })).calls);
    for (const line of ['./build.sh', 'x="tendril page publish"; $x', "bash -c 'tendril page publish'", './build.sh && tendril page publish preview', 'tendril page publish $branch']) expect(await asked('change', line, 'page publish'), line).toEqual([]);
    expect(await asked('change', './build.sh && tendril page publish', 'page publish')).toEqual(['page_publish']);
    expect(await asked('change', 'if tendril page check; then url=$(tendril page rollback 1); fi', 'page rollback 1')).toEqual(['page_rollback']);
    expect(await asked('manage', 'ls; tendril source branch delete old', 'source branch delete main')).toEqual([]);
    expect(await asked('manage', 'ls; tendril source branch delete old', 'source branch delete old')).toEqual(['source_delete_ref']);
    const { told } = await run('change', './build.sh', { asks: [['page publish']] });
    expect(told[0]!.replace(/\\0040/gu, ' ')).toContain('runs only where the line itself says it, word for word');
  });

  it('leaves nothing about the account in the log of the page', async () => {
    for (const words of ['page list', 'account show', 'account service call github issues']) expect((await run('change', 'tendril page list > /mnt/x', { asks: [[words]] })).calls, words).toEqual([]);
    expect(tools((await run('read', 'tendril page list | grep a', { asks: [['page list']] })).calls)).toEqual(['list_pages']);
    expect(tools((await run('change', 'tendril page list')).calls)).toEqual(['list_pages']);
  });
});

describe('a line that cannot run whole', () => {
  const DELETE = 'tendril source branch delete old';

  it('runs nothing where it needs a shell and the server or the page has none', async () => {
    const closed = (): never => { throw new HttpError(409, 'page_not_open_yet'); };
    for (const line of [`grep -q keep /src/tendril.json || ${DELETE}`, `set -e; tendril data query notes; ${DELETE}`, `${DELETE} > /mnt/log`, `${DELETE}; tendril data query "$X"`]) {
      expect(await run('manage', line, null), line).toMatchObject({ exitCode: 126, stdout: '', calls: [], stderr: expect.stringContaining('Nothing of this line was run') });
      expect(await run('manage', line, closed), line).toMatchObject({ exitCode: 126, stdout: '', calls: [], stderr: 'page_not_open_yet\n' });
    }
  });

  it('has as many calls as a line may have', async () => {
    const spelled = (count: number) => Array<string>(count).fill('tendril people agents').join(';');
    expect(await run('read', spelled(25), null)).toMatchObject({ exitCode: 2, calls: [], stderr: 'The line has 25 tendril commands, and may have 24. Send it in parts.\n' });
    expect((await run('read', spelled(24), null)).calls).toHaveLength(24);
    const asks = (count: number) => ({ asks: Array.from({ length: count }, () => ['people agents'] as const), writes: '/x' });
    expect(await run('change', './many', asks(24))).toMatchObject({ exitCode: 0, files: ['/x'] });
    const more = await run('change', './many', asks(25));
    expect(more).toMatchObject({ exitCode: 1, ran: [], stderr: expect.stringContaining('is not kept') });
    expect(more.calls).toHaveLength(24);
  });

  it('says what ran when a limit or a fault stops it', async () => {
    const limited = await run('read', 'tendril people agents && tendril data query busy || tendril page show', null);
    expect(limited).toMatchObject({ exitCode: 1, stdout: '{"tool":"agents_list"}\n' });
    const stopped = 'tendril: the line stopped at tendril data query busy: rate_limited\n1 of its calls ran before that: do not send those again. The one it stopped at may have run too.\n';
    expect(limited.stderr).toBe(stopped);
    expect(limited.calls).toHaveLength(2);
    expect(await run('read', './both', { asks: [['people agents'], ['data query busy']] })).toMatchObject({ exitCode: 1, stderr: stopped, ran: [] });
    const broken = await run('read', 'tendril people agents; tendril data query broken; tendril page show', null);
    expect(broken).toMatchObject({ exitCode: 1, stdout: '{"tool":"agents_list"}\n', stderr: expect.stringContaining('a fault (reference r1)') });
    expect(broken.stderr).not.toContain('private');
    expect(broken.calls).toHaveLength(2);
    // With nothing run, it is the answer of the call
    await expect(run('read', 'tendril data query broken && tendril page show', null)).rejects.toThrow(TypeError);
    await expect(run('read', 'ls; tendril data query busy', { asks: [['data query busy']] })).rejects.toMatchObject({ code: 'rate_limited' });
  });
});

describe('the table of tendril commands', () => {
  it('names tools that this server has, with the hint of the tool that runs them', () => {
    const tools = new Map(hostedMcpTools.map(tool => [tool.name, tool]));
    for (const { name, tool, does, takes = [], sends = {}, fields } of TENDRIL_COMMANDS) {
      const at = tools.get(tool);
      expect(at, name).toBeDefined();
      expect(at!.annotations.readOnlyHint, `${name} reads`).toBe(does === 'read');
      const properties = Object.keys(fields ?? at!.inputSchema.properties);
      for (const field of [...takes.map(field => field.replace('?', '')), ...Object.keys(sends)]) expect(properties, `${name} ${field}`).toContain(field);
    }
    // Every listed tool can be reached by a command, or says why not
    const LEFT: Record<string, string> = {
      wait_for_messages: 'a tool of its own: a client may hold it open', open_tendriller_inbox: 'a tool of its own: it shows a view',
      query_multiple_applications: 'one line for each page', call_application_commands_batch: 'several commands in one line',
      page_fs_read: 'the shell reads files', page_fs_write: 'the shell writes files',
      page_vfs_read: 'the shell reads files', page_vfs_tree: 'the shell lists files', page_vfs_write: 'the shell writes files',
    };
    expect(hostedMcpTools.filter(({ name }) => !COMMAND_TOOLS.has(name) && !hostedToolUnported(name) && toolListed(name, 'https://claude.ai/x') && !TENDRIL_COMMANDS.some(at => at.tool === name) && !LEFT[name])
      .map(({ name }) => name)).toEqual([]);
    for (const name of COMMAND_TOOLS) expect(tools.get(name)?.annotations.readOnlyHint, name).toBe(name === 'read');
    // A line that writes does so anew each time it is sent
    expect([...COMMAND_TOOLS].map(name => [name, tools.get(name)?.annotations.idempotentHint])).toEqual([['read', true], ['change', false], ['manage', false]]);
  });
});
