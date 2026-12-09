// The Home and team-roster scale bench (scripts/bench/home-scale.mjs): one worker, long timeouts,
// and the scenarios to run (`BENCH_SCENARIOS`, e.g. `roster:100x10,delivery:1000`).
import { workerTestConfig } from "./vitest.shared.ts";

const config = await workerTestConfig("src/index.ts", ["test/bench/*.bench.ts"]);
export default {
  ...config,
  test: {
    ...config.test,
    maxWorkers: 1,
    testTimeout: 1_800_000,
    hookTimeout: 120_000,
    provide: { ...config.test?.provide, benchScenarios: process.env.BENCH_SCENARIOS ?? "roster:100x10" },
  },
};
