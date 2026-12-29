// The engine's side of the shell runner (server/src/shell/runner.ts): a hosted session runs the
// page's programs there, as a browser runs them on a worker of its own.
import { createWasiRunLane, type WasiRunLane } from '@chronolog/peer-session/kernel';
import type { PageTemplate } from '../../../contract/page-template.ts';
import type { PageBuild, PageBuildOptions } from '../../../contract/page-build.ts';

interface ShellPort extends Partial<Disposable> { post(message: unknown): Promise<void>; close(): Promise<void> }
/** The `SHELL_RUNNER` binding: a host deployed without that Worker has none, and runs no programs. */
export interface ShellRunnerBinding {
  open(receive: (message: unknown) => void): Promise<ShellPort>;
  templates(): Promise<readonly PageTemplate[]>;
  build(files: ReadonlyMap<string, Uint8Array>, release?: Pick<PageBuildOptions, 'configuration' | 'pageName' | 'params'>): Promise<PageBuild>;
}

/** A lane for one session, which closes it. Its content stays with the session: another gets another port. */
export function shellRunLane(runner: ShellRunnerBinding): WasiRunLane {
  return createWasiRunLane(() => {
    let failed: ((error: Error) => void) | undefined;
    let hear: ((message: unknown) => void) | undefined;
    const early: unknown[] = [];
    const fail = (error: unknown): void => { failed?.(error instanceof Error ? error : new Error(String(error))); };
    const port = runner.open(message => {
      if (hear === undefined) early.push(message);
      else hear(message);
    });
    let sent: Promise<unknown> = port;
    return {
      postMessage(message: unknown) {
        sent = sent.then(async () => (await port).post(message));
        sent.catch(fail);
      },
      onMessage(listen: (message: unknown) => void) {
        hear = listen;
        for (const message of early.splice(0)) listen(message);
      },
      onError(listen: (error: Error) => void) {
        failed = listen;
        port.catch(fail);
      },
      terminate() {
        void port.then(async p => {
          try { await p.close(); } finally { p[Symbol.dispose]?.(); }
        }).catch(() => {});
      },
    };
  });
}
