import { defineStandardBuild } from '../../shared/page-build.mjs';

/** This template's build: the standard pinned page build (`tendril page build` / `source publish`). */
export const pageBuild = defineStandardBuild({ label: 'Page', configuration: context => ({ optionalAnalysisPeer: context.signer.publicKey }) });
