// `tendril` as a program of a page's OS, in the real shell: a line that runs at once, a script, and what needs a yes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session';
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel';
import { createOs, runOnOs } from '@chronolog/wasm-os';
import { tendrilAnswer } from '../../../contract/os-tendril.ts';
import { tendrilOnDevice } from '../../../contract/tendril-device.ts';
import { ensureTendrilProgram } from '../../../session/os-tendril-package.ts';

test('tendril in the shell of a page asks the device of whoever runs the line', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() }), identity = createLogIdentity();
  const genesis = await createLog(host, { creator: identity, creatorAccountId: 'alice' });
  const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0, derive: { policy: { mode: 'execute' } } });
  t.after(() => app.close());
  await app.sync();
  const imports = await seedStandardModules(app.cas);
  assert.equal((await app.session.bindTopic({ topic: 'vfs', module: imports['chronolog/vfs'], imports, config: { takesFrom: ['os/*'], clockBehindMs: 86_400_000 } })).ok, true);
  await app.sync();
  await createOs(app, { name: 'dev' });
  assert.equal(await ensureTendrilProgram(app, 'os/dev'), true);
  assert.equal(await ensureTendrilProgram(app, 'os/dev'), false, 'it is there');

  const calls: unknown[][] = [], asked: string[] = [];
  const device = tendrilOnDevice({
    call: async (method, [tool, args]) => {
      if (args.query === 'unicode-err') throw Object.assign(new Error('bad\u00A0space\uFEFFbom\u2028sep\u2029end\\slash\t"é"'), { code: 'err_code' });
      calls.push([method, tool, args]);
      return { tool, ...args };
    },
    ask: ({ line }) => { asked.push(line); return line.includes('yes'); },
  });
  const run = async (cmd: string) => {
    const { result, code } = await runOnOs(app, { name: 'dev', cmd, outside: request => device.outside(request, cmd) });
    assert.ok(result, code);
    return { out: result.stdout, err: result.stderr, exit: result.exitCode };
  };

  assert.deepEqual(await run('tendril source log main'), { out: '{"tool":"source_log","ref":"main"}\n', err: '', exit: 0 });
  assert.deepEqual(calls.splice(0), [['tendril.read', 'source_log', { ref: 'main' }]]);

  // Non-ASCII whitespace (NBSP, BOM, U+2028/U+2029) in stderr must pass through intact without octal corruption
  assert.equal(tendrilAnswer({ code: 1, out: '', err: 'a\u00A0b\uFEFFc\u2028d\u2029e\\f g\x1bh\n' }), '1 a\u00A0b\uFEFFc\u2028d\u2029e\\0134f\\0040g\\0033h\\0012\n');
  const unicodeErr = await run('IFS=:; tendril data query unicode-err');
  assert.equal(unicodeErr.exit, 1);
  assert.equal(unicodeErr.err, 'tendril: bad\u00A0space\uFEFFbom\u2028sep\u2029end\\slash\t"é" (err_code)\n');

  // NUL-byte stdin is preserved intact rather than silently truncated by `read -d ''`
  const nulIn = await run("printf 'a\\0b' | tendril chat send -");
  assert.equal(nulIn.exit, 0);
  assert.equal((calls.splice(0)[0]![2] as { text?: string }).text, 'a\0b');
  // A script of the page says it, in a loop, and what it prints goes on through a pipe
  await run('printf "for b in one two; do tendril source log \\$b; done | wc -l\\n" > /mnt/each.sh');
  assert.equal((await run('sh /mnt/each.sh')).out.trim(), '2');
  assert.deepEqual(calls.splice(0).map(([, , args]) => args), [{ ref: 'one' }, { ref: 'two' }]);

  // What cannot be undone: typed out it runs, and a script asks for it
  assert.equal((await run('tendril source branch delete old')).exit, 0);
  assert.deepEqual(asked, []);
  await run('echo \'tendril source branch delete "$1"\' > /mnt/drop.sh');
  calls.length = 0;
  assert.deepEqual(await run('sh /mnt/drop.sh no'), { out: '', err: 'tendril: tendril source branch delete was not allowed.\n', exit: 2 });
  assert.equal(calls.length, 0);
  assert.equal((await run('sh /mnt/drop.sh yes')).exit, 0);
  assert.deepEqual(asked, ['tendril source branch delete no', 'tendril source branch delete yes']);
  assert.deepEqual(calls.map(([method, tool]) => [method, tool]), [['tendril.write', 'source_delete_ref']]);

  assert.match((await run('tendril page publish')).err, /does not run in a terminal/u);
  assert.match((await run('tendril help source')).out, /tendril source commit/u);
});
