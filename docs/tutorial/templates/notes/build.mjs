import { defineStandardBuild } from '@tendriller/kit/page-build';

/** This template's build: the standard pinned page build (`tendril page build` / `source publish`). */
export const pageBuild = defineStandardBuild({ publication: { genericWorker: true }, label: 'Page', configuration: context => ({ optionalAnalysisPeer: context.signer.publicKey }) });
