/** Made where the runner is built (scripts/shell-programs.ts). */
declare module 'tendriller:shell-programs' {
  import type { providePrebuiltPrograms } from '@chronolog/peer-session/kernel';
  type Provided = Parameters<typeof providePrebuiltPrograms>[0];
  export const modules: Provided['modules'];
  export const programs: Provided['programs'];
  export const templates: readonly import('../../../contract/page-template.ts').PageTemplate[];
}
