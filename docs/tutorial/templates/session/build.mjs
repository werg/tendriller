import { buildTemplatePage } from '../../shared/page-build.mjs';

/** Build this session page into its own dist/ (`output`); the params (title, goal, layout) go into configuration.json. */
export function buildPage(context, { root = new URL('./', import.meta.url), output, bundle, params, template } = {}) {
  return buildTemplatePage(context, { root, output, bundle, params, template, label: 'Session page' });
}
