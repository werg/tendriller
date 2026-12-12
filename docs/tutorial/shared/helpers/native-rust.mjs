import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

import { linkStep } from "./step-link.mjs";

const exec = promisify(execFile);
const toolchain = "1.94.1-x86_64-unknown-linux-gnu";
const compiler = "rustc 1.94.1 (e408947bf 2026-03-25)";
const target = "wasm32-unknown-unknown";
const targetLibrary = `lib/rustlib/${target}/lib`;
const linker = "/toolchain/lib/rustlib/x86_64-unknown-linux-gnu/bin/rust-lld";
const libraryDir = "/usr/lib/x86_64-linux-gnu";
const systemLibraries = ["libc.so.6", "libdl.so.2", "libgcc_s.so.1", "libm.so.6", "libpthread.so.0", "librt.so.1", "libz.so.1"];
const loader = "/lib64/ld-linux-x86-64.so.2";

export async function compileNativeRust({ source, sysroot, signal }) {
  signal?.throwIfAborted();
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("Native Rust compilation requires Linux x86_64 and bubblewrap");
  }
  if (typeof source !== "string" || !/^#!\[no_std\](?:\r?\n|$)/u.test(source) || Buffer.byteLength(source) > 131_072) {
    throw new Error("Provide a Rust source file up to 128 KiB beginning with #![no_std]");
  }
  if (typeof sysroot !== "string" || !isAbsolute(sysroot)) {
    throw new Error("Provide the absolute path to the pinned Rust sysroot");
  }
  const root = await realpath(sysroot);
  if (basename(root) !== toolchain) throw new Error(`Expected Rust sysroot ${toolchain}`);
  const libraries = (await readdir(join(root, targetLibrary))).sort().filter(
    (name) => /^lib(?:core|compiler_builtins)-[0-9a-f]+\.(?:rlib|rmeta)$/u.test(name),
  );
  if (libraries.length !== 4) throw new Error(`Expected the pinned ${target} core and compiler libraries`);
  const sourceBytes = Buffer.from(source, "utf8");
  const sourceSha256 = createHash("sha256").update(sourceBytes).digest("hex");
  const scratch = await mkdtemp(join(tmpdir(), "tendril-rust-"));
  try {
    const input = join(scratch, "source.rs");
    const output = join(scratch, "out");
    await mkdir(output);
    await writeFile(input, sourceBytes, { mode: 0o400, flag: "wx" });
    const sandbox = [
      "--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
      "--clearenv", "--setenv", "TMPDIR", "/tmp", "--setenv", "LD_LIBRARY_PATH", "/toolchain/lib",
      "--ro-bind", root, "/toolchain",
      "--tmpfs", `/toolchain/${targetLibrary}`,
      ...libraries.flatMap((name) => ["--ro-bind", join(root, targetLibrary, name), `/toolchain/${targetLibrary}/${name}`]),
      "--remount-ro", `/toolchain/${targetLibrary}`,
      ...systemLibraries.flatMap((name) => ["--ro-bind", join(libraryDir, name), join(libraryDir, name)]),
      "--symlink", "usr/lib", "/lib", "--ro-bind", loader, loader,
      "--ro-bind", input, "/input/source.rs", "--bind", output, "/output",
      "--tmpfs", "/tmp", "--chdir", "/input",
      "--", "/toolchain/bin/rustc",
    ];
    const run = async (args) => {
      try {
        return await exec("/usr/bin/prlimit", [
          "--fsize=8388608", "--as=2147483648", "--cpu=12", "--",
          "/usr/bin/bwrap", ...sandbox, ...args,
        ], { signal, timeout: 20_000, maxBuffer: 128 * 1024, env: {} });
      } catch (error) {
        signal?.throwIfAborted();
        throw new Error(error.stderr?.trim() || "Native Rust compiler failed to execute", { cause: error });
      }
    };
    const version = (await run(["--version"])).stdout.trim();
    if (version !== compiler) throw new Error(`Expected ${compiler}, received ${version}`);
    await run([
      "--sysroot=/toolchain", "--edition=2021", "--crate-name=reducer", "--crate-type=cdylib",
      `--target=${target}`, "-C", `linker=${linker}`, "-C", "panic=abort",
      "-C", "opt-level=s", "-C", "strip=symbols", "-C", "target-cpu=mvp",
      "-C", "link-arg=--import-memory", "-C", "link-arg=--max-memory=65536",
      "-C", "link-arg=--initial-memory=65536", "-C", "link-arg=-z",
      "-C", "link-arg=stack-size=4096", "/input/source.rs", "-o", "/output/reducer.wasm",
    ]);
    const result = join(output, "reducer.wasm");
    if ((await stat(result)).size > 1024 * 1024) throw new Error("Native Rust Wasm exceeds 1 MiB");
    const wasm = new Uint8Array(await readFile(result));
    linkStep(wasm, 96 * 72 * 4);
    return { wasm, compiler: version, sourceSha256 };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
