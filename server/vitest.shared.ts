import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { testWorkers } from "../scripts/lib/test-workers.mjs";
import { defineConfig } from "vitest/config";

const here = dirname(fileURLToPath(import.meta.url));
export async function workerTestConfig(main: string, include: string[]) {
  const migrations = await readD1Migrations(join(here, "migrations"));
  return defineConfig({
    root: here,
    plugins: [cloudflareTest({ main: join(here, main), wrangler: { configPath: join(here, "wrangler.public-test.jsonc") } })],
    // Each file starts workerd and real protocol peers. Keep finite transport
    // deadlines meaningful when browser qualification shares a developer host, and size the
    // pool by the memory left (TENDRILLER_TEST_WORKERS overrides).
    test: { include, maxWorkers: testWorkers({ max: 4, perWorkerGiB: 1.5 }), setupFiles: ["test/setup.ts"], testTimeout: 180_000, provide: { d1Migrations: migrations } },
  });
}
