import { defineStandardBuild } from '@tendriller/kit/page-build';

export const pageBuild = defineStandardBuild({
  label: 'Project Command Center',
  modules: ['facets'],
  copy: ['facets.json'],
});
