// Chronolog OS for hosted `page_env` calls (contract/page-env.mjs): its portable part, and the release's
// nixpkgs catalogue, whose list is one node of the shared store, read once per isolate. A package it
// installs is named by ref: the host already holds it, so nothing is fetched or uploaded here.
import { decodeCasBody, decodeCasNode } from '@chronolog/peer-session/kernel';
import { diffEnv, joinRequiredBy, planRemoval, removalNote, removalRefusal } from '@chronolog/wasm-os/converge';
import { lockNixCatalogue, nixSpecAttr, readNixCatalogueRoot, searchNixPackages, unavailable, type CatalogueList } from '@chronolog/wasm-os/nix-catalogue';
import type { PageEnvKit } from '../../contract/sandbox-tools-types.d.mts';
import type { Env } from './env';
import { HttpError } from './http';
import { readSharedNode, releaseCatalogueRoots } from './shared-content';

const MAX_LIST_BYTES = 4 * 1024 * 1024;
/** The catalogue by its root: content, so it never goes stale. */
const lists = new Map<string, CatalogueList>();

type HostedCatalogue = CatalogueList & { readonly root: string };

async function hostedCatalogue(env: Env): Promise<HostedCatalogue> {
  const [hash] = releaseCatalogueRoots();
  if (hash === undefined) throw new HttpError(503, 'catalogue_unavailable', 'This host has no package catalogue.');
  const root = `cas:sha256-${hash}`;
  let list = lists.get(hash);
  if (list === undefined) {
    const body = await readSharedNode(env, hash);
    if (body === null) throw new HttpError(503, 'catalogue_unavailable', 'This host is still receiving its package catalogue. Try again in a few minutes.');
    const node = decodeCasNode(decodeCasBody(body, MAX_LIST_BYTES));
    list = await readNixCatalogueRoot({ get: async () => node }, root);
    lists.set(hash, list);
  }
  return { ...list, root };
}

const elsewhere = (what: string, command: string) => new HttpError(422, 'needs_local_tools',
  `${what} is resolved and converted on your machine, not by this server. Run: ${command}`);

function lockSpecs(catalogue: HostedCatalogue, specs: readonly string[]) {
  const attrs = specs.map(spec => {
    const attr = nixSpecAttr(spec) ?? (spec.includes(':') || spec.includes('/') ? null : spec);
    if (attr === null) throw elsewhere(spec, `tendril os env add ${spec} --page <slug>`);
    const found = catalogue.packages.find(pkg => pkg.attr === attr);
    if (found) {
      const why = unavailable(found.imports).unavailable;
      if (why !== undefined) throw new HttpError(422, 'needs_newer_page', `${attr} ${why}. Look for another package with search.`);
      return attr;
    }
    const provider = catalogue.packages.find(pkg => pkg.commands.some(command => command.name === attr));
    if (provider) throw new HttpError(404, 'package_unknown', `${attr} is a command of ${provider.attr}: add nixpkgs:${provider.attr}`);
    throw new HttpError(404, 'package_unknown', `${attr} is not in the catalogue. Look with search, or, on a machine with Nix, convert it: tendril os env add nixpkgs:${attr} --page <slug>`);
  });
  return lockNixCatalogue(catalogue, attrs);
}

export function hostedPageEnvKit(env: Env): PageEnvKit {
  return {
    diffEnv, joinRequiredBy, planRemoval, removalNote, removalRefusal, unavailable,
    catalogue: () => hostedCatalogue(env),
    async search(query) {
      return searchNixPackages(await hostedCatalogue(env), query).map(pkg => ({
        spec: `nixpkgs:${pkg.attr}`, version: pkg.version, description: pkg.description, commands: pkg.commands.map(command => command.name), ...unavailable(pkg.imports) }));
    },
    lockSpecs: async specs => lockSpecs(await hostedCatalogue(env), specs),
    async lockManifest(manifest) {
      const { format: _format, packages = {}, seeds, sql, daemons, policy, ...rest } = manifest;
      const other = Object.keys(rest).filter(field => field !== 'runtime');
      if (other.length > 0) throw elsewhere(`A manifest with ${other.join(', ')}`, 'tendril os env apply chronolog.env.json --page <slug>');
      const pinned = Object.entries(packages).filter(([, spec]) => spec.startsWith('cas:'));
      const lock = lockSpecs(await hostedCatalogue(env), Object.values(packages).filter(spec => !spec.startsWith('cas:')));
      return {
        ...lock, packages: { ...lock.packages, ...Object.fromEntries(pinned.map(([name, ref]) => [name, { ref }])) },
        ...(seeds !== undefined ? { seeds } : {}), ...(sql !== undefined ? { sql } : {}),
        ...(daemons !== undefined ? { daemons } : {}), ...(policy !== undefined ? { policy } : {}),
      };
    },
  };
}
