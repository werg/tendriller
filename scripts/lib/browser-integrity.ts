// What a build makes from the platform inventory for browsers that check it themselves: the WAICT manifest
// (contract/waict.ts) and the WEBCAT site of the approval window's own host (contract/webcat.ts).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { APPROVAL_MODULE, APPROVAL_PATH, approvalPolicy } from '../../contract/approval-document.ts';
import { embeddedWasmDigests } from '../../contract/platform-hashes.ts';
import { platformDigest, type PlatformManifest } from '../../contract/platform-manifest.ts';
import { buildWaictManifest, type WaictManifest } from '../../contract/waict.ts';
import { buildWebcatSite, sdkClosure, type WebcatSite } from '../../contract/webcat.ts';
import { platformFileDiskPath } from '../deployment-bundle.ts';

/** `root`: the repository, with the built files below `server/public`. Each script read is held to the inventory. */
export function browserIntegrity(root: string, platform: PlatformManifest): { waict: WaictManifest; webcat: WebcatSite } {
  const embedded = new Map<string, string[]>();
  for (const [path, { sha256, type }] of Object.entries(platform.files)) {
    if (!type.startsWith('text/javascript')) continue;
    const code = readFileSync(platformFileDiskPath(root, platform.runtimeId, path));
    if (platformDigest(code) !== sha256) throw Error(`Platform file differs from its inventory: ${path}`);
    embedded.set(path, embeddedWasmDigests(code.toString('utf8')));
  }
  const graph = JSON.parse(readFileSync(join(root, 'server/public/_tendril/runtime', platform.runtimeId, 'sdk/graph.json'), 'utf8')) as Parameters<typeof sdkClosure>[0];
  const modules = sdkClosure(graph, [APPROVAL_MODULE]);
  return {
    waict: buildWaictManifest(platform, { embeddedWasm: [...embedded.values()].flat() }),
    webcat: buildWebcatSite({
      platform,
      paths: [APPROVAL_PATH, ...modules],
      also: { '/': APPROVAL_PATH },
      csp: approvalPolicy(),
      embeddedWasm: modules.flatMap(path => embedded.get(path) ?? []),
    }),
  };
}
