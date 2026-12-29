// The Worker that runs commands of a page's own shell for hosted MCP connections. A Worker compiles
// no WebAssembly at run time, so the shell and its programs are part of this deployment
// (scripts/shell-programs.ts): one Worker of its own, so that their memory is not the engine's, and
// a program that takes too much of it never ends a page's Durable Object.
//
// It holds no page's state. A session of the engine (server/src/shell/lane.ts) opens a port, over
// which its runs ask for the content they read; what they wrote and answered goes back the same way.
// Each run has new instances of its programs, and a port's content is dropped with the port.
import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';
import { providePrebuiltPrograms, serveWasiRunWorker } from '@chronolog/peer-session/kernel';
import { modules, programs, templates } from 'tendriller:shell-programs';
import pageCompiler from '@chronolog/wasm-os-tools/tendril-build.wasm';
import type { PageTemplate } from '../../../contract/page-template.ts';
import { buildPageFiles, type PageBuild, type PageBuildOptions } from '../../../contract/page-build.ts';

providePrebuiltPrograms({ modules, programs });

type Receive = ((message: unknown) => Promise<void>) & { dup?(): Receive } & Partial<Disposable>;

/** One session's side of the port here. */
class ShellPort extends RpcTarget {
  #receive: Receive | null;
  #hear: ((message: unknown) => void) | null = null;
  #early: unknown[] = [];
  /** Messages go out one after another: the lane relies on their order. */
  #sent: Promise<unknown> = Promise.resolve();

  constructor(receive: Receive) {
    super();
    // The caller's function lives as long as this port, not as long as the call that brought it
    this.#receive = receive.dup?.() ?? receive;
    serveWasiRunWorker({
      // A run's answer has objects without a prototype, which RPC does not take
      postMessage: (message: unknown) => { this.#send(structuredClone(message)); },
      onMessage: (hear: (message: unknown) => void) => {
        this.#hear = hear;
        for (const message of this.#early.splice(0)) hear(message);
      },
    });
  }

  #send(message: unknown): void {
    this.#sent = this.#sent.then(() => this.#receive?.(message)).catch(() => { this.close(); });
  }

  post(message: unknown): void {
    if (this.#hear === null) this.#early.push(message);
    else this.#hear(message);
  }

  close(): void {
    const receive = this.#receive;
    this.#receive = null;
    receive?.[Symbol.dispose]?.();
  }
}

export class ShellRunner extends WorkerEntrypoint {
  open(receive: Receive): ShellPort { return new ShellPort(receive); }
  /** The templates a page can start as a copy of. They are here, and not in the engine, because the source of a page is built here. */
  templates(): readonly PageTemplate[] { return templates; }
  /** Build a page from its source files, here since the page compiler is a program too. */
  build(files: ReadonlyMap<string, Uint8Array>, release?: Pick<PageBuildOptions, 'configuration' | 'pageName' | 'params'>): Promise<PageBuild> { return buildPageFiles(pageCompiler, files, release); }
}

export default { fetch: () => new Response('Not found', { status: 404 }) };
