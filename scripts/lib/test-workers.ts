// How many test workers a suite may start on this host: at most `max`, at most the CPU count,
// and one per `perWorkerGiB` of memory this process may still use (cgroup-aware, so a
// `systemd-run -p MemoryMax=…` cap counts). `TENDRILLER_TEST_WORKERS` overrides it.
import { availableParallelism, freemem } from 'node:os';

export interface TestWorkersOptions {
  max?: number;
  perWorkerGiB?: number;
}

export function testWorkers({ max = 4, perWorkerGiB = 1.5 }: TestWorkersOptions = {}): number {
  const forced = Number.parseInt(process.env.TENDRILLER_TEST_WORKERS ?? '', 10);
  if (Number.isInteger(forced) && forced > 0) return forced;
  const available = typeof process.availableMemory === 'function' ? process.availableMemory() : freemem();
  const byMemory = Math.floor(available / (perWorkerGiB * 1024 ** 3));
  return Math.max(1, Math.min(max, availableParallelism(), byMemory));
}
