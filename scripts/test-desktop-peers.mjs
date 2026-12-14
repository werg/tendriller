// Each scenario provisions an isolated log. Run serially so the embedded
// host, agent, Wasm runtimes and browser processes have predictable memory.
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const root = fileURLToPath(new URL('../',import.meta.url));
const scenarios = {
  layout:'LAYOUT', direct:'DIRECT', shell:'SHELL', life:'LIFE', excalidraw:'GUI_RECONCILE', chess:'CHESS', notebook:'NOTEBOOK',
  nethack:'DUNGEON', pi:'PI', startup:'STARTUP',
};
const requested = process.argv.slice(2);
const names = requested.length ? [...new Set(requested)] : Object.keys(scenarios);
for (const name of names) if (!Object.hasOwn(scenarios,name))
  throw Error('Choose from '+Object.keys(scenarios).join(', '));
const base = join(root,'test-results');
await mkdir(base,{recursive:true});
const output = await mkdtemp(join(base,'desktop-peers-'));
console.log('Desktop peer evidence',output);
const results = [];
for (const name of names) {
  // The bundler otherwise sizes its work pool to the host CPU count even
  // under a small container quota.
  const env = {GOMAXPROCS:'4',...process.env};
  for (const key of Object.keys(env)) {
    if (key.startsWith('DESKTOP_') && !['DESKTOP_TEST_SESSION','DESKTOP_E2E_PORT'].includes(key)) delete env[key];
  }
  delete env.TENDRIL_SANDBOX_ROOT;
  delete env.TENDRIL_SANDBOX_WASM_DIR;
  env['DESKTOP_'+scenarios[name]]='1';
  env.DESKTOP_EVIDENCE = join(output,name);
  await mkdir(env.DESKTOP_EVIDENCE);
  const started = Date.now();
  console.log('Running',name);
  const child = spawn(process.execPath,['--test','--test-reporter=tap',name==='layout'?'scripts/test/browser/desktop-canvas-layout.test.mjs':'scripts/test/browser/desktop-wm-e2e.test.mjs'],{cwd:root,env,stdio:['ignore','pipe','pipe']});
  let tap = '';
  for (const stream of [child.stdout,child.stderr]) stream.on('data',data=>{
    tap+=data.toString();
    process.stdout.write(data);
  });
  const code = await new Promise((resolve,reject)=>child.on('error',reject).on('close',resolve));
  await writeFile(join(output,name+'.tap'),tap);
  const passed = code===0 && /^# pass 1$/m.test(tap) && /^# skipped 0$/m.test(tap) && /^# todo 0$/m.test(tap);
  results.push({name,passed,code,ms:Date.now()-started});
  await writeFile(join(output,'results.json'),JSON.stringify(results,null,2)+'\n');
}
console.table(results);
if (results.some(r=>!r.passed)) process.exitCode=1;
