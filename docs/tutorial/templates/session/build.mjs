import { defineStandardBuild } from '../../shared/page-build.mjs';

/** Build this session page into its own dist/ (`output`); the params (title, goal, layout) go into configuration.json. */
export const buildPage = defineStandardBuild({ label: 'Session page' }, new URL('./', import.meta.url));
