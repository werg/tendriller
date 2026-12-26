import { createSigningIdentity, type SigningIdentity } from '@chronolog/peer-session/signing';
import { generateMlKemKeyPair } from '@chronolog/peer-session';
import { preparePublication, publishPageRelease } from '../../dist/sdk/session/publication.mjs';

/** The agent's one shared signing key, registered with the host for every page the agent created. */
export type AgentSigner = SigningIdentity;
/** What publishing a release answered: the served `version` (a bootstrap release before the page has a log). */
export type PublicationReceipt = { branch: string; treeRoot: string; uploaded: number; version?: number; bootstrap?: true };
export type PublishedAssets = Record<string, { body: string | Uint8Array; type: string }>;
/** An agent's page API (`createAgentClient(...).page(id)`): its `request` reaches `/api/agent/pages/<id>/…`. */
export type AgentPage = { request(path: string, init?: { method?: string; body?: unknown }): Promise<unknown> };
/** A page log session that may publish (`bind`): the agent program's, for a page whose log exists. */
export type ReleaseSession = { publishRelease(release: { branch: string; treeRoot: string; entry: string; files: Record<string, { hash: string; size: number; type: string }> }): unknown };

export const newAgentSigner = (): Promise<AgentSigner> => createSigningIdentity();
/** Chronolog ML-DSA-65 public keys are hex; the host registers an agent's key as base64url. */
export const registrationKey = (signer: AgentSigner): string => Buffer.from(signer.publicKey, 'hex').toString('base64url');
/** A fresh ML-KEM-768 public key for agent registration; these fixtures never receive wrapped page keys. */
export const registrationWrapKey = (): string => Buffer.from(generateMlKemKeyPair().publicKey).toString('hex');

/**
 * Publish `assets` as the page's release, the way the agent program does (`@tendriller/core/publication`
 * `publishPageRelease`): the host stores the files it does not hold yet (`log/assets`), then the
 * release is the page's bootstrap release before the page has a log, or a release on the log through
 * `session` once it has one.
 */
export async function publishAssetGraph(page: AgentPage, assets: PublishedAssets, { entry = 'index.html', session }: { entry?: string; session?: ReleaseSession } = {}): Promise<PublicationReceipt> {
  const entries = Object.keys(assets).sort().map(path => {
    const asset = assets[path];
    return { path, type: asset.type, bytes: typeof asset.body === 'string' ? new TextEncoder().encode(asset.body) : asset.body };
  });
  const { files, assets: blobs, treeRoot } = await preparePublication(entries);
  return await publishPageRelease({ request: (path, init) => page.request(path, init), session, files, assets: blobs, treeRoot, entry }) as PublicationReceipt;
}
