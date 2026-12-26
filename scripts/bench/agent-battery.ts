#!/usr/bin/env node
// An agent's working day on a Desktop, over MCP and nothing else: it connects as a guest, looks
// around, changes the system, writes and tests software, runs into a second agent, and does what agents do by accident
// (endless loops, floods, deleting too much). Every step says what must come back; the run prints the time of each.
//   node scripts/bench/agent-battery.ts --url <page url> [--only text] [--json out.json] [--local]
// It connects with `tendril mcp-stdio --url <page>`, which joins the page from this computer and runs the commands here.
// The `address` steps go to the page's own address (<page>/_tendril/mcp), where Tendriller's server answers: it reads and
// writes files and talks, and runs no commands.
// The page must take anonymous writes (a disposable Shared VM). Everything is written below /mnt/shared/agent-battery,
// except the steps that change the machine itself (theme, database, a package).
import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ownedTempDir } from '../lib/owned-temp-dir.ts';

type RpcFn = (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;

interface ToolCallOutcome {
  failed: boolean;
  data: Record<string, unknown> | null;
  text: string;
}

interface ShellOutcome extends ToolCallOutcome {
  code: number | null;
  out: string;
  err: string;
  reason: unknown;
}

interface AgentHandle {
  label: string;
  rpc: RpcFn;
  call(name: string, args?: Record<string, unknown>): Promise<ToolCallOutcome>;
  sh(cmd: string, more?: Record<string, unknown>): Promise<ShellOutcome>;
  fs(op: string, path: string, more?: Record<string, unknown>): Promise<ToolCallOutcome>;
}

const { values } = parseArgs({ options: { url: { type: 'string' }, only: { type: 'string' }, json: { type: 'string' }, local: { type: 'boolean' } } });
if (!values.url) throw Error('--url <page url> is missing');
const targetUrl = values.url;
if (values.local) { // a page of scripts/bench/desktop-host.ts: *.localhost and the fixture's certificate
  const [{ setGlobalDispatcher }, { createLocalDispatcher }] = await Promise.all([import('undici'), import('../first-app-fixture.ts')]);
  setGlobalDispatcher(createLocalDispatcher());
}
const address = new URL('_tendril/mcp', targetUrl.endsWith('/') ? targetUrl : `${targetUrl}/`);

/** The page's own address: one guest per MCP session. */
function overHttp(): RpcFn {
  let session: string | null = null;
  let id = 0;
  return async (method, params) => {
    for (;;) {
      const response = await fetch(address, {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        signal: AbortSignal.timeout(300_000),
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(session ? { 'Mcp-Session-Id': session } : {}),
        },
      });
      session = response.headers.get('Mcp-Session-Id') ?? session;
      if (response.status === 429) {
        slowed++;
        await response.body?.cancel();
        await new Promise((done) => setTimeout(done, 1000 * Number(response.headers.get('Retry-After') ?? 5)));
        continue;
      }
      const text = await response.text();
      const line = text.startsWith('{') ? text : text.split('\n').filter((l) => l.startsWith('data:')).at(-1)?.slice(5);
      if (!line) throw Error(`HTTP ${response.status} ${text.slice(0, 300)}`);
      const answer = JSON.parse(line) as { error?: { code?: unknown; message?: string } | string; result?: Record<string, unknown> };
      if (answer.error) {
        if (typeof answer.error === 'string') throw Error(answer.error);
        throw Error(`${answer.error.code ?? ''} ${answer.error.message ?? ''}`);
      }
      return answer.result ?? {};
    }
  };
}

/** The CLI's MCP server, one process and home directory per guest. */
function overCli(): RpcFn {
  const home = ownedTempDir('agent-battery-');
  const server = spawn(
    process.execPath,
    [fileURLToPath(new URL('../../tools/cli/bin/tendril.ts', import.meta.url)), 'mcp-stdio', '--url', targetUrl, ...(values.local ? ['--local'] : [])],
    {
      cwd: home,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, XDG_STATE_HOME: home, XDG_CACHE_HOME: home },
      stdio: ['pipe', 'pipe', 'inherit'],
    },
  );
  servers.push(server);
  const waiting = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (err: Error) => void }>();
  let id = 0;
  createInterface({ input: server.stdout }).on('line', (line) => {
    const answer = JSON.parse(line) as { id: number; error?: { code?: unknown; message?: string }; result?: Record<string, unknown> };
    const settle = waiting.get(answer.id);
    waiting.delete(answer.id);
    if (answer.error) settle?.reject(Error(`${answer.error.code} ${answer.error.message}`));
    else settle?.resolve(answer.result ?? {});
  });
  server.on('exit', (code) => {
    for (const { reject } of waiting.values()) reject(Error(`tendril mcp-stdio ended with ${code}`));
    waiting.clear();
  });
  return (method, params) =>
    new Promise((resolve, reject) => {
      if (server.exitCode !== null) {
        reject(Error(`tendril mcp-stdio ended with ${server.exitCode}`));
        return;
      }
      waiting.set(++id, { resolve, reject });
      server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
}

/** One guest and what it does. */
function agent(label: string, rpc: RpcFn = overCli()): AgentHandle {
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolCallOutcome> => {
    const result = await rpc('tools/call', { name, arguments: args });
    const content = Array.isArray(result.content) ? (result.content as Array<{ text?: string }>) : [];
    const text = content.map((part) => part.text ?? '').join('\n');
    let data = result.structuredContent as Record<string, unknown> | null | undefined;
    if (data === undefined) {
      try { data = JSON.parse(text) as Record<string, unknown>; } catch { data = null; }
    }
    return { failed: result.isError === true, data: data ?? null, text };
  };
  return {
    label,
    rpc,
    call,
    /** Run a command; its exit code, output and errors, whatever wraps them. */
    async sh(cmd, more = {}) {
      const answer = await call('page_os_exec', { cmd, cwd: ROOT, ...more });
      const run = ((answer.data?.result ?? answer.data) ?? {}) as { exitCode?: number; stdout?: unknown; stderr?: unknown };
      return {
        ...answer,
        code: run.exitCode ?? null,
        out: String(run.stdout ?? ''),
        err: String(run.stderr ?? (answer.failed ? answer.text : '')),
        reason: answer.data?.reason ?? answer.data?.rejectionCode ?? null,
      };
    },
    fs: (op, path, more = {}) => call(['read', 'list', 'symbols', 'search'].includes(op) ? 'page_fs_read' : 'page_fs_write', { op, path, ...more }),
  };
}

const ROOT = '/mnt/shared/agent-battery';
let slowed = 0;
const servers: ChildProcess[] = [];
const ada = agent('Battery Ada');
const bob = agent('Battery Bob');

const steps: Array<{ group: string; name: string; run: () => Promise<unknown> }> = [];
const step = (group: string, name: string, run: () => Promise<unknown>): void => { steps.push({ group, name, run }); };
/** Fails with what came back instead. */
const want = (ok: unknown, got: unknown): void => {
  if (!ok) throw Error(`came back: ${typeof got === 'string' ? got.slice(0, 700) : JSON.stringify(got)?.slice(0, 700)}`);
};
const says = async (who: AgentHandle, cmd: string, out: string | RegExp, code = 0): Promise<ShellOutcome> => {
  const r = await who.sh(cmd);
  want(r.code === code && (out instanceof RegExp ? out.test(r.out) : r.out === out), {
    code: r.code, out: r.out, err: r.err, reason: r.reason, text: r.code === null ? r.text : undefined,
  });
  return r;
};

step('connect', 'initialize and list tools', async () => {
  const i = await ada.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'battery', version: '1' } });
  want((i.serverInfo as { name?: string } | undefined)?.name, i);
  const { tools } = (await ada.rpc('tools/list', {})) as { tools: unknown[] };
  want(tools.length > 10, tools);
});
step('connect', 'announce presence', async () => {
  const r = await ada.call('announce_presence', { label: ada.label, phase: 'running', summary: 'Agent battery' });
  want(!r.failed, r.text);
});
step('connect', 'snapshot of the desktop', async () => {
  const r = await ada.call('desktop_snapshot');
  want(!r.failed && r.text.length > 100, r.text);
});
step('connect', 'first command', async () => {
  const r = await ada.sh('uname -s; whoami; pwd', { cwd: '/mnt/shared' });
  want(r.code === 0 && r.out.includes('/mnt/shared'), r);
});
step('connect', 'the same command again', () => ada.sh('uname -s; whoami; pwd', { cwd: '/mnt/shared' }));
step('connect', 'make a folder to work in', async () => {
  const r = await ada.sh(`mkdir -p ${ROOT} && ls -d ${ROOT}`, { cwd: '/mnt/shared' });
  want(r.out.trim() === ROOT, r);
});

/** Asks until it is so, for a change on its way to the server. */
const soon = async (ask: () => Promise<ToolCallOutcome | ShellOutcome>, right: (r: ToolCallOutcome & Partial<ShellOutcome>) => boolean): Promise<ToolCallOutcome> => {
  let r: (ToolCallOutcome & Partial<ShellOutcome>) | undefined;
  for (let i = 0; i < 20; i++) {
    r = await ask();
    if (right(r)) return r;
    await new Promise((done) => setTimeout(done, 250));
  }
  throw Error(JSON.stringify(r?.data ?? r).slice(0, 700));
};
const guest = agent('Guest', overHttp());
step('address', 'it says what runs commands', async () => {
  const { tools } = (await guest.rpc('tools/list', {})) as { tools: Array<{ name: string }> };
  want(tools.some((tool) => tool.name === 'page_fs_read') && tools.some((tool) => tool.name === 'page_fs_write') && !tools.some((tool) => tool.name === 'page_os_exec'), tools.map((tool) => tool.name).join(' '));
  const r = await guest.call('page_os_exec', { cmd: 'uname -s' });
  want(r.failed && r.data?.code === 'needs_own_device' && /mcp-stdio --url/u.test(r.text), r.text);
});
step('address', 'it reads what a command wrote, and writes on', async () => {
  await says(ada, `mkdir -p ${ROOT}; echo from a command > ${ROOT}/written.txt && cat ${ROOT}/written.txt`, 'from a command\n');
  await soon(() => guest.fs('read', '/shared/agent-battery/written.txt'), (r) => r.data?.content === 'from a command\n');
  const r = await guest.fs('write', '/shared/agent-battery/guest.txt', { content: 'from the guest\n' });
  want(!r.failed, r.text);
  await soon(() => ada.sh('cat guest.txt'), (r) => r.out === 'from the guest\n');
});
step('address', 'it talks', async () => {
  const r = await guest.call('agent_message', { text: 'Hello from the address', listenAfter: false, expectReply: false });
  want(!r.failed, r.text);
});
step('address', 'a file outside the drive takes a program, and it says so', async () => {
  const r = await guest.fs('read', '/proc/version');
  want(r.failed && r.data?.code === 'needs_own_device', r.text);
});

step('files', 'write, read and edit with page_fs_read/page_fs_write', async () => {
  let r = await ada.fs('write', '/shared/agent-battery/a.txt', { content: 'one\ntwo\n' });
  want(!r.failed, r.text);
  r = await ada.fs('edit', '/shared/agent-battery/a.txt', { oldText: 'two', newText: 'zwei' });
  want(!r.failed, r.text);
  r = await ada.fs('read', '/shared/agent-battery/a.txt');
  want(r.data?.content === 'one\nzwei\n', r.text);
});
step('files', 'an edit whose text is not there is refused', async () => {
  const r = await ada.fs('edit', '/shared/agent-battery/a.txt', { oldText: 'nowhere', newText: 'x' });
  want(r.failed, r.text);
  await says(ada, 'cat a.txt', 'one\nzwei\n');
});
step('files', 'a write on a version somebody else changed is refused', async () => {
  const read = await ada.fs('read', '/shared/agent-battery/a.txt');
  const version = read.data?.version;
  want(version, read.text);
  let r = await bob.fs('write', '/shared/agent-battery/a.txt', { content: 'bob\n' });
  want(!r.failed, r.text);
  r = await ada.fs('write', '/shared/agent-battery/a.txt', { content: 'ada\n', expectedVersion: version });
  want(r.failed || r.data?.ok === false, r.text);
  await says(ada, 'cat a.txt', 'bob\n');
});
step('files', 'expectedVersion null writes only a file that is not there', async () => {
  const r = await ada.fs('write', '/shared/agent-battery/a.txt', { content: 'overwritten\n', expectedVersion: null });
  want(r.failed || r.data?.ok === false, r.text);
  await says(ada, 'cat a.txt', 'bob\n');
});
step('files', '300 files with one command', () => says(ada, 'mkdir many; for i in $(seq 1 300); do echo "line $i" > many/f$i.txt; done; ls many | wc -l; cat many/* | wc -l', /^\s*300\n\s*300\n$/u));
step('files', 'search and replace across them', () => says(ada, "sed -i 's/line/row/' many/*.txt; grep -rl 'row' many | wc -l", /^\s*300\n$/u));
step('files', 'the others see them', () => says(bob, 'ls many | wc -l; tail -n1 many/f300.txt', /^\s*300\nrow 300\n$/u));
step('files', 'pack, delete, unpack', () => says(ada, 'tar czf many.tgz many && rm -rf many && tar xzf many.tgz && ls many | wc -l && rm -rf many many.tgz && ls', /^\s*300\na\.txt\n$/u));

step('git', 'a repository with a branch and a merge', () => says(ada, `mkdir repo && cd repo && git init -q -b main . && git config user.name Ada && git config user.email ada@example.test && echo a > a && git add . && git commit -q -m first && git checkout -q -b topic && echo b > b && git add b && git commit -q -m topic && git checkout -q main && git merge -q topic; git log --format=%s | sort | tr '\\n' ' '; git status --short | wc -l`, /^first topic\s+0\n$/u));
step('git', 'a diff an agent would read', () => says(ada, 'cd repo && echo changed > a && git diff', /-a\n\+changed/u));

step('python', 'a project whose test fails, then passes', async () => {
  await says(ada, `mkdir -p py && cd py && cat > calc.py <<'E'\ndef add(a, b): return a - b\nE\ncat > test_calc.py <<'E'\nimport unittest, calc\nclass T(unittest.TestCase):\n    def test_add(self): self.assertEqual(calc.add(2, 3), 5)\nE\npython3 -m unittest -q test_calc`, /.*/su, 1);
  const r = await ada.fs('edit', '/shared/agent-battery/py/calc.py', { oldText: 'a - b', newText: 'a + b' });
  want(!r.failed, r.text);
  await says(ada, 'cd py && python3 -m unittest -q test_calc && echo passed', /passed\n$/u);
});
step('python', 'a script over data', () => says(ada, `python3 - <<'E'\nimport json, collections, csv, io\nrows = list(csv.DictReader(io.StringIO("k,v\\na,1\\nb,2\\na,3\\n")))\nt = collections.Counter()\nfor r in rows: t[r["k"]] += int(r["v"])\nprint(json.dumps(t, sort_keys=True))\nE`, '{"a": 4, "b": 2}\n'));
step('node', 'a module and a script', () => says(ada, `mkdir -p js && cd js && echo 'export const twice = n => 2 * n' > lib.mjs && echo 'import { twice } from "./lib.mjs"; console.log(twice(21))' > main.mjs && node main.mjs`, '42\n'));
step('c', 'compile and run', () => says(ada, `mkdir -p c && cd c && printf '#include <stdio.h>\\nint main(int n, char **v) { printf("%%d args\\\\n", n - 1); return n > 2 ? 3 : 0; }\\n' > m.c && cc -O2 m.c -o m && ./m x && ./m x y; echo $?`, '1 args\n2 args\n3\n'));
step('c', 'an error names file and line', () => says(ada, `cd c && echo 'int main(void) { return x; }' > bad.c && cc bad.c -o bad 2>&1 | head -1`, /bad\.c:1:\d+: error/u));
step('c', 'make builds what changed', () => says(ada, `cd c && printf 'm: m.c\\n\\tcc -O2 m.c -o m\\n' > Makefile && touch m.c && make -s && make`, /up to date/u));
step('sql', 'a database file', () => says(ada, `sqlite3 t.db 'create table t(k, v); insert into t values (1, 2), (3, 4)'; sqlite3 t.db 'select sum(v) from t'`, '6\n'));
// Each command is one entry: what it wrote to the shared database is there for the next one
step('sql', 'the shared database', async () => {
  await says(ada, 'sqlite3 /db/main.sqlite "create table if not exists battery(n integer); insert into battery values (7); select count(*) > 0 from battery"', '1\n');
  await says(ada, 'sqlite3 /db/main.sqlite "select count(*) > 0 from battery"', '1\n');
});

step('machine', 'edit the app and build it', async () => {
  const r = await ada.fs('read', '/shared/app/page.tsx');
  want(!r.failed && String(r.data?.content ?? '').length > 0, r.text);
  await says(ada, 'cp /mnt/shared/app/page.tsx app.tsx && tendril-build transpile app.tsx -o app.mjs && test -s app.mjs && echo built', /built\n$/u);
});
step('machine', 'a syntax error in it is reported', async () => {
  const r = await ada.sh(`echo 'const x: = 1' > broken.tsx; tendril-build transpile broken.tsx -o broken.mjs`);
  want(r.code !== 0 && r.code !== null && /broken\.tsx|[Uu]nexpected/u.test(r.err + r.out), r);
});
step('machine', 'read processes, topics and sources', () => says(ada, 'ls /proc | head -3 >/dev/null && ls /sys/topics | wc -l && head -c 40 /src/page.mjs | wc -c', /^\s*\d+\n\s*40\n$/u));
step('machine', 'open a window for everybody', async () => {
  const r = await ada.call('desktop_open_app', { app: 'terminal' });
  want(!r.failed, r.text);
});
step('machine', 'draw', async () => {
  const o = await ada.call('desktop_open_app', { app: 'excalidraw' });
  want(!o.failed, o.text);
  const r = await ada.call('desktop_draw_excalidraw', { shapes: [{ type: 'rectangle', x: 0, y: 0, width: 100, height: 50 }] });
  want(!r.failed, r.text);
});
step('machine', 'try something on a fork first', async () => {
  const r = await ada.call('page_fork_and_test', { cmd: `rm -rf ${ROOT}/repo; ls ${ROOT}` });
  want(!r.failed, r.text);
  await says(ada, 'test -d repo && echo kept', 'kept\n');
});

step('together', 'both append to one file at once', async () => {
  await ada.sh(': > log.txt');
  const runs = await Promise.all([ada, bob, ada, bob].map((who, i) => who.sh(`echo ${who === ada ? 'ada' : 'bob'}-${i} >> log.txt`)));
  want(runs.every((r) => r.code === 0), runs.map((r) => [r.code, r.reason, r.err]));
  await says(ada, 'sort log.txt', 'ada-0\nada-2\nbob-1\nbob-3\n');
});
step('together', "the page's own address shows that, or says that something is missing", async () => {
  const r = await guest.fs('read', '/shared/agent-battery/log.txt');
  want(/needs_own_device|does not show the newest/u.test(r.text) || /bob-3/u.test(String(r.data?.content ?? '')), r.text);
  const said = await guest.call('agent_message', { text: 'Still here', listenAfter: false, expectReply: false });
  // Nobody can write from a device whose copy of the page ends early; the refusal says what to use
  want(!said.failed || /needs_own_device.*tendril mcp-stdio/su.test(said.text), said.text);
});
step('together', 'the same operation sent twice happens once', async () => {
  const operationId = `battery-${Date.now()}`;
  await ada.sh('echo once >> once.txt', { operationId });
  await ada.sh('echo once >> once.txt', { operationId });
  await says(ada, 'cat once.txt', 'once\n');
});
step('together', 'a message', async () => {
  const r = await ada.call('agent_message', { text: 'Battery at work', listenAfter: false, expectReply: false });
  want(!r.failed, r.text);
});

step('accidents', 'an endless loop ends and says so', async () => {
  const r = await ada.sh('while true; do :; done');
  want(r.code !== 0 && /fuel|limit|long|time|stopp/iu.test(r.text), r.text);
});
step('accidents', 'an endless Python loop too', async () => {
  const r = await ada.sh(`python3 -c 'while True: pass'`);
  want(r.code !== 0 && /fuel|limit|long|time|stopp/iu.test(r.text), r.text);
});
step('accidents', 'too much memory', async () => {
  const r = await ada.sh(`python3 -c 'x = bytearray(1 << 30)' 2>&1 | tail -1`);
  want(/MemoryError/u.test(r.out + r.err), r.text);
});
step('accidents', 'a flood of output is cut, not lost', async () => {
  const r = await ada.sh('seq 1 400000');
  want(r.out.startsWith('1\n2\n'), r.text);
});
step('accidents', 'an unknown command, a missing file, a bad flag', async () => {
  await says(ada, 'nosuchcommand', '', 127);
  await says(ada, 'cat nosuchfile', '', 1);
  const r = await ada.sh('ls --nosuchflag');
  want(r.code !== null && r.code > 0 && r.err.length > 0, r);
});
step('accidents', 'waiting for input that never comes', async () => {
  const r = await ada.sh('read x; echo "got [$x] $?"');
  want(r.out === 'got [] 1\n', r);
});
step('accidents', 'a file of 20 MB', () => says(ada, `head -c 20000000 /dev/zero > big.bin && ls -l big.bin | awk '{print $5}' && rm big.bin`, '20000000\n'));
step('accidents', 'the machine still works for both', async () => {
  await says(ada, 'echo still here > alive && cat alive', 'still here\n');
  await says(bob, 'cat alive', 'still here\n');
});
step('accidents', 'clean up', () => says(ada, `cd .. && rm -rf agent-battery && ls -d agent-battery 2>/dev/null | wc -l`, /^\s*0\n$/u));

const results: Array<{ group: string; name: string; ok: boolean; ms: number; problem: string | null }> = [];
for (const { group, name, run } of steps) {
  if (values.only && group !== 'connect' && !`${group} ${name}`.includes(values.only)) continue;
  const started = performance.now();
  let problem: string | null = null;
  try {
    await run();
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
  }
  const ms = Math.round(performance.now() - started);
  results.push({ group, name, ok: !problem, ms, problem });
  console.log(`${problem ? 'FAIL' : 'ok  '} ${String(ms).padStart(6)} ms  ${group}: ${name}${problem ? `\n       ${problem}` : ''}`);
}
const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length} of ${results.length} steps came back as they must; ${Math.round(results.reduce((sum, r) => sum + r.ms, 0) / 1000)} s; told to wait ${slowed} times`);
if (values.json) writeFileSync(values.json, JSON.stringify(results, null, 1));
for (const server of servers) server.stdin?.end();
process.exitCode = failed.length ? 1 : 0;
