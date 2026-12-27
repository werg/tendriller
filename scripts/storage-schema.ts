// The storage revision a page's database has after this checkout opens it, and the classes that hold it.
import { build } from './lib/esbuild.ts';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function requiredStorageSchema(): Promise<number> {
  const compiled = await build({
    entryPoints: [new URL('../server/src/db.ts', import.meta.url).pathname],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  });
  const compiledFile = compiled.outputFiles[0];
  if (!compiledFile) throw Error('Could not bundle server/src/db.ts.');
  const mod = (await import(`data:text/javascript;base64,${Buffer.from(compiledFile.text).toString('base64')}`)) as { STORAGE_SCHEMA_REVISION?: unknown };
  const revision = mod.STORAGE_SCHEMA_REVISION;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) {
    throw Error('The server must export a positive storage schema revision.');
  }
  return revision;
}

/**
 * The Durable Object classes every Worker binds and exports, by binding. The names are permanent:
 * Cloudflare and workerd find a page's stored data by its class name, so a new name starts every
 * page empty.
 */
export const DURABLE_OBJECT_CLASSES = Object.freeze({ TENDRIL: 'Page', AGENT_HUB: 'AgentRoom', CLOUD_AGENT: 'CloudAgent' });

/** The part of a Worker's configuration that binds these classes and keeps each one's storage in SQLite. */
export const durableObjectConfig = (): {
  durable_objects: { bindings: Array<{ name: string; class_name: string }> };
  exports: Record<string, { type: 'durable-object'; storage: 'sqlite' }>;
} => ({
  durable_objects: { bindings: Object.entries(DURABLE_OBJECT_CLASSES).map(([name, class_name]) => ({ name, class_name })) },
  exports: Object.fromEntries(Object.values(DURABLE_OBJECT_CLASSES).map(name => [name, { type: 'durable-object' as const, storage: 'sqlite' as const }])),
});

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) console.log(await requiredStorageSchema());
