import { defineStandardBuild } from '@tendriller/kit/page-build';

/** Standard pinned page build for Linux Sandbox (`tendril page build` / `source publish`). */
export const pageBuild = defineStandardBuild({
  label: 'Linux Sandbox',
  configuration: context => ({ optionalAnalysisPeer: context.signer.publicKey }),
});
