// Only the trusted page catalog chooses a module. No executable URL or code
// comes from the room, input messages, or a saved session.
let engine, tick;
self.onmessage = async ({ data }) => {
  try {
    if (data.boot) {
      const { profile, seat, bytes } = data.boot;
      const url = new URL('./' + profile.engine + '.mjs', import.meta.url);
      const { createEngine } = await import(url.href);
      engine = await createEngine({ [profile.dataKey]: bytes, seat });
      tick = 0;
    }
    for (const [run, { count, inputs }] of data.runs.entries()) {
      for (let i = 0; i < count; i++) {
        engine.tick({ inputs: inputs.map(input => ({ ...input })), render: run === data.runs.length - 1 && i === count - 1 });
        tick++;
      }
    }
    const { width, height, rgba } = engine.frame();
    self.postMessage({ tick, width, height, rgba, digest: engine.stateDigest(), players: engine.players?.() }, [
      rgba.buffer,
    ]);
  } catch (e) {
    self.postMessage({ error: e.message || String(e) });
  }
};
