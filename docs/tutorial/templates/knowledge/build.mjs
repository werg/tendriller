import { defineStandardBuild } from '../../shared/page-build.mjs';

/** Build this page into its own dist/ (`output`); reducers live directly in `$reducers` CAS.
 * `root` is this template's folder; an instance passes its params and output folder. */
export const buildPage = defineStandardBuild({ label: 'Knowledge page' }, new URL('./', import.meta.url));
