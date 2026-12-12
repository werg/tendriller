// Fixed-step inputs are absolute integer vectors. The schema defines a legal
// range per axis. The clock owner alone assigns the final simulation time.
export function inputSchema(bounds) {
  if (
    !Array.isArray(bounds) ||
    !bounds.length ||
    bounds.length > 64 ||
    !bounds.every(
      (b) => Array.isArray(b) && b.length === 2 && b.every(Number.isSafeInteger) && b[0] <= 0 && b[1] >= 0
    )
  )
    throw Error('Invalid input bounds');
  return {
    neutral: Object.freeze(bounds.map(() => 0)),
    accepts: (v) =>
      Array.isArray(v) &&
      v.length === bounds.length &&
      v.every((x, i) => Number.isSafeInteger(x) && x >= bounds[i][0] && x <= bounds[i][1]),
  };
}

export function heldControls(schema, lifetime) {
  if (!Number.isSafeInteger(lifetime) || lifetime < 1) throw Error('Invalid control lifetime');
  let next = 0,
    until = 0,
    held = schema.neutral;
  return {
    receive(sequence, value, tick) {
      if (
        !Number.isSafeInteger(sequence) ||
        sequence < next ||
        !schema.accepts(value) ||
        !Number.isSafeInteger(tick) ||
        tick < 0
      )
        return false;
      next = sequence + 1;
      held = Object.freeze(value.slice());
      until = tick + lifetime;
      return true;
    },
    at: (tick) => (tick < until ? held : schema.neutral),
    // Preserve the sequence fence on blur or timeout. A new seat term gets
    // a fresh receiver, and packets for the previous term are rejected upstream.
    release() {
      held = schema.neutral;
      until = 0;
    },
  };
}

export function inputTape({ schema, seats, limit }) {
  if (!Number.isSafeInteger(seats) || seats < 1 || seats > 16 || !Number.isSafeInteger(limit) || limit <= 0)
    throw Error('Invalid timeline bounds');
  const runs = [];
  let tick = 0;
  function append(values, count = 1) {
    if (
      !Array.isArray(values) ||
      values.length !== seats ||
      !values.every(schema.accepts) ||
      !Number.isSafeInteger(count) ||
      count <= 0 ||
      tick + count > limit
    )
      throw Error('Invalid input run');
    const last = runs.at(-1);
    if (last && last[1].every((v, i) => v.every((x, j) => x === values[i][j]))) last[0] += count;
    else runs.push([count, values.map((v) => v.slice())]);
    tick += count;
  }
  return {
    get tick() {
      return tick;
    },
    get runCount() {
      return runs.length;
    },
    append,
    snapshot() {
      return structuredClone(runs);
    },
    // Reject malformed history before exposing any of it to the caller.
    restore(history) {
      if (!Array.isArray(history) || history.length > limit) throw Error('Invalid input history');
      const prior = tick,
        old = runs.splice(0);
      tick = 0;
      try {
        for (const run of history) {
          if (!Array.isArray(run) || run.length !== 2) throw Error('Invalid input run');
          append(run[1], run[0]);
        }
      } catch (error) {
        runs.length = 0;
        for (const run of old) runs.push(run);
        tick = prior;
        throw error;
      }
    },
  };
}
