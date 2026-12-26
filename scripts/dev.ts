// One development command: build, migrate, then supervise asset watch + Wrangler.
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, readFileSync, appendFileSync } from "node:fs";
import { createAttestationKey } from "./attestation-key.ts";
import { ensureLocalRuntimeResources } from "./install-runtime-resources.ts";
import { ensureLocalDesktopAssets } from "./publish-runtime.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const children = new Set<ChildProcess>();
let stopping = false;

const child = (args: string[], opts: SpawnOptions = {}): ChildProcess => {
  const proc = spawn(process.execPath, args, { cwd: root, stdio: "inherit", ...opts });
  children.add(proc);
  proc.on("exit", () => children.delete(proc));
  return proc;
};

const run = (args: string[], opts: SpawnOptions = {}): Promise<void> => new Promise<void>((resolve, reject) => {
  const proc = child(args, opts);
  proc.once("error", reject);
  proc.once("exit", code => code === 0 ? resolve() : reject(new Error(`${args[0]} exited ${code}`)));
});

function stop(code: number): void {
  if (stopping) return;
  stopping = true;
  for (const proc of children) proc.kill("SIGTERM");
  process.exitCode = code;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => stop(0));

/** Local pages pin the host attestation key in signed admission policy, so keep one stable key in server/.dev.vars (gitignored). */
function ensureAttestationKey(): void {
  const vars = join(root, "server/.dev.vars");
  const current = existsSync(vars) ? readFileSync(vars, "utf8") : "";
  if (/^HOST_ATTESTATION_KEY=/m.test(current)) return;
  const key = createAttestationKey();
  appendFileSync(vars, `${current && !current.endsWith("\n") ? "\n" : ""}HOST_ATTESTATION_KEY='${JSON.stringify(key)}'\n`, { mode: 0o600 });
  console.log(`Generated a local host attestation key in server/.dev.vars (public key ${key.publicKey}).`);
}

/** The local Worker's origin, as `wrangler dev` serves it with these arguments. */
function localOrigin(extra: string[]): { origin: string; https: boolean } {
  let protocol = "http";
  let port = "8787";
  for (let i = 0; i < extra.length; i++) {
    const arg = extra[i];
    if (!arg) continue;
    const next = extra[i + 1];
    if (arg === "--local-protocol" && next) { protocol = next; i++; }
    else if (arg.startsWith("--local-protocol=")) protocol = arg.slice("--local-protocol=".length);
    else if (arg === "--port" && next) { port = next; i++; }
    else if (arg.startsWith("--port=")) port = arg.slice("--port=".length);
  }
  return { origin: `${protocol}://localhost:${port}`, https: protocol === "https" };
}

/**
 * Once the local Worker answers, give it the release's OS images from this checkout's image package
 * (scripts/fill-shared-images.ts; a filled host answers at once), so a Desktop created on it names
 * the host's copy instead of failing for want of one.
 */
async function fillSharedImagesWhenReady(extra: string[]): Promise<void> {
  const { origin, https } = localOrigin(extra);
  const env: NodeJS.ProcessEnv = { ...process.env, ...(https ? { NODE_TLS_REJECT_UNAUTHORIZED: "0" } : {}) };
  for (let tries = 0; tries < 150 && !stopping; tries++) {
    try { if ((await fetch(`${origin}/api/readiness`, { signal: AbortSignal.timeout(2000) })).ok) break; } catch { /* not up yet */ }
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  if (stopping) return;
  try { await run(["scripts/fill-shared-images.ts", origin, "--best-effort"], { stdio: ["ignore", "inherit", "inherit"], env }); }
  catch (error) { console.warn(`Warning: could not fill the local host's OS images (${error instanceof Error ? error.message : String(error)}); run node scripts/fill-shared-images.ts ${origin} before creating a Desktop.`); }
}

function defaultLocalVars(extra: string[]): string[] {
  let protocol = "http";
  let port = "8787";
  let hasPublicBase = false;
  let hasLocalDevAuth = false;
  for (let i = 0; i < extra.length; i++) {
    const arg = extra[i];
    if (!arg) continue;
    const next = extra[i + 1];
    if (arg === "--var" && next?.startsWith("PUBLIC_BASE:")) hasPublicBase = true;
    else if (arg.startsWith("--var=PUBLIC_BASE:")) hasPublicBase = true;
    if (arg === "--var" && next?.startsWith("LOCAL_DEV_AUTH:")) hasLocalDevAuth = true;
    else if (arg.startsWith("--var=LOCAL_DEV_AUTH:")) hasLocalDevAuth = true;
    if (arg === "--local-protocol" && next) { protocol = next; i++; }
    else if (arg.startsWith("--local-protocol=")) protocol = arg.slice("--local-protocol=".length);
    else if (arg === "--port" && next) { port = next; i++; }
    else if (arg.startsWith("--port=")) port = arg.slice("--port=".length);
  }
  const args: string[] = [];
  if (!hasPublicBase) args.push("--var", `PUBLIC_BASE:${protocol}://localhost:${port}`);
  if (!hasLocalDevAuth) args.push("--var", "LOCAL_DEV_AUTH:1");
  return args;
}

try {
  ensureAttestationKey();
  const nonInteractive: SpawnOptions = { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, CI: "1" } };
  await run(["scripts/build.ts"]);
  try {
    const seeded = await ensureLocalRuntimeResources();
    if (seeded.installed > 0) {
      console.log(`Installed ${seeded.installed} pinned local speech/runtime resource(s) into local R2.`);
    }
    const desktopSeeded = await ensureLocalDesktopAssets();
    if (desktopSeeded.installed > 0) {
      console.log(`Installed ${desktopSeeded.installed} local desktop asset(s) into local R2.`);
    }
  } catch (error) {
    console.warn(`Warning: could not seed local speech/runtime resources (${error instanceof Error ? error.message : String(error)}). Voice recognition will stay unavailable until installed via scripts/install-runtime-resources.ts.`);
  }
  await run(["node_modules/wrangler/bin/wrangler.js", "d1", "migrations", "apply", "ACCOUNTS", "--local", "--config", "server/wrangler.jsonc"], nonInteractive);
  await run(["node_modules/wrangler/bin/wrangler.js", "d1", "execute", "ACCOUNTS", "--local", "--config", "server/wrangler.jsonc", "--command", "UPDATE service_state SET mode='open', account_page_cap=NULL, account_resident_cap=NULL, account_storage_cap=NULL WHERE id=1"], nonInteractive);
  if (!stopping) {
    const extra = process.argv.slice(2);
    const watcher = child(["scripts/build.ts", "--watch", "--skip-initial"]);
    const worker = child(["node_modules/wrangler/bin/wrangler.js", "dev", "--config", "server/wrangler.jsonc", ...defaultLocalVars(extra), ...extra]);
    for (const proc of [watcher, worker]) {
      proc.once("error", error => { console.error(error); stop(1); });
      proc.once("exit", code => { if (!stopping) stop(code || 1); });
    }
    void fillSharedImagesWhenReady(extra);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  stop(1);
}
