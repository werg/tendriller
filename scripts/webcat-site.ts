// The owner's side of the approval window's enrollment in WEBCAT, after `npm run build:deploy`:
//
//   node scripts/webcat-site.ts manifest --timestamp <file> --out <file>   the unsigned manifest of this build
//   node scripts/webcat-site.ts check <bundle.json>                        whether a signed bundle is for this build, and where it goes
//
// Neither signs anything, reads a key or uses the network. The keys are the owner's, made and kept elsewhere, and
// these commands are for the owner alone (webcat-cli and the Sigsum tools; signing writes into a public log). In a
// folder of the owner's, with a `trust_policy`:
//
//   sigsum-key generate -o <key>                                 once for each signer, offline or on a hardware token
//   webcat enrollment create --policy-file trust_policy --signer "$(sigsum-key to-hex -k <key>.pub)" --threshold 1 \
//     --max-age 15552000 --output .well-known/webcat/enrollment.json     once; every later release uses the same
//   webcat manifest generate -p trust_policy -c probe.json -d probe | jq -r .manifest.timestamp > timestamp
//       (probe/ holds any index.html; probe.json: {"version":"0","default_csp":"default-src 'none'"})
//   node <repository>/scripts/webcat-site.ts manifest --timestamp timestamp --out unsigned.json
//   webcat manifest sign -i unsigned.json -p trust_policy -k <key> -o signed.json
//   webcat bundle create -e .well-known/webcat/enrollment.json -m signed.json
//   webcat manifest verify .well-known/webcat/bundle.json
//   node <repository>/scripts/webcat-site.ts check .well-known/webcat/bundle.json
//   wrangler r2 object put <files bucket>/<key> --remote --file <file>     the bundle where `check` says, each other file of
//                                                                the folder as webcat/<name>; then deploy the release
//   webcat site check <host>
//   webcat enrollment submit <host>                              once, and after each change of the enrollment
//
// A signed manifest runs out after the enrollment's max-age: sign again before, also without a new release.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parsePlatformManifest } from '../contract/platform-manifest.ts';
import { webcatBundleProblem, webcatHash, withWebcatTimestamp } from '../contract/webcat.ts';
import { browserIntegrity } from './lib/browser-integrity.ts';

const root = resolve(import.meta.dirname, '..');
const { positionals: [command, bundle], values: { timestamp, out } } = parseArgs({ allowPositionals: true, options: { timestamp: { type: 'string' }, out: { type: 'string' } } });
const { manifest: platform } = parsePlatformManifest(readFileSync(join(root, 'server/public/_tendril/platform-manifest.json')));
const { webcat } = browserIntegrity(root, platform);

if (command === 'manifest' && timestamp && out) {
  const head = readFileSync(timestamp, 'utf8').trim();
  if (!head || head === 'null') throw Error(`${timestamp} holds no tree head`);
  writeFileSync(out, JSON.stringify({ manifest: withWebcatTimestamp(webcat.manifest, head) }, null, 2) + '\n');
  console.log(`${Object.keys(webcat.manifest.files).length} files of ${platform.version}, unsigned: ${out}`);
} else if (command === 'check' && bundle) {
  const problem = webcatBundleProblem(JSON.parse(readFileSync(bundle, 'utf8')), webcat);
  if (problem) throw Error(`${bundle}: ${problem}`);
  console.log(`${bundle} is for this build (${platform.version}). Its key (server/src/webcat-host.ts): webcat/bundles/${webcatHash(webcat.manifest)}/bundle.json`);
} else {
  throw Error('Usage: webcat-site.ts manifest --timestamp <file> --out <file> | check <bundle.json>');
}
