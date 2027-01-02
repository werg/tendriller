// Builds anew what is vendored for verified pages (docs/VERIFIED_PAGES.md), from the published packages:
//   docs/tutorial/shared/vendor/verified-app/  what a page's Worker, tab and publisher, and the approval window, take of
//                                              @chronolog/ui and @chronolog/ledger
//   verified/ of the two verified templates and of the test fixture   each app with its proof, made by @chronolog/ui
// Usage: node scripts/vendor-verified-app.ts --ledger <version> --ui <version> --ledger-repo <checkout> --ledger-ref <commit>
// The packages are installed into a folder of their own, so nothing here has to depend on them. The app with money is not
// in either package: its Lean sources come out of the ledger's history at the commit of that release. Needs `elan` and `cargo`.
import { execFile } from 'node:child_process';
import { cp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { ownedTempDir } from './lib/owned-temp-dir.ts';

const { values } = parseArgs({ options: { ledger: { type: 'string' }, ui: { type: 'string' }, 'ledger-repo': { type: 'string' }, 'ledger-ref': { type: 'string' } } });
const { ledger, ui, 'ledger-repo': repo, 'ledger-ref': ref } = values;
if (!ledger || !ui || !repo || !ref) throw new Error('Say --ledger, --ui, --ledger-repo and --ledger-ref');

const here = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const vendored = here('docs/tutorial/shared/vendor/verified-app');
/** Each app: where its Lean is, and whose `verified/` it is. */
const APPS = [
  { module: 'Money', lean: 'ledger/formal/pay', to: 'docs/tutorial/templates/verified-money/verified' },
  { module: 'Tasks', lean: 'ui-lean', to: 'docs/tutorial/templates/verified-board/verified' },
  { module: 'Stars', lean: 'ui-lean', to: 'test/e2e/fixtures/verified-stars/verified' },
] as const;
/** Declarations written here by hand for what the ledger's package types otherwise. They stay as they are. */
const BY_HAND = ['money.d.ts', 'approve.d.ts', 'owner.d.ts'] as const;

const run = async (command: string, args: readonly string[], cwd: string): Promise<string> =>
  (await promisify(execFile)(command, args, { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout;

const work = ownedTempDir('tendriller-vendor-verified-');
try {
  await writeFile(join(work, 'package.json'), '{"type":"module","private":true}');
  await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', `@chronolog/ledger@${ledger}`, `@chronolog/ui@${ui}`, `@chronolog/peer-session@${ui}`, 'esbuild'], work);
  const modules = join(work, 'node_modules'), shipped = join(modules, '@chronolog/ledger');

  // What is vendored. The ledger's entries name the programs that its package ships
  const built = await import(pathToFileURL(join(modules, '@chronolog/ui/dist/build.mjs')).href) as {
    buildForTendriller(beside: { entries: Record<string, string>; files: Record<string, string | Uint8Array> }): Promise<Record<string, string | Uint8Array>>;
  };
  const bytes = async (path: string) => new Uint8Array(await readFile(join(shipped, 'content', path)));
  const files = await built.buildForTendriller({
    entries: Object.fromEntries(['money', 'approve', 'owner'].map((name) => [name, join(shipped, `tendriller/${name}.mjs`)])),
    files: {
      'rules.wasm': await bytes('rules-module.wasm'), 'book.wasm': await bytes('book-module.wasm'),
      'account.wasm': await bytes('contracts/account.wasm'), 'terms.wasm': await bytes('contracts/terms.wasm'),
      ...Object.fromEntries(await Promise.all(BY_HAND.map(async (name) => [name, await readFile(join(vendored, name), 'utf8')] as const))),
    },
  });
  for (const old of await readdir(vendored)) if (old !== 'SOURCE.md') await rm(join(vendored, old));
  for (const [name, content] of Object.entries(files)) await writeFile(join(vendored, name), content);
  await writeFile(join(vendored, 'SOURCE.md'), `# Source

Built from \`@chronolog/ledger@${ledger}\` and \`@chronolog/ui@${ui}\` by \`scripts/vendor-verified-app.ts\`. Don't edit these files; build them again.
\`rules.wasm\`, \`book.wasm\`, \`account.wasm\` and \`terms.wasm\` are the modules that the ledger's package ships; \`lean-program.wasm\` is Chronolog's proof checker,
\`lean-second.wasm\` its second one, and \`guard.wasm\` is the Rattle-proved Guard module. \`money.d.ts\`, \`approve.d.ts\` and \`owner.d.ts\` are written by hand.
`);

  // The apps, each with its proof
  await cp(join(modules, '@chronolog/ui/lean'), join(work, 'ui-lean'), { recursive: true });
  await mkdir(join(work, 'ledger/packages/page/node_modules/@chronolog'), { recursive: true });
  await symlink(join(modules, '@chronolog/ui'), join(work, 'ledger/packages/page/node_modules/@chronolog/ui'));
  await run('git', ['-C', resolve(repo), 'archive', '-o', join(work, 'formal.tar'), ref, 'formal/pay', 'formal/lean'], work);
  await run('tar', ['-xf', join(work, 'formal.tar'), '-C', join(work, 'ledger')], work);
  for (const app of APPS) {
    const out = join(work, `page-${app.module}`);
    await run(join(modules, '.bin/chronolog-ui'), ['page', app.module, out], join(work, app.lean));
    await cp(join(out, 'verified'), here(app.to), { recursive: true });
  }
  console.log(`vendored @chronolog/ledger ${ledger} and @chronolog/ui ${ui}, with ${APPS.map((app) => app.module).join(', ')}`);
} finally {
  await rm(work, { recursive: true, force: true });
}
