import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d]);

export function sanitizeToolName(/** @type {unknown} */ raw, fallback = 'my-tool') {
  const clean = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '');
  return clean || fallback;
}

/**
 * Scaffold a reproducible Nix + Rust `wasm32-wasip1` starter package that builds into a
 * single WASI binary ready for `tendril os pkg build-nix` / `tendril os pkg install`.
 */
export async function scaffoldNixWasiPackage(/** @type {string} */ targetDir, /** @type {{ name?: string }} */ { name } = {}) {
  const dir = resolve(targetDir);
  const toolName = sanitizeToolName(name || basename(dir));
  const crateName = toolName.replace(/-/gu, '_');
  await mkdir(join(dir, 'src'), { recursive: true });

  const cargoToml = `[package]
name = "${crateName}"
version = "0.1.0"
edition = "2021"

[[bin]]
name = "${toolName}"
path = "src/main.rs"

[profile.release]
opt-level = "s"
lto = true
strip = true
`;

  const mainRs = `use std::env;
use std::io::{self, Read};

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("${toolName} 0.1.0 (wasm32-wasip1)");
        return;
    }
    let mut input = String::new();
    if args.is_empty() {
        let _ = io::stdin().read_to_string(&mut input);
    }
    let text = if args.is_empty() { input.trim().to_string() } else { args.join(" ") };
    println!("${toolName}: {}", text);
}
`;

  const flakeNix = `{
  description = "Chronolog OS WASI CLI package (${toolName})";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" "x86_64-darwin" ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f (import nixpkgs { inherit system; }));
    in {
      packages = forAllSystems (pkgs: {
        default = pkgs.rustPlatform.buildRustPackage {
          pname = "${toolName}";
          version = "0.1.0";
          src = ./.;
          cargoLock.lockFile = ./Cargo.lock;
          buildPhase = ''
            cargo build --release --target wasm32-wasip1
          '';
          installPhase = ''
            mkdir -p $out/bin
            cp target/wasm32-wasip1/release/${toolName}.wasm $out/bin/${toolName}.wasm
          '';
          doCheck = false;
        };
      });
    };
}
`;

  const readme = `# ${toolName} (Chronolog OS WASI package)

Build and hot-install directly into a Chronolog OS Desktop VM:

\`\`\`sh
# With Nix flakes (ensure Cargo.lock exists via \`cargo generate-lockfile\`):
tendril os pkg build-nix . --page <slug> --name ${toolName}

# Or with local Cargo (rustup target add wasm32-wasip1):
tendril os pkg build-nix . --cargo --page <slug> --name ${toolName}
\`\`\`
`;

  await Promise.all([
    writeFile(join(dir, 'Cargo.toml'), cargoToml, 'utf8'),
    writeFile(join(dir, 'src/main.rs'), mainRs, 'utf8'),
    writeFile(join(dir, 'flake.nix'), flakeNix, 'utf8'),
    writeFile(join(dir, 'README.md'), readme, 'utf8'),
  ]);
  return { dir, name: toolName, files: ['Cargo.toml', 'src/main.rs', 'flake.nix', 'README.md'] };
}

/** @returns {Promise<string[]>} */
async function findWasmFiles(/** @type {string} */ rootDir, depth = 0) {
  if (depth > 4) return [];
  const entries = await readdir(rootDir, { withFileTypes: true }).catch(() => []);
  /** @type {string[]} */
  const found = [];
  for (const entry of entries) {
    const full = join(rootDir, entry.name);
    if (entry.isFile() && entry.name.endsWith('.wasm')) found.push(full);
    else if (entry.isDirectory() && !entry.name.startsWith('.')) {
      found.push(...(await findWasmFiles(full, depth + 1)));
    }
  }
  return found.sort();
}

export async function validateWasmBinary(/** @type {string} */ wasmPath) {
  const bytes = await readFile(wasmPath);
  if (bytes.byteLength < 8 || !bytes.subarray(0, 4).equals(WASM_MAGIC)) {
    throw Object.assign(Error(`Not a valid WebAssembly binary: ${wasmPath}`), { code: 'WASM_INVALID_BINARY' });
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { path: wasmPath, bytes, size: bytes.byteLength, sha256 };
}

/**
 * Compile a Nix flake installable (e.g. `.`, `./pkg#tool`, `github:org/repo#pkg`) or a local
 * Cargo `wasm32-wasip1` crate (`useCargo: true`) and return the validated `.wasm` binary.
 */
export async function buildNixWasiPackage(/** @type {string | undefined} */ installable, /** @type {{ useCargo?: boolean, name?: string, signal?: AbortSignal }} */ { useCargo = false, name = '', signal } = {}) {
  const target = String(installable || '.').trim();
  let wasmPath = null;
  let buildTool = useCargo ? 'cargo' : 'nix';

  if (useCargo) {
    const dir = resolve(target);
    await execFileAsync('cargo', ['build', '--release', '--target', 'wasm32-wasip1'], { cwd: dir, signal, maxBuffer: 32 * 1024 * 1024 });
    const releaseDir = join(dir, 'target', 'wasm32-wasip1', 'release');
    const candidates = (await readdir(releaseDir).catch(() => []))
      .filter(f => f.endsWith('.wasm'))
      .map(f => join(releaseDir, f))
      .sort();
    wasmPath = candidates.find(p => name && basename(p, '.wasm') === name) ?? candidates[0] ?? null;
  } else {
    const { stdout } = await execFileAsync(
      'nix',
      ['build', '--no-link', '--print-out-paths', target],
      { signal, maxBuffer: 16 * 1024 * 1024 },
    );
    const outPaths = stdout.trim().split(/\r?\n/u).map(s => s.trim()).filter(Boolean);
    for (const outPath of outPaths) {
      const info = await stat(outPath).catch(() => null);
      if (info?.isFile() && outPath.endsWith('.wasm')) { wasmPath = outPath; break; }
      if (info?.isDirectory()) {
        const found = await findWasmFiles(outPath);
        if (found.length) {
          wasmPath = found.find((/** @type {string} */ p) => name && basename(p, '.wasm') === name) ?? found[0];
          break;
        }
      }
    }
  }

  if (!wasmPath) {
    throw Object.assign(Error(`No .wasm output found after ${buildTool} build of ${target}`), { code: 'WASM_OUTPUT_NOT_FOUND' });
  }
  const validated = await validateWasmBinary(wasmPath);
  const inferredName = sanitizeToolName(name || basename(wasmPath, '.wasm'));
  return { ...validated, name: inferredName, buildTool };
}

/**
 * Resolve a `.wasm` binary from a single user spec — either an existing `.wasm` file, a local
 * Cargo/Nix project directory, or a Nix flake installable — check whether the exact SHA-256 is
 * already installed in the target VM's `/pkg` environment, and install it with provenance.
 */
export async function resolveWasiPackageSpec(/** @type {string} */ spec, /** @type {{ useCargo?: boolean, name?: string, signal?: AbortSignal }} */ { useCargo = false, name = '', signal } = {}) {
  const raw = String(spec || '').trim();
  if (!raw) throw Object.assign(Error('Package spec is required (path to .wasm, local directory, or Nix flake ref).'), { code: 'WASM_SPEC_REQUIRED' });
  const localPath = resolve(raw);
  const info = await stat(localPath).catch(() => null);
  if (info?.isFile() && localPath.endsWith('.wasm')) {
    const validated = await validateWasmBinary(localPath);
    const inferredName = sanitizeToolName(name || basename(localPath, '.wasm'));
    return { ...validated, name: inferredName, buildTool: 'wasm-file', spec: raw };
  }
  if (info?.isDirectory()) {
    const hasFlake = Boolean(await stat(join(localPath, 'flake.nix')).catch(() => null));
    const hasCargo = Boolean(await stat(join(localPath, 'Cargo.toml')).catch(() => null));
    const built = await buildNixWasiPackage(localPath, {
      useCargo: Boolean(useCargo) || (hasCargo && !hasFlake),
      name,
      signal,
    });
    return { ...built, spec: raw };
  }
  const built = await buildNixWasiPackage(raw, { useCargo: Boolean(useCargo), name, signal });
  return { ...built, spec: raw };
}

export async function addNixOrWasiPackage(/** @type {string} */ spec, /** @type {{ session?: import('../../../contract/sandbox-tools.mjs').SandboxSession, pagePackageInstall?: typeof import('../../../contract/sandbox-tools.mjs').pagePackageInstall, discoverLogTools?: typeof import('../../../contract/sandbox-tools.mjs').discoverLogTools, name?: string, kind?: string, title?: string, description?: string, useCargo?: boolean, preview?: boolean, force?: boolean, topic?: string, operationId?: string, signal?: AbortSignal }} */ {
  session,
  pagePackageInstall,
  discoverLogTools,
  name = '',
  kind = 'cli',
  title,
  description,
  useCargo = false,
  preview = false,
  force = false,
  topic,
  operationId,
  signal,
} = {}) {
  const resolved = await resolveWasiPackageSpec(spec, { useCargo, name, signal });
  if (!session) {
    return {
      ok: true,
      installed: false,
      cached: false,
      name: resolved.name,
      buildTool: resolved.buildTool,
      wasmPath: resolved.path,
      size: resolved.size,
      sha256: resolved.sha256,
      provenance: { spec: resolved.spec, sha256: resolved.sha256, buildTool: resolved.buildTool },
    };
  }
  const osTopic = typeof topic === 'string' && topic
    ? topic
    : ((await discoverLogTools?.(session).catch(() => []))?.find((/** @type {{ topic?: unknown }} */ t) => typeof t?.topic === 'string' && t.topic.startsWith('os/'))?.topic || 'os/desktop');
  if (!force && !preview && kind === 'cli') {
    const env = /** @type {{ packages?: unknown, tools?: unknown } | null} */ (await session.query(osTopic, { query: 'environment', arguments: {} }).catch(() => null));
    /** @type {({ name?: unknown, id?: unknown, sha256?: unknown, ref?: unknown } | null)[]} */
    const existingList = Array.isArray(env?.packages)
      ? env.packages
      : Array.isArray(env?.tools)
        ? env.tools
        : env?.tools && typeof env.tools === 'object'
          ? Object.entries(env.tools).map(([k, v]) => ({ name: k, ...(v && typeof v === 'object' ? v : {}) }))
          : [];
    const expectedRef = `cas:sha256-${resolved.sha256}`;
    const match = existingList.find(entry => {
      const entryName = sanitizeToolName(entry?.name || entry?.id || '', '');
      const entrySha = entry?.sha256 || (typeof entry?.ref === 'string' && entry.ref.startsWith('cas:sha256-') ? entry.ref.slice('cas:sha256-'.length) : '');
      return entryName === resolved.name && (entrySha === resolved.sha256 || entry?.ref === expectedRef);
    });
    if (match) {
      return {
        ok: true,
        installed: true,
        cached: true,
        alreadyInstalled: true,
        name: resolved.name,
        buildTool: resolved.buildTool,
        wasmPath: resolved.path,
        size: resolved.size,
        sha256: resolved.sha256,
        ref: expectedRef,
        provenance: { spec: resolved.spec, sha256: resolved.sha256, buildTool: resolved.buildTool },
      };
    }
  }
  const res = await /** @type {typeof import('../../../contract/sandbox-tools.mjs').pagePackageInstall} given with a session */ (pagePackageInstall)(session, {
    kind,
    name: resolved.name,
    ...(typeof title === 'string' ? { title } : {}),
    ...(typeof description === 'string' ? { description } : {}),
    wasmBase64: resolved.bytes.toString('base64'),
    preview: Boolean(preview),
    topic: osTopic,
    ...(typeof operationId === 'string' ? { operationId } : {}),
  });
  return {
    ...res,
    cached: false,
    alreadyInstalled: false,
    buildTool: resolved.buildTool,
    wasmPath: resolved.path,
    size: resolved.size,
    sha256: resolved.sha256,
    provenance: { spec: resolved.spec, sha256: resolved.sha256, buildTool: resolved.buildTool },
  };
}
