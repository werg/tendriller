// SPDX-License-Identifier: MIT
import { inputSchema, inputTape } from './fixed-input.mjs';
import { replayableProcess } from './interaction.mjs';
import { guiFingerprint } from './gui-runtime.mjs';
import { fixedSession } from './fixed-session.mjs';

// A runtime connects one deterministic engine protocol to a fixed clock and an
// independently verifiable tape. Callers own the transport, seat authority,
// engine loading, and presentation. Engine plans contain named inputs per seat.
export function createSimulationRuntime({ hz, seats, maxSeconds, fields }) {
  const limit = hz * maxSeconds;
  if (!Number.isSafeInteger(hz) || hz < 1 || !Number.isSafeInteger(maxSeconds) || maxSeconds < 1 ||
      !Number.isSafeInteger(limit) || !Number.isSafeInteger(seats) || seats < 1 || seats > 16 ||
      !Array.isArray(fields) || !fields.length)
    throw Error('Invalid simulation profile.');
  const names = new Set();
  for (const field of fields) {
    if (!Array.isArray(field) || typeof field[0] !== 'string' || !field[0] || names.has(field[0]) ||
        !Number.isSafeInteger(field[1]) || field[1] < 1 || !Array.isArray(field[2]) ||
        !Array.isArray(field[3]) || (field[4] !== undefined &&
          (field[4] !== 'boolean' || field[1] !== 1 || field[2].length)))
      throw Error('Invalid simulation input fields.');
    names.add(field[0]);
  }
  const profile = { hz, seats, maxSeconds, fields: structuredClone(fields) };
  const schema = inputSchema(profile.fields.map(([, scale, negative]) => [negative.length ? -scale : 0, scale]));
  const tape = () => inputTape({ schema, seats, limit });
  const validDigest = digest => typeof digest === 'string' && digest.length > 0 && digest.length <= 256;

  function validate(record, expectDigest) {
    const inputs = tape();
    if (!record || !Number.isSafeInteger(record.tick) || record.tick < 0 ||
        (expectDigest && !validDigest(record.digest)) || (record.digest !== undefined && !validDigest(record.digest)))
      throw Error('Incomplete recording.');
    inputs.restore(record.runs);
    if (inputs.tick !== record.tick) throw Error('Incomplete recording.');
    return { runs: inputs.snapshot(), tick: inputs.tick, digest: record.digest };
  }

  function plan(runs) {
    return runs.map(([count, vectors]) => ({
      count,
      inputs: vectors.map(vector => Object.fromEntries(profile.fields.map(([name, , , , type], i) =>
        [name, type === 'boolean' ? Boolean(vector[i]) : vector[i]]))),
    }));
  }

  function checkFrame(frame, tick) {
    if (!frame || frame.tick !== tick || !validDigest(frame.digest)) throw Error('Invalid simulation result at tick ' + tick);
    return frame;
  }

  return {
    encodeRecording(build, snapshot) {
      const { runs, tick, digest } = validate(snapshot, true);
      return new TextEncoder().encode(JSON.stringify({ version: 1, build, runs, tick, digest }));
    },
    decodeRecording(build, bytes) {
      const saved = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (saved?.version !== 1 || saved.build !== build) throw Error('Incompatible recording.');
      return validate(saved, true);
    },
    async replay(record, boot) {
      const { runs, tick, digest } = validate(record, record?.tick !== 0);
      const frame = checkFrame(await boot(plan(runs)), tick);
      if (digest !== undefined && frame.digest !== digest) throw Error('Replay mismatch at tick ' + tick);
      return frame;
    },
    async compareRuns(build,record,create,signal) {
      // Runs are atomic pairs of seat vectors. Never split the seats or
      // rearrange live input. Both copies start from the same tape prefix.
      const {runs,tick,digest}=validate(record,true);
      if(runs.length<2)throw Error('Two distinct input runs are required.');
      const prefix=runs.slice(0,-2);
      const hash=frame=>guiFingerprint(new TextEncoder().encode(JSON.stringify([frame.tick,frame.digest])));
      const runtime=replayableProcess({build,surface:'Simulation fingerprint',maxCost:limit*2,
        async open(){
          const child=await create();
          let current, ticks=0;
          async function advance(slice,boot){
            const cost=slice.reduce((n,[count])=>n+count,0);
            ticks+=cost;
            current=checkFrame(await child.advance(plan(slice),boot),ticks);
            return {rest:true,effects:[],cost};
          }
          return {restore:records=>advance(records,true),apply:run=>advance([run],false),
            observe:()=>hash(current),checkpoint:()=>current,close:()=>child.close()};
        }});
      return runtime.experiment({checkpoint:{build,state:prefix},actions:runs.slice(-2),
        expected:[undefined,undefined,await hash({tick,digest})],swap:true,signal});
    },
    session({ initial, advance, onFrame, onState, ...options }) {
      const recording = validate(initial, true);
      let tick = recording.tick;
      let completed;
      return fixedSession({
        ...options, profile, initial: recording,
        async step(vectors) {
          const runs = vectors.map(values => [1, values]);
          completed = checkFrame(await advance(plan(runs)), tick + vectors.length);
          tick = completed.tick;
          return completed;
        },
        onState(state) {
          if (state.failed) completed = undefined;
          if (completed?.tick === state.tick) {
            const frame = completed;
            completed = undefined;
            onFrame?.(frame);
          }
          onState?.(state);
        },
      });
    },
  };
}
