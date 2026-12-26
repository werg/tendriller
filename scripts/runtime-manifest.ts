import { createHash } from 'node:crypto';

export interface RuntimeManifestInput {
  version: string;
  contract: string | number;
  assets: unknown;
  resources: unknown;
}

export interface RuntimeManifest extends RuntimeManifestInput {
  format: 'tendriller-runtime';
  id: string;
}

/** Every byte of immutable metadata contributes to the runtime identity. */
export function runtimeManifest({ version, contract, assets, resources }: RuntimeManifestInput): RuntimeManifest {
  const identity = { format: 'tendriller-runtime' as const, version, contract, assets, resources };
  const id = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  return { ...identity, id };
}

export function verifyRuntimeManifest(value: RuntimeManifest): RuntimeManifest {
  if (value.format !== 'tendriller-runtime' || value.id !== runtimeManifest(value).id)
    throw Error('Runtime manifest identity does not match its contents');
  return value;
}
