import { publishPage as publish } from '../../shared/publish.mjs';

/** Publish a built dist/ folder; `root` is the page's output folder (pages/<slug>/dist/ for an instance). */
export const publishPage = (context, options = {}) => publish(context, { root: new URL('./dist/', import.meta.url), ...options });
