import { buildTemplatePage } from '../../shared/page-build.mjs';

/** Build this page into its own dist/ (`output`); reducers live directly in `$reducers` CAS.
 * `root` is this template's folder; an instance passes its params and output folder. */
export function buildPage(context, { root = new URL('./', import.meta.url), output, bundle, params, template } = {}) {
  return buildTemplatePage(context, { root, output, bundle, params, template, configuration: { optionalAnalysisPeer: context.signer.publicKey }, label: 'Page' });
}
