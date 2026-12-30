// The lines of the command tools `read`, `change` and `manage` (src/mcp-commands.ts), on a page made up here.
import { describe, expect, it } from 'vitest';
import { TENDRIL_COMMANDS, type CommandKind } from '../../contract/tendril-commands.ts';
import { HttpError } from '../src/http';
import { COMMAND_TOOLS, runCommandLine, type CommandHost } from '../src/mcp-commands';
import { hostedMcpTools, hostedToolUnported } from '../src/mcp-gateway';
import { toolListed } from '../src/mcp-tool-list';

const STATE = '\u001etendril-state\u001e';
const schemaOf = (name: string) => hostedMcpTools.find(tool => tool.name === name)?.inputSchema ?? null;

type Shell = (cmd: string, stdin: string | undefined) => { out?: string; code?: number; writes?: string; exits?: boolean };

/** Run `line`; `shell` answers for the page's shell, as its output, exit code and whether it writes. Null: no shell. */
async function run(kind: CommandKind, line: string, shell: Shell | null = () => ({}), page = true) {
  const calls: unknown[] = [], ran: string[] = [];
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
    shell: shell && (async ({ cmd, stdin, keep }) => {
      const { out = '', code = 0, writes, exits } = shell(cmd, stdin);
      ran.push(`${cmd.replace(/\n__tendril=[\s\S]*$/u, ' …')}${stdin === undefined ? '' : ` < ${JSON.stringify(stdin)}`}`);
      return { exitCode: code, stdout: out + (cmd.includes('declare -p') && !exits ? `${STATE}\u001e0 \u001edeclare -x USER="user"\ndeclare -- X="1"\n` : ''), stderr: '', cwd: '/src', changes: writes !== undefined, files: writes ? [writes] : [], kept: keep && writes !== undefined };
    }),
  };
  return { ...await runCommandLine(kind, { line }, host), calls, ran };
}

describe('a line of a command tool', () => {
  it('goes to the shell as it stands, with its folder and files', async () => {
    expect(await run('change', 'sed -i s/a/b/ x.ts; echo ok', () => ({ out: 'ok\n', writes: '/x.ts' }))).toMatchObject({ exitCode: 0, stdout: 'ok\n', stderr: '', cwd: '/src', files: ['/x.ts'], ran: ['sed -i s/a/b/ x.ts; echo ok'] });
  });

  it('passes output from tendril to the shell and back', async () => {
    const { stdout, ran, calls } = await run('change', 'tendril source read a.ts | wc -l | tendril data run count - > /mnt/o', (cmd, stdin) => ({ out: cmd.startsWith('wc') ? '2\n' : stdin ?? '' }));
    expect(ran).toEqual(['wc -l … < "one\\ntwo\\n"', '"{\\"tool\\":\\"call_application_command\\"}\\n"'].map((text, index) => index ? `cat > /mnt/o < ${text}` : text).map((text, index) => index ? expect.stringContaining('cat > /mnt/o') : text));
    expect(calls).toEqual([['source_read', { path: 'a.ts', applicationId: 'f'.repeat(64) }], ['call_application_command', { command: 'count', input: 2, applicationId: 'f'.repeat(64), operationId: expect.stringMatching(/^mcp\./u) }]]);
    expect(stdout).toBe('{"tool":"call_application_command"}\n');
  });

  it('keeps variables and the last exit code from one part to the next', async () => {
    const { ran, calls } = await run('read', 'X=1; tendril data query "$X"; echo $X', cmd => cmd.includes('printf \'%s\u001e\'') ? { out: 'data\u001equery\u001e1\u001e' } : {});
    expect(calls).toEqual([['query_application', { input: null, query: '1', applicationId: 'f'.repeat(64) }]]);
    expect(ran[1]).toMatch(/^declare -- X="1"\n\(exit 0\)\nprintf/u);
    expect(ran[2]).toBe('declare -- X="1"\n(exit 0)\necho $X');
  });

  it('follows && and || on what each command came to, and ends at exit', async () => {
    const refused = await run('read', 'tendril data query refused && tendril page show || tendril people agents');
    expect(refused.calls.map(call => (call as string[])[0])).toEqual(['query_application', 'agents_list']);
    expect(refused).toMatchObject({ exitCode: 0, stderr: 'tendril: The owner did not approve that. (operation_not_approved)\n' });
    expect(await run('read', 'tendril page check && tendril page show')).toMatchObject({ exitCode: 1, calls: [['page_check', expect.anything()]], stdout: expect.stringContaining('page.ts') });
    expect((await run('read', 'exit 4; tendril page show', () => ({ code: 4, exits: true }))).calls).toEqual([]);
    expect(await run('read', 'tendril data query refused 2>&1 | grep -c owner', (_cmd, stdin) => ({ out: stdin?.includes('owner') ? '1\n' : '0\n' }))).toMatchObject({ stdout: '1\n', stderr: '' });
  });

  it('changes nothing from the read tool, and deletes only from manage', async () => {
    expect(await run('read', 'echo a > /mnt/a', () => ({ writes: '/a' }))).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('this tool only reads'), });
    expect(await run('read', 'tendril chat send hi')).toMatchObject({ exitCode: 2, calls: [], stderr: expect.stringContaining('change tool') });
    expect(await run('change', 'tendril page archive')).toMatchObject({ exitCode: 2, calls: [], stderr: expect.stringContaining('manage tool') });
    expect((await run('manage', 'tendril page archive')).calls).toEqual([['archive_page', { page: 'aaaaaaaaaaaa' }]]);
    expect(await run('manage', 'tendril chat send hi')).toMatchObject({ exitCode: 2, calls: [] });
  });

  it('leaves the limits of a connection to its caller, and explains tendril in a loop', async () => {
    await expect(run('read', 'tendril data query busy')).rejects.toMatchObject({ code: 'rate_limited' });
    expect(await run('read', 'tendril a "b')).toMatchObject({ exitCode: 2, stderr: expect.stringContaining('without its end') });
    expect(await run('read', 'tendril help data', undefined, false)).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('tendril data sql') });
  });
});

describe('a line that cannot run whole', () => {
  const DELETE = 'tendril source branch delete old';

  it('runs nothing where it needs a shell and the server has none', async () => {
    for (const line of [`grep -q keep /src/tendril.json || ${DELETE}`, `set -e; tendril data query notes; ${DELETE}`, `${DELETE} > /mnt/log`, `${DELETE}; tendril data query "$X"`]) {
      expect(await run('manage', line, null), line).toMatchObject({ exitCode: 126, stdout: '', calls: [], stderr: expect.stringContaining('Nothing of this line was run') });
    }
    // tendril commands alone need none, piped into each other too
    expect((await run('change', 'tendril data query a && tendril data query b | tendril chat send - 2>/dev/null', null)).calls).toHaveLength(3);
  });

  it('runs nothing after a part the shell did not run', async () => {
    const closed: Shell = () => { throw new HttpError(409, 'page_not_open_yet'); };
    for (const line of [`grep -q keep f || ${DELETE}`, `set -e; ${DELETE}`, `tendril data query "$X" || ${DELETE}`]) {
      expect(await run('manage', line, closed), line).toMatchObject({ exitCode: 126, calls: [] });
    }
    // Nor after a word the shell could not say, which ends a script
    expect(await run('manage', `tendril data query "\${X:?}" || ${DELETE}`, () => ({ code: 1 }))).toMatchObject({ exitCode: 1, calls: [] });
  });

  it('counts each command of a pipe', async () => {
    const piped = (count: number) => Array<string>(count).fill('tendril people agents').join(' | ');
    expect(await run('read', piped(25), null)).toMatchObject({ exitCode: 2, calls: [], stderr: 'The line has 25 commands, and may have 24. Send it in parts.\n' });
    expect((await run('read', piped(24), null)).calls).toHaveLength(24);
  });

  it('says what ran when a limit or a fault stops it', async () => {
    const limited = await run('read', 'tendril people agents && tendril data query busy || tendril page show', null);
    expect(limited).toMatchObject({ exitCode: 1, stdout: '{"tool":"agents_list"}\n' });
    expect(limited.stderr).toBe('tendril: the line stopped at tendril data query busy: rate_limited\n1 of its calls ran before that: do not send those again. The one it stopped at may have run too.\n');
    expect(limited.calls).toHaveLength(2);
    const broken = await run('read', 'tendril people agents | tendril data query broken; tendril page show', null);
    expect(broken).toMatchObject({ exitCode: 1, stdout: '{"tool":"agents_list"}\n', stderr: expect.stringContaining('a fault (reference r1)') });
    expect(broken.stderr).not.toContain('private');
    expect(broken.calls).toHaveLength(2);
    // With nothing run, it is the answer of the call
    await expect(run('read', 'tendril data query broken && tendril page show', null)).rejects.toThrow(TypeError);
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
