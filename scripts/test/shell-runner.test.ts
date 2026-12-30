// The page's own shell in the shell runner Worker, asked by a session in another Worker as the
// engine asks it (server/src/shell). Both run in workerd, which compiles no WebAssembly at run time.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createWorkerdWasmPlugin } from '@chronolog/peer-session/workerd-plugin';
import { templateFiles, type PageTemplate } from '../../contract/page-template.ts';
import { build } from '../lib/esbuild.ts';
import { noContinuationCompiler } from '../lib/no-compiler.ts';
import { packedEngineModules } from '../packed-engine-modules.ts';
import { buildShellRunner, MAX_MEMORY_BYTES, PROGRAMS } from '../shell-programs.ts';
import { tempDir } from './helpers/temp-dir.ts';

const root = resolve(import.meta.dirname, '../..');

/** Two pages with an OS each, whose sessions run nothing themselves. */
const ENGINE = `
import './server/src/mldsa65.ts';
import './server/src/quickjs.ts';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel';
import { createBuiltinRuntime, createLog, createLogIdentity, LogApplicationSession, LogService, sqliteProvider } from '@chronolog/peer-session/log-service';
import { createOsFromBytes } from '@chronolog/wasm-os/browser';
import { putBlobDag } from '@chronolog/peer-session/kernel';
import { pinnedWasiToolBuilds, putWasiToolPackage } from './node_modules/@chronolog/wasm-os/dist/wasi-package.js';
import { checkPageSource } from './server/src/shell/page-check.ts';
import { runPageShell } from './server/src/shell/run.ts';
import { runCommandLine } from './contract/command-line.ts';
import { putTendrilPackage } from './session/os-tendril-package.ts';
import { shellRunLane } from './server/src/shell/lane.ts';

const bytesOf = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
async function page(env, bytes, tools, image, lanes, name) {
  // Another version of the shell: the same one with an empty custom section
  const shellWasmBytes = name === 'old' ? Uint8Array.from([...bytes, 0, 1, 0]) : bytes;
  const lane = shellRunLane(env.SHELL_RUNNER);
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() }), owner = createLogIdentity();
  const genesis = await createLog(host, { creator: owner, creatorAccountId: 'owner' });
  const builtins = createBuiltinRuntime({ providers: [sqliteProvider({ module: sqliteCasWasm })], prefetch: false });
  const open = () => LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0, builtins, prefetch: false,
    derive: { policy: { mode: 'trust', trustedSigners: '*', threshold: 1 }, runLane: lane } });
  const app = await open();
  lanes.push(lane);
  await app.sync();
  const std = await seedStandardModules(app.cas);
  await app.session.bindTopic({ topic: 'vfs', module: std['chronolog/vfs'], imports: std, config: { takesFrom: ['os/*', 'procs', 'procs/*', 'proc-tree/*'], clockBehindMs: 86_400_000 } });
  const packages = { tendril: await putTendrilPackage(app.cas) };
  for (const text of image.builds) await putBlobDag(app.cas, bytesOf(text), 'public');
  for (const [tool, text] of Object.entries(tools)) {
    const wasmBytes = bytesOf(text), limits = { maxMemoryBytes: ${MAX_MEMORY_BYTES} };
    packages[tool] = (await putWasiToolPackage(app.cas, { name: tool, version: '1', wasmBytes, limits, builds: await pinnedWasiToolBuilds(image.index, wasmBytes, limits) })).ref;
  }
  await createOsFromBytes(app, { name: 'dev', drive: 'vfs', shellWasmBytes, packages });
  return { app, open };
}
export default {
  async fetch(request, env) {
    const { shell, tools, image, runs, source, release, list } = await request.json();
    if (list) return Response.json(await env.SHELL_RUNNER.templates());
    if (release) {
      const { ok, built } = await env.SHELL_RUNNER.build(new Map(Object.entries(source).map(([path, text]) => [path, new TextEncoder().encode(text)])), release);
      return Response.json({ ok, files: Object.fromEntries((built?.entries ?? []).map(({ path, bytes }) => [path, new TextDecoder().decode(bytes)])) });
    }
    if (source) return Response.json(await checkPageSource(env.SHELL_RUNNER, { commitSha: 'c', files: new Map(Object.entries(source).map(([path, text]) => [path, new TextEncoder().encode(text)])) }));
    const bytes = bytesOf(shell), pages = {}, lanes = [];
    const answers = [];
    for (const together of runs) answers.push(...await Promise.all(together.map(async ([name, cmd, options]) => {
      const at = await (pages[name] ??= page(env, bytes, tools, image, lanes, name));
      // As the engine does for each call: a new session, which has only what the log gives it
      if (options?.anew) { await at.app.close(); at.app = await at.open(); await at.app.sync(); }
      const app = at.app, calls = [], seenFiles = [];
      let shellRuns = 0;
      const shell = input => { shellRuns++; return runPageShell(app, { topic: 'os/dev', timeoutMs: 20_000, ...input }); };
      // As a line of the connector's command tool \`kind\`, whose calls answer with what they were given
      if (options?.kind) return { ...await runCommandLine(options.kind, { line: cmd }, { page: { pageId: 'aaaaaaaaaaaa', applicationId: 'f' }, shell, refusal: () => null, fault: String,
        schemaOf: () => ({ properties: { applicationId: {}, title: { type: 'string' }, description: { type: 'string' }, query: { type: 'string' }, input: {}, branch: { type: 'string' } } }),
        call: async (tool, { applicationId, ...args }) => {
          calls.push(args.branch === undefined ? tool : tool + ' ' + args.branch);
          if (options.readVfs) {
            const read = await app.query('vfs', { query: 'readRange', arguments: { path: options.readVfs, encoding: 'utf8' } }).catch(() => null);
            seenFiles.push(typeof read?.text === 'string' ? read.text.trim() : null);
          }
          return { value: args.query === 'no' || tool === 'page_check' ? { ok: false } : tool === 'report_feedback' ? args.description : args, text: null };
        } }), calls, shellRuns, seenFiles };
      try { return await shell({ cmd, keep: true, ...options }); }
      catch (error) { return { error: String(error?.message ?? error), code: error?.code ?? null, stops: app.session.interruptedFolds.size }; }
    })));
    for (const at of Object.values(pages)) await (await at).app.close();
    for (const lane of lanes) lane.close();
    return Response.json(answers);
  },
};
`;

interface PageCheck { ok: boolean; problems: { path: string; line?: number; code: string }[]; files?: { path: string }[] }
interface Answer { exitCode?: number; stdout?: string; stderr?: string; cwd?: string; changes?: boolean; files?: string[]; kept?: boolean; error?: string; code?: string | null; stops?: number; calls?: string[]; shellRuns?: number; seenFiles?: (string | null)[] }

test('the runner has the programs of the image that a page gets, with their limits', () => {
  const { packages } = JSON.parse(readFileSync(join(root, 'node_modules/@chronolog/wasm-os-nixpkgs/preinstalled.json'), 'utf8')) as {
    packages: { commands: { name: string; sha256: string; limits?: { maxMemoryBytes?: number } }[] }[] };
  const commands = packages.flatMap(at => at.commands);
  for (const [name, path] of Object.entries(PROGRAMS)) {
    if (!path.includes('wasm-os-nixpkgs')) continue;
    const command = commands.find(at => at.name === name);
    assert.equal(command?.sha256, createHash('sha256').update(readFileSync(join(root, 'node_modules', path))).digest('hex'), name);
    assert.equal(command?.limits?.maxMemoryBytes ?? MAX_MEMORY_BYTES, MAX_MEMORY_BYTES, name);
  }
});

test('a page\'s shell runs in the runner Worker, for each page apart', { timeout: 240_000 }, async t => {
  const directory = tempDir(t, 'shell-runner-'), runner = join(directory, 'runner'), out = join(directory, 'engine');
  const assets = await buildShellRunner(root, runner);
  const entry = join(root, `.workerd-shell-entry-${process.pid}.mjs`), wasm = new Set<string>();
  await writeFile(entry, ENGINE);
  try {
    await build({
      entryPoints: [entry], outfile: join(out, 'worker.mjs'), bundle: true, platform: 'browser',
      conditions: ['workerd', 'worker', 'browser', 'import', 'default'], format: 'esm', target: 'es2022', external: ['cloudflare:workers', 'node:*'], logLevel: 'error',
      plugins: [createWorkerdWasmPlugin({ outDir: out, rootDir: root, onAsset: asset => wasm.add(asset) }), noContinuationCompiler],
    });
  } finally { await rm(entry, { force: true }); }
  await writeFile(join(out, 'wasm-assets.json'), JSON.stringify([...wasm].sort()));
  const compatibility = { compatibilityDate: '2026-11-01', compatibilityFlags: ['nodejs_compat'] };
  const host = new Miniflare({ ...convertV4MiniflareOptions({ workers: [
    { name: 'engine', ...await packedEngineModules(out), ...compatibility, serviceBindings: { SHELL_RUNNER: { name: 'runner', entrypoint: 'ShellRunner' } } },
    { name: 'runner', modulesRoot: runner, ...compatibility, modules: [
      { type: 'ESModule', path: join(runner, 'worker.mjs') },
      ...assets.wasm.map(name => ({ type: 'CompiledWasm' as const, path: join(runner, name) })),
      ...assets.data.map(name => ({ type: 'Data' as const, path: join(runner, name) })),
    ] },
  ] }), resourceTmpPath: join(directory, 'tmp'), enableDevRegistry: false, logRequests: false });
  t.after(() => host.dispose());
  const shell = readFileSync(join(root, 'node_modules/@chronolog/wasm-os/artifacts/chronolog-shell.wasm')).toString('base64');
  // The programs that stand beside the shell in a page's image, as packages of its OS
  const tools = Object.fromEntries(Object.entries(PROGRAMS).filter(([name]) => name !== 'sh').map(([name, path]) => [name, readFileSync(join(root, 'node_modules', path)).toString('base64')]));
  // jq, rg and fd come with the build that the image made of them, which is another than the runner's
  const nix = join(root, 'node_modules/@chronolog/wasm-os-nixpkgs'), index = JSON.parse(readFileSync(join(nix, 'tool-builds.json'), 'utf8')) as { programs: Record<string, { tool: string; root: string }> };
  const pinned = Object.values(index.programs).filter(({ tool }) => Object.hasOwn(tools, tool));
  assert.deepEqual(pinned.map(({ tool }) => tool).sort(), ['fd', 'jq', 'rg']);
  const image = { index, builds: pinned.map(({ root: hash }) => readFileSync(join(nix, 'artifacts/tool-builds', `${hash}.wasm`)).toString('base64')) };
  const ask = async (...runs: (readonly [page: string, cmd: string, options?: object])[][]): Promise<Answer[]> =>
    await (await host.dispatchFetch('http://engine/', { method: 'POST', body: JSON.stringify({ shell, tools, image, runs }) })).json() as Answer[];

  // Pipes, a file that stays, git, a subshell in the background
  const ran = (stdout: string, rest: Partial<Answer> = {}): Answer => ({ exitCode: 0, stdout, stderr: '', cwd: '/mnt', changes: false, files: [], kept: false, ...rest });
  const [files, ...others] = await ask(
    [['a', "printf 'a\\nb\\n' > /mnt/x.txt; grep -n b /mnt/x.txt | sed s/b/c/"]],
    [['a', 'cat /mnt/x.txt | wc -l']],
    [['a', 'for i in 1 2 3; do (echo $i &) ; done; wait']],
    [['a', 'exit 3']],
    [['a', 'cat', { stdin: 'given' }]],
    [['a', 'mkdir -p /mnt/r && cd /mnt/r && git init -q . && echo a > a && git add a && git -c user.name=x -c user.email=x@x commit -qm m && git log --oneline | wc -l']],
    [['a', 'cat a && pwd', { cwd: '/mnt/r' }]],
    // Only looked at: nothing stays
    [['a', 'echo no > /mnt/no.txt && cat /mnt/no.txt', { keep: false }]],
    [['a', 'ls /mnt']],
    [['a', "echo '{\"a\":[1,2]}' | jq -c .a; rg -c b /mnt/x.txt; fd x.txt /mnt"]],
    // Each of the image's own programs, found as the page finds it
    [['a', `cd /tmp; printf 'b\\na\\n' > f; for p in ${Object.keys(PROGRAMS).filter(name => name !== 'sh').join(' ')}; do case $(type $p) in *" is /pkg/$p") ;; *) echo "not /pkg: $p";; esac; done
      grep -c a f; sed s/a/c/ f; awk 'END { print NR }' f; cp f g; echo c >> g; diff f g | tail -1; cmp f f && echo same; diff -u f g > p; patch -s f p; tail -1 f
      tree -i --noreport . | head -2 | tail -1; gzip -k f && gzip -dc f.gz | wc -l; zip -q z.zip f && unzip -p z.zip | wc -l; base64 < f; xxd -p f; which awk`]],
  );
  assert.deepEqual(files, ran('2:c\n', { changes: true, files: ['/mnt/x.txt'], kept: true }));
  const [lines, loop, exits, given, git, inside, looked, listed, programs, tour] = others;
  assert.deepEqual([lines, loop, exits, given], [ran('2\n'), ran('1\n2\n3\n'), ran('', { exitCode: 3 }), ran('given')]);
  assert.deepEqual([git?.stdout, git?.stderr, git?.kept, git?.cwd], ['1\n', '', true, '/mnt/r']);
  assert.equal(inside?.stdout, 'a\n/mnt/r\n');
  assert.deepEqual(looked, ran('no\n', { changes: true, files: ['/mnt/no.txt'] }));
  assert.equal(listed?.stdout, 'r\nx.txt\n');
  assert.deepEqual(programs, ran('[1,2]\n1\n/mnt/x.txt\n'));

  assert.deepEqual([tour?.stdout, tour?.stderr], ['1\nb\nc\n2\n> c\nsame\nc\nf\n3\n3\nYgphCmMK\n620a610a630a\n/pkg/awk\n', '']);

  // What a line leaves is there for the next, whose session is a new one: also what is long to fetch
  const [, small, large] = await ask(
    [['a', 'echo kept > /mnt/k.txt; git init -q /mnt/r; head -c 3000000 /dev/zero | tr "\\0" x > /mnt/big.txt']],
    [['a', 'cat /mnt/k.txt; wc -c < /mnt/big.txt; echo more >> /mnt/k.txt', { anew: true }]],
    [['a', 'cat /mnt/k.txt; ls /mnt', { anew: true }]],
  );
  assert.deepEqual([small?.stdout, small?.files], ['kept\n3000000\n', ['/mnt/k.txt']], JSON.stringify(small));
  assert.equal(large?.stdout, 'kept\nmore\nbig.txt\nk.txt\nr\n', JSON.stringify(large));

  // \`tendril\` anywhere in a line: in a loop, a condition, a pipe, beside others and in a script, with what it is given word for word. Each command runs once, and what
  // comes of it stays with the rest of the line
  const words = "two  words\\\\n%0A%% $x \\t \\\\\\t \"é\"";
  const [, asked, script, refused, long, kept, quiet] = await ask(
    [['a', `cat > /mnt/say.sh <<'END'\n#!/bin/bash\ntendril data query "$1"; echo "$? in the script"\nEND\nchmod +x /mnt/say.sh`]],
    [['a', `x='$x'; for i in 1 2; do tendril data query $i; done; if ! tendril data query no; then echo failed; fi; printf '%s' '${words}' | tendril feedback t - > /mnt/said; tendril feedback '' "a\nb" | tail -1; (tendril data query 3 &); wait`, { kind: 'change' }]],
    [['a', './say.sh "a b" | sed s/query/q/; tendril chat nothing 2>&1; tendril page publish', { kind: 'change', anew: true }]],
    [['a', "bash -c 'tendril page publish'; echo $?", { kind: 'change' }]],
    [['a', 'tendril data query "$(head -c 200000 /dev/zero | tr "\\0" y)" | wc -c', { kind: 'read' }]],
    [['a', 'cat /mnt/said', { anew: true }]],
    [['a', 'tendril data query 1 > /mnt/never', { kind: 'read' }]],
  );
  assert.deepEqual([asked?.exitCode, asked?.stderr, asked?.files, asked?.calls], [0, '', ['/mnt/said'], ['query_application', 'query_application', 'query_application', 'report_feedback', 'report_feedback', 'query_application']], JSON.stringify(asked));
  assert.equal(asked?.stdout, '{"input":null,"query":"1"}\n{"input":null,"query":"2"}\n{"ok":false}\nfailed\nb\n{"input":null,"query":"3"}\n');
  assert.deepEqual([kept?.stdout, kept?.stderr], [`${words}\n`, '']);
  assert.match(script?.stdout ?? '', /^\{"input":null,"q":"a b"\}\n0 in the script\ntendril: There is no tendril chat nothing\. [^\n]*\n\{\}\n$/u);
  assert.deepEqual([script?.stderr, script?.calls, script?.files], ['', ['query_application', 'page_publish'], undefined]);
  // Publishing from a script is not what the line says
  assert.deepEqual([refused?.stdout, refused?.calls], ['2\n', []]);
  assert.match(refused?.stderr ?? '', /only where the line itself says it/u);
  assert.equal(long?.stdout, '200026\n', JSON.stringify(long));
  assert.deepEqual([quiet?.exitCode, quiet?.calls], [1, []]);
  assert.match(quiet?.stderr ?? '', /this tool only reads/u);

  // Edit-then-tendril commits shell mutations before the next top-level tendril command runs (seeing v2, not stale v1)
  // and multi-call chains run each shell segment once (O(N), not O(N²)).
  const [, edited, chained] = await ask(
    [['a', 'echo v1 > /mnt/ver.txt']],
    [['a', 'echo v2 > /mnt/ver.txt && tendril page publish', { kind: 'change', readVfs: '/ver.txt' }]],
    [['a', 'echo a > /mnt/ver.txt && tendril data query 1 && echo b > /mnt/ver.txt && tendril data query 2 && echo c > /mnt/ver.txt && tendril data query 3', { kind: 'change', readVfs: '/ver.txt' }]],
  );
  assert.deepEqual([edited?.exitCode, edited?.calls, edited?.seenFiles, edited?.shellRuns], [0, ['page_publish'], ['v2'], 1], JSON.stringify(edited));
  assert.deepEqual([chained?.exitCode, chained?.calls, chained?.seenFiles, chained?.shellRuns], [0, ['query_application', 'query_application', 'query_application'], ['a', 'b', 'c'], 3], JSON.stringify(chained));

  // Another page sees nothing of it, one after the other and at the same time
  const [, other, first, second] = await ask(
    [['a', 'echo secret-of-a > /mnt/s.txt; cat /mnt/s.txt; export S=secret-of-a']],
    [['b', 'cat /mnt/s.txt; ls /mnt /tmp; env']],
    [['a', 'cat /mnt/s.txt'], ['b', 'ls /mnt | wc -l']],
  );
  assert.equal(JSON.stringify(other).includes('secret-of-a'), false, JSON.stringify(other));
  assert.deepEqual([first?.stdout, second?.stdout], ['secret-of-a\n', '0\n']);

  // A line that guards `page archive` behind a check which fails, as a shell would run it. Each: the line, the
  // operations it reached, and its exit code.
  const failing = 'tendril page check', archive = 'tendril page archive', show = 'tendril page show';
  const guards: (readonly [line: string, calls: string[], exitCode: number])[] = [
    [`set -e; ${failing}; ${archive}`, ['page_check'], 1],
    [`set -e\n${failing}\n${archive}`, ['page_check'], 1],
    [`set -euo pipefail; ${failing} | cat; ${archive}`, ['page_check'], 1],
    [`set -o pipefail; ${failing} | cat && ${archive}`, ['page_check'], 1],
    [`set -e; ${show}; false; ${archive}`, ['describe_application'], 1],
    [`set -e; ${show} | false; ${archive}`, ['describe_application'], 1],
    [`set -e; ${failing} || false; ${archive}`, ['page_check'], 1],
    [`set -e; ${failing} > /tmp/o; ${archive}`, ['page_check'], 1],
    [`${failing} > /tmp/o && ${archive}`, ['page_check'], 1],
    [`${archive} < /tmp/none`, [], 1],
    // What a shell goes on after
    [`! ${failing} && ${archive}`, ['page_check', 'archive_page'], 0],
    [`if ${failing}; then echo; fi; ${archive}`, ['page_check', 'archive_page'], 0],
    [`x=$(${failing}); ${archive}`, ['page_check', 'archive_page'], 0],
    [`echo "$(${failing})"; ${archive}`, ['page_check', 'archive_page'], 0],
    [`command ${failing} || true; ${archive}`, ['page_check', 'archive_page'], 0],
    [`set -e; ${show}; ${archive}`, ['describe_application', 'archive_page'], 0],
    [`set -e; ${failing} || echo caught; ${archive}`, ['page_check', 'archive_page'], 0],
    [`set -e; ${failing} && echo yes; ${archive}`, ['page_check', 'archive_page'], 0],
    [`set -e; false && ${failing}; ${archive}`, ['archive_page'], 0],
    [`set -e; ${failing} | cat; ${archive}`, ['page_check', 'archive_page'], 0],
    [`set -e; set +e; ${failing}; ${archive}`, ['page_check', 'archive_page'], 0],
    [`set -e; ${show} > /tmp/o && ${archive}`, ['describe_application', 'archive_page'], 0],
    // $? in the words of a command is what the one before it came to
    [`${failing}; tendril page releases b$?`, ['page_check', 'page_releases b1'], 0],
    // A trap runs in one OS shell beside tendril commands, while one hidden inside eval stops before the next cut step
    [`trap 'exit 1' ERR; ${failing}; ${archive}`, ['page_check'], 1],
    [`${show}; trap cleanup EXIT`, ['describe_application'], 0],
    [`eval 'trap "exit 1" ERR'; ${failing}; ${archive}`, [], 126],
    [`command trap 'exit 1' ERR; ${failing}; ${archive}`, [], 126],
    [`(trap 'echo left' EXIT); ${show}`, ['describe_application'], 0],
    // PIPESTATUS says what each command of the pipeline before came to, also a tendril one
    [`${failing} | cat; test \${PIPESTATUS[0]} = 0 && ${archive}`, ['page_check'], 1],
    [`false | ${show}; tendril page releases b\${PIPESTATUS[0]}\${PIPESTATUS[1]}`, ['describe_application', 'page_releases b10'], 0],
    [`false | true; ${show} > /tmp/o; tendril page releases b\${PIPESTATUS[*]}`, ['describe_application', 'page_releases b0'], 0],
    [`false | true || ${show}; true; ${show}; false | true; tendril page releases b\${PIPESTATUS[0]}\${PIPESTATUS[1]}`, ['describe_application', 'page_releases b10'], 0],
    [`(exit 4) | true && tendril page releases b\${PIPESTATUS[0]}$?`, ['page_releases b40'], 0],
    [`set -e; ! true; tendril page releases b$?\${PIPESTATUS[0]}; ${show}`, ['page_releases b10', 'describe_application'], 0],
    [`set -eo pipefail; ${failing} | cat || tendril page releases b\${PIPESTATUS[0]}\${PIPESTATUS[1]}$?`, ['page_check', 'page_releases b101'], 0],
  ];
  const guarded = await ask(...guards.map(([line]) => [['a', line, { kind: 'manage' }] as const]));
  assert.deepEqual(guarded.map(({ calls, exitCode }, i) => [guards[i]![0], calls, exitCode]), guards.map(guard => [...guard]), JSON.stringify(guarded));

  // A file that takes a command's output is opened before the command runs, as a shell does
  const file = '/mnt/out.txt';
  const [written, directory_, ...unwritable] = await ask(
    [['a', `${show} > ${file}; x=${file}; ${show} >> "$x"; wc -l < ${file}; ${show} > ${file}; wc -l < ${file}`, { kind: 'change' }]],
    [['a', `tendril page releases > /mnt; ${show} && ${show} > "$(echo /mnt)" || echo not`, { kind: 'change' }]],
    ...[`${archive} > /nowhere/x`, `${archive} > /mnt/kept.txt`, `${archive} >> ${file}`, `x='a b'; ${archive} > $x`, `set -e; ${archive} > /nowhere/x; ${show}`]
      .map(line => [['a', line, { kind: 'manage' }] as const]),
  );
  assert.deepEqual([written?.stdout, written?.exitCode, written?.files], ['2\n1\n', 0, [file]], JSON.stringify(written));
  assert.deepEqual([directory_?.stdout, directory_?.calls], ['{}\nnot\n', ['describe_application']], JSON.stringify(directory_));
  assert.deepEqual(unwritable.map(({ calls, exitCode }) => [calls, exitCode]), unwritable.map(() => [[], 1]), JSON.stringify(unwritable));

  // What the runner cannot finish says so, nothing of it stays on the page, and others go on: more memory than one
  // program may have, and a page whose shell is another version than the runner's
  const [hog, beside, after, old, later] = await ask(
    [['a', 'awk \'BEGIN { x = "abcdefgh"; for (i = 0; i < 23; i++) x = x x; print length(x) }\' > /mnt/big.txt'], ['b', 'echo beside']],
    [['a', 'echo after > /mnt/after.txt; ls /mnt']],
    [['old', 'echo a > /mnt/a']],
    [['old', 'echo a > /mnt/a']],
  );
  assert.deepEqual([hog?.code, hog?.stops], ['needs_own_device', 0], JSON.stringify(hog));
  assert.match(hog?.error ?? '', /more memory.*tendril os exec.*Nothing was changed/u);
  assert.equal(beside?.stdout, 'beside\n');
  assert.equal(after?.stdout, 'after.txt\n', JSON.stringify(after));
  for (const answer of [old, later]) {
    assert.deepEqual([answer?.code, answer?.stops], ['needs_own_device', 0], JSON.stringify(answer));
    assert.match(answer?.error ?? '', /needs another program/u);
  }

  // The same Worker builds a page from its source
  const check = async (source: Record<string, string>) => await (await host.dispatchFetch('http://engine/', { method: 'POST', body: JSON.stringify({ source }) })).json() as PageCheck;
  const source = {
    'tendril.json': JSON.stringify({ format: 'tendriller-page/v1', name: 'demo', entry: 'page.ts', html: 'index.html' }),
    'index.html': '<!doctype html><title>Demo</title><script type="module" src="./page.mjs"></script>', 'page.ts': 'const said: string = "hi";\ndocument.title = said;\n',
  };
  const good = await check(source);
  assert.deepEqual([good.ok, good.problems, good.files?.map(({ path }) => path).includes('page.mjs')], [true, [], true], JSON.stringify(good));
  // A release says what the page is
  const released = await (await host.dispatchFetch('http://engine/', { method: 'POST', body: JSON.stringify({ source: { ...source, 'index.html': source['index.html'].replace('Demo', '{{title}}') }, release: { configuration: { pageId: 'p1' }, pageName: 'Shop' } }) })).json() as { ok: boolean; files: Record<string, string> };
  assert.deepEqual([released.ok, released.files['configuration.json'], /<title>Shop<\/title>/u.test(released.files['index.html'] ?? '')], [true, '{"pageId":"p1"}', true], JSON.stringify(released).slice(0, 2000));
  const bad = await check({ ...source, 'page.ts': 'const said = ;\n' });
  assert.deepEqual([bad.ok, bad.problems.map(({ path, line, code }) => [path, line, code])], [false, [['page.ts', 1, 'syntax_error']]]);

  // It has the templates that a page can start from, and each builds as it is
  const templates = await (await host.dispatchFetch('http://engine/', { method: 'POST', body: JSON.stringify({ list: true }) })).json() as PageTemplate[];
  assert.deepEqual(templates.map(({ name }) => name), ['notes', 'session']);
  for (const template of templates) {
    const { ok, problems } = await check(templateFiles(template, {}, 'My page', '2026-12-29T00:00:00.000Z'));
    assert.deepEqual([ok, problems], [true, []], template.name);
  }
});
