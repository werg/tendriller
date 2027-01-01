#!/usr/bin/env node
// Keeps contract/relay/ the same as Chronolog's packages/relay/src, which it is copied from until that package is released.
//   node scripts/relay-core.ts                  is each file as it was copied?
//   node scripts/relay-core.ts ../chronolog     and as Chronolog has it now?
//   node scripts/relay-core.ts --sync ../chronolog
// One thing differs, by rule: Node runs the sources here as they are, so an import names `./x.ts` where Chronolog has `./x.js`.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const RELAY_CORE = join(resolve(import.meta.dirname, '..'), 'contract/relay');
/** All of the package but its index, which names them, and its SOCKS5 transport, which only Node has. */
export const RELAY_FILES = ['bhttp', 'bytes', 'client', 'envelope', 'epoch', 'gateway', 'keys', 'limits', 'path', 'problem', 'relay', 'rules', 'wire'].map(name => `${name}.ts`);
const UPSTREAM = 'packages/relay/src';

const copied = (source: string): string => source.replaceAll(/(from '\.\/[a-z]+)\.js'/gu, "$1.ts'");
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const recorded = (directory: string): Map<string, string> =>
  new Map([...readFileSync(join(directory, 'SOURCE.md'), 'utf8').matchAll(/^\| `([a-z]+\.ts)` \| `([0-9a-f]{64})` \|$/gmu)].map(([, file, hash]) => [file!, hash!]));

/** What is not as it was copied, or not as `chronolog` has it. */
export function relayCoreDrift(chronolog?: string, directory: string = RELAY_CORE): string[] {
  const hashes = recorded(directory), here = readdirSync(directory).filter(file => file.endsWith('.ts'));
  return [
    ...here.filter(file => !RELAY_FILES.includes(file)).map(file => `${file} is not Chronolog's`),
    ...RELAY_FILES.flatMap(file => {
      if (!here.includes(file)) return [`${file} is missing`];
      const text = readFileSync(join(directory, file), 'utf8');
      if (sha256(text) !== hashes.get(file)) return [`${file} was changed here. Change it in Chronolog and copy it again`];
      return chronolog && copied(readFileSync(join(chronolog, UPSTREAM, file), 'utf8')) !== text ? [`${file} is another in ${chronolog}`] : [];
    }),
  ];
}

function sync(chronolog: string): void {
  const git = (...args: string[]): string => execFileSync('git', ['-C', chronolog, ...args], { encoding: 'utf8' }).trim();
  const commit = git('log', '-1', '--format=%H', '--', UPSTREAM), isChanged = git('status', '--porcelain', '--', UPSTREAM) !== '';
  const texts = RELAY_FILES.map(file => [file, copied(readFileSync(join(chronolog, UPSTREAM, file), 'utf8'))] as const);
  for (const [file, text] of texts) writeFileSync(join(RELAY_CORE, file), text);
  writeFileSync(join(RELAY_CORE, 'SOURCE.md'), `# Copy of \`@chronolog/relay\`

Word for word from Chronolog, but for the endings of its imports (\`.js\` there, \`.ts\` here). **Change nothing here:** change it there, then copy it again. It rests on the published \`@chronolog/crypto\` alone. When \`@chronolog/relay\` is released, this folder goes and the package takes its place.

- Upstream: \`werg/chronolog\`, \`${UPSTREAM}\`. Its tests and its model stay there
- Commit: ${commit === '' ? 'none yet' : `\`${commit}\``}${isChanged ? ', with changes that were not committed when it was copied' : ''}

\`\`\`sh
node scripts/relay-core.ts ../chronolog          # is it still the same?
node scripts/relay-core.ts --sync ../chronolog   # copy it again
\`\`\`

\`scripts/test/relay-core.test.ts\` fails if a file here is not as it was copied.

| File | SHA-256 |
|---|---|
${texts.map(([file, text]) => `| \`${file}\` | \`${sha256(text)}\` |`).join('\n')}
`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2), isSync = args[0] === '--sync', chronolog = isSync ? args[1] : args[0];
  if (isSync && !chronolog || args.length > (isSync ? 2 : 1)) throw Error('Usage: node scripts/relay-core.ts [--sync] [<chronolog checkout>]');
  if (isSync) sync(resolve(chronolog!));
  const drift = relayCoreDrift(chronolog && resolve(chronolog));
  for (const line of drift) console.error(line);
  if (drift.length) process.exitCode = 1; else console.log(`The relay's core is as Chronolog ${chronolog ? 'has' : 'had'} it`);
}
