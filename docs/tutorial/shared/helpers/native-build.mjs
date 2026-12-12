import { dispatchLatest } from './execution-provider.mjs';
import { buildPackage } from './build-plan.mjs';
import { sha256Hex, publishCompiledRoomApp, validateCompiledWasmAbi } from './wasm-builder.mjs';

// A host registers its own closed set of compiler functions. No command,
// working directory or compiler path comes from a page.
export function serveBuildRequests({ session, os, compilers, onError = console.error }) {
  let closed = false,
    reading = false,
    dirty = false;
  async function submit(command, args, id) {
    const op = await session.submit({
      domain: 'os',
      operationId: 'native.' + command + '.' + id,
      updates: [{ topic: 'wm', command, input: { command, arguments: args } }],
    });
    const result = await op.finalized();
    if (result.outcome !== 'accepted') throw Error(result.rejectionCode);
  }
  const lanes = new Map();
  async function run(request, compile, signal) {
    const { id, drv, source, drvHash, base } = request;
    let result;
    try {
      result = await compile({ source, signal });
      signal.throwIfAborted();
      if (result.sourceSha256 !== drv.sourceSha256) throw Error('Compiler input mismatch');
      await validateCompiledWasmAbi(result.wasm, drv.kind);
    } catch (error) {
      signal.throwIfAborted();
      await submit('endBuild', { id, failed: true }, id);
      throw error;
    }
    const artifact = Buffer.from(result.wasm).toString('base64');
    const text = buildPackage(drv, drvHash, artifact);
    const compiled = {
      drv,
      drvHash,
      receipt: { engine: result.compiler },
      packageDoc: JSON.parse(text),
      packageBytes: new TextEncoder().encode(text),
      packageBuild: await sha256Hex(text),
    };
    signal.throwIfAborted();
    await publishCompiledRoomApp({
      os,
      compiled, signal, operationId:'native.installPackage.'+id,
      existingPackages: { ['pkg-' + drv.name]: { build: base } },
      wmCommand: (command, args) => {
        signal.throwIfAborted();
        return submit(command, { ...args, native: { id, compiler: result.compiler } }, id);
      },
    });
  }
  async function scan() {
    dirty = true;
    if (reading || closed) return;
    reading = true;
    try {
      while (!closed && dirty) {
        dirty = false;
        const { requests, packages } = await session.query('wm', { query: 'wm', arguments: {} });
        if (closed) return;
        for (const [key, lane] of lanes) {
          if (requests[key]) continue;
          lane.close();
          lanes.delete(key);
        }
        for (const [key, request] of Object.entries(requests)) {
          const compile = compilers.get(request.drv.language);
          if (!lanes.has(key)) lanes.set(key, dispatchLatest(onError));
          const current = request.base === (packages[key]?.build ?? null);
          lanes.get(key).update(compile && current && !request.failed ? request.id : null,
            signal => run(request, compile, signal));
        }
      }
    } catch (e) {
      if (!closed) onError(e);
    } finally {
      reading = false;
    }
  }
  const unsubscribe = session.onChange(() => void scan());
  void scan();
  return {
    close() {
      closed = true;
      unsubscribe();
      for (const lane of lanes.values()) lane.close();
      lanes.clear();
    },
  };
}
