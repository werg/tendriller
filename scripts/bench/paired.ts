#!/usr/bin/env node
// Measure a candidate build against the live release on one machine: two runs of this checkout's
// bench (run.ts), each on its own host and build, taking turns visit by visit (turns.ts).
//
//   node scripts/bench/paired.ts --live DIR [--candidate DIR] --out DIR [--runs N] [--rounds R] -- [bench options]
//
// Each round is two fresh hosts, and the side that measures first alternates between rounds, so one
// host's or one page's luck does not stand for a release. Writes <out>/live-<round>.json and
// <out>/candidate-<round>.json (with their logs); `compare.ts --gate` judges them.
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dirname, '../..');
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    live: { type: 'string' },
    candidate: { type: 'string', default: root },
    out: { type: 'string' },
    runs: { type: 'string', default: '15' },
    rounds: { type: 'string', default: '2' },
    port: { type: 'string', default: '8795' },
  },
});
if (!values.live || !values.out) {
  throw Error('Usage: node scripts/bench/paired.ts --live DIR [--candidate DIR] --out DIR [--runs N] [--rounds R] -- [bench options]');
}
const out = resolve(values.out);
const rounds = Number(values.rounds);
const port = Number(values.port);
await mkdir(out, { recursive: true });

for (let round = 1; round <= rounds; round++) {
  const entries: Array<[string, string, string]> = [
    ['live', 'a', values.live],
    ['candidate', 'b', values.candidate],
  ];
  const sides = entries.map(async ([name, side, build], index) => {
    const log = createWriteStream(join(out, `${name}-${round}.log`));
    const child = spawn(
      process.execPath,
      [
        join(root, 'scripts/bench/run.ts'), '--root', resolve(build), '--port', String(port + index),
        '--turns', join(out, `turns-${round}`), '--side', side, '--turn-start', String((round - 1) % 2),
        '--runs', values.runs, '--out', join(out, `${name}-${round}.json`), ...positionals,
      ],
      { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on('line', (line) => {
        log.write(line + '\n');
        // The bench's own progress lines; its report stays in the log file
        if (/^\[\d\d:|Error/u.test(line)) console.log(`round ${round} ${name.padEnd(9)} ${line.slice(0, 600)}`);
      });
    }
    // A side that fails a scenario exits 1; its result file says which, and compare.ts judges it
    const code = await new Promise<number | null>((done) => child.on('close', done));
    await new Promise<void>((done) => log.end(done));
    console.log(`round ${round} ${name}: exit ${code}`);
  });
  await Promise.all(sides);
}
