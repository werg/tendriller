/**
 * Runs the page compiler (`tendril-build.wasm`, Oxc) over files in memory: no page log, no OS
 * topic, no disk. A Worker may not compile Wasm from bytes, so its caller passes a module that
 * came with the Worker's own bundle, and hosted MCP can check and build a page with it.
 *
 * The program is a plain WASI command. It gets one directory tree, `/`, holding `files` and what
 * it writes, a fixed clock-free environment and no network, so the same input gives the same
 * bytes on every host.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

export interface CompilerRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Every file in the tree after the run, by absolute path: the inputs and what the program wrote. */
  readonly files: ReadonlyMap<string, Uint8Array>;
}

/** Most bytes one run may hold in files, inputs included. */
export const COMPILER_FILE_BYTES = 48 * 1024 * 1024;

const OK = 0, BADF = 8, EXIST = 20, INVAL = 28, ISDIR = 31, NOENT = 44, NOSPC = 51, NOTDIR = 54, NOTSUP = 58, RANGE = 68;
const DIRECTORY = 3, REGULAR = 4, CHARACTER = 2;
const O_CREAT = 1, O_DIRECTORY = 2, O_EXCL = 4, O_TRUNC = 8;
const ALL_RIGHTS = 0xffff_ffff_ffff_ffffn;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Growable file content; `bytes` may be longer than the file. */
interface MemoryFile { bytes: Uint8Array; size: number; ino: bigint }
type Descriptor =
  | { kind: 'file'; file: MemoryFile; at: number; append: boolean }
  | { kind: 'dir'; path: string }
  | { kind: 'stdin' }
  | { kind: 'out'; chunks: Uint8Array[] };

class Exit extends Error {
  readonly exitCode: number;
  constructor(exitCode: number) { super(`exit ${exitCode}`); this.exitCode = exitCode; }
}

/** `path` below `base`, with `.` and `..` resolved; never above the root. */
function resolvePath(base: string, path: string): string {
  const parts: string[] = [];
  for (const part of `${path.startsWith('/') ? '' : base}/${path}`.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `/${parts.join('/')}`;
}

const parentOf = (path: string): string => path.slice(0, path.lastIndexOf('/')) || '/';

const joined = (chunks: readonly Uint8Array[]): string => {
  const bytes = new Uint8Array(chunks.reduce((n, chunk) => n + chunk.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
  return decoder.decode(bytes);
};

/** Run `argv` over `files` (absolute paths). Resolves with the program's own exit code; throws only where it crashed. */
export async function runPageCompiler(
  module: WebAssembly.Module,
  { argv, files }: { readonly argv: readonly string[]; readonly files: ReadonlyMap<string, Uint8Array> },
): Promise<CompilerRun> {
  const contents = new Map<string, MemoryFile>();
  const directories = new Map<string, bigint>([['/', 1n]]);
  let nextIno = 2n, held = 0;
  const mkdirs = (path: string): void => {
    if (directories.has(path)) return;
    mkdirs(parentOf(path));
    directories.set(path, nextIno++);
  };
  for (const [path, bytes] of files) {
    const at = resolvePath('/', path);
    mkdirs(parentOf(at));
    contents.set(at, { bytes, size: bytes.byteLength, ino: nextIno++ });
    held += bytes.byteLength;
  }
  if (held > COMPILER_FILE_BYTES) throw Object.assign(new Error(`This page's files are larger than ${COMPILER_FILE_BYTES} bytes together.`), { code: 'page_too_large' });

  const stdout: Uint8Array[] = [], stderr: Uint8Array[] = [];
  const descriptors = new Map<number, Descriptor>([
    [0, { kind: 'stdin' }], [1, { kind: 'out', chunks: stdout }], [2, { kind: 'out', chunks: stderr }], [3, { kind: 'dir', path: '/' }],
  ]);
  let memory: WebAssembly.Memory;
  const view = () => new DataView(memory.buffer);
  const bytesAt = (ptr: number, len: number) => new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0);
  const text = (ptr: number, len: number) => decoder.decode(bytesAt(ptr, len).slice());
  const put32 = (ptr: number, value: number) => view().setUint32(ptr >>> 0, value >>> 0, true);
  const put64 = (ptr: number, value: bigint) => view().setBigUint64(ptr >>> 0, value, true);

  const strings = (values: readonly string[]) => values.map(value => encoder.encode(`${value}\0`));
  const args = strings(argv), environment = strings(['HOME=/', 'PWD=/', 'LANG=C.UTF-8']);
  const sizes = (list: readonly Uint8Array[], count: number, size: number) => {
    put32(count, list.length);
    put32(size, list.reduce((n, item) => n + item.byteLength, 0));
    return OK;
  };
  const lay = (list: readonly Uint8Array[], pointers: number, buffer: number) => {
    let at = buffer >>> 0;
    list.forEach((item, i) => { put32(pointers + i * 4, at); bytesAt(at, item.byteLength).set(item); at += item.byteLength; });
    return OK;
  };
  const vectors = (ptr: number, count: number): Uint8Array[] => {
    const out: Uint8Array[] = [];
    for (let i = 0; i < count; i++) out.push(bytesAt(view().getUint32(ptr + i * 8, true), view().getUint32(ptr + i * 8 + 4, true)));
    return out;
  };
  const stat = (out: number, ino: bigint, type: number, size: number) => {
    bytesAt(out, 64).fill(0);
    put64(out, 1n);
    put64(out + 8, ino);
    view().setUint8((out >>> 0) + 16, type);
    put64(out + 24, 1n);
    put64(out + 32, BigInt(size));
    return OK;
  };
  const statPath = (path: string, out: number): number => {
    const file = contents.get(path);
    if (file) return stat(out, file.ino, REGULAR, file.size);
    const ino = directories.get(path);
    return ino === undefined ? NOENT : stat(out, ino, DIRECTORY, 0);
  };
  const base = (fd: number): string | null => { const d = descriptors.get(fd); return d?.kind === 'dir' ? d.path : null; };
  const write = (file: MemoryFile, at: number, bytes: Uint8Array): boolean => {
    const end = at + bytes.byteLength;
    if (end > file.size) {
      if (held + end - file.size > COMPILER_FILE_BYTES) return false;
      held += end - file.size;
    }
    if (end > file.bytes.byteLength) {
      const grown = new Uint8Array(Math.max(end, file.bytes.byteLength * 2, 4096));
      grown.set(file.bytes.subarray(0, file.size));
      file.bytes = grown;
    }
    file.bytes.set(bytes, at);
    file.size = Math.max(file.size, end);
    return true;
  };

  const wasi = {
    args_sizes_get: (count: number, size: number) => sizes(args, count, size),
    args_get: (pointers: number, buffer: number) => lay(args, pointers, buffer),
    environ_sizes_get: (count: number, size: number) => sizes(environment, count, size),
    environ_get: (pointers: number, buffer: number) => lay(environment, pointers, buffer),
    // A hash map's seed: fixed, so that one input has one output
    random_get: (ptr: number, len: number) => { bytesAt(ptr, len).fill(7); return OK; },
    proc_exit: (code: number) => { throw new Exit(code); },
    fd_close: (fd: number) => descriptors.delete(fd) ? OK : BADF,
    fd_fdstat_get: (fd: number, out: number) => {
      const d = descriptors.get(fd);
      if (!d) return BADF;
      bytesAt(out, 24).fill(0);
      view().setUint8(out >>> 0, d.kind === 'dir' ? DIRECTORY : d.kind === 'file' ? REGULAR : CHARACTER);
      put64(out + 8, ALL_RIGHTS);
      put64(out + 16, ALL_RIGHTS);
      return OK;
    },
    fd_filestat_get: (fd: number, out: number) => {
      const d = descriptors.get(fd);
      if (!d) return BADF;
      if (d.kind === 'dir') return statPath(d.path, out);
      return d.kind === 'file' ? stat(out, d.file.ino, REGULAR, d.file.size) : stat(out, 0n, CHARACTER, 0);
    },
    fd_prestat_get: (fd: number, out: number) => {
      if (fd !== 3) return BADF;
      put32(out, 0);
      put32(out + 4, 1);
      return OK;
    },
    fd_prestat_dir_name: (fd: number, ptr: number, len: number) => {
      if (fd !== 3) return BADF;
      if (len < 1) return INVAL;
      bytesAt(ptr, 1).set(encoder.encode('/'));
      return OK;
    },
    fd_read: (fd: number, iovs: number, count: number, out: number) => {
      const d = descriptors.get(fd);
      if (!d) return BADF;
      if (d.kind === 'dir') return ISDIR;
      let read = 0;
      if (d.kind === 'file') for (const target of vectors(iovs, count)) {
        const part = d.file.bytes.subarray(d.at, Math.min(d.file.size, d.at + target.byteLength));
        target.set(part);
        d.at += part.byteLength;
        read += part.byteLength;
        if (part.byteLength < target.byteLength) break;
      }
      put32(out, read);
      return OK;
    },
    fd_write: (fd: number, iovs: number, count: number, out: number) => {
      const d = descriptors.get(fd);
      if (!d) return BADF;
      if (d.kind === 'dir') return ISDIR;
      if (d.kind === 'stdin') return BADF;
      let written = 0;
      for (const source of vectors(iovs, count)) {
        if (d.kind === 'out') d.chunks.push(source.slice());
        else {
          if (d.append) d.at = d.file.size;
          if (!write(d.file, d.at, source)) return NOSPC;
          d.at += source.byteLength;
        }
        written += source.byteLength;
      }
      put32(out, written);
      return OK;
    },
    fd_readdir: (fd: number, buffer: number, length: number, cookie: bigint, out: number) => {
      const path = base(fd);
      if (path === null) return NOTDIR;
      const prefix = path === '/' ? '/' : `${path}/`;
      const direct = (candidate: string) => candidate !== path && candidate.startsWith(prefix) && !candidate.slice(prefix.length).includes('/');
      const entries = [
        ...[...directories].filter(([p]) => direct(p)).map(([p, ino]) => ({ name: p.slice(prefix.length), ino, type: DIRECTORY })),
        ...[...contents].filter(([p]) => direct(p)).map(([p, file]) => ({ name: p.slice(prefix.length), ino: file.ino, type: REGULAR })),
      ].sort((a, b) => (a.name < b.name ? -1 : 1));
      let used = 0;
      for (let i = Number(cookie); i < entries.length && used < length; i++) {
        const { name, ino, type } = entries[i]!;
        const encoded = encoder.encode(name), record = new Uint8Array(24 + encoded.byteLength), head = new DataView(record.buffer);
        head.setBigUint64(0, BigInt(i + 1), true);
        head.setBigUint64(8, ino, true);
        head.setUint32(16, encoded.byteLength, true);
        head.setUint8(20, type);
        record.set(encoded, 24);
        // A record that does not fit is cut: the program asks again from its cookie with more room
        const part = record.subarray(0, length - used);
        bytesAt(buffer + used, part.byteLength).set(part);
        used += part.byteLength;
      }
      put32(out, used);
      return OK;
    },
    path_create_directory: (fd: number, ptr: number, len: number) => {
      const from = base(fd);
      if (from === null) return BADF;
      const path = resolvePath(from, text(ptr, len));
      if (directories.has(path) || contents.has(path)) return EXIST;
      if (!directories.has(parentOf(path))) return NOENT;
      directories.set(path, nextIno++);
      return OK;
    },
    path_filestat_get: (fd: number, _flags: number, ptr: number, len: number, out: number) => {
      const from = base(fd);
      return from === null ? BADF : statPath(resolvePath(from, text(ptr, len)), out);
    },
    path_open: (fd: number, _dirflags: number, ptr: number, len: number, oflags: number, _rights: bigint, _inheriting: bigint, fdflags: number, out: number) => {
      const from = base(fd);
      if (from === null) return BADF;
      const path = resolvePath(from, text(ptr, len));
      let opened: Descriptor;
      if (directories.has(path)) {
        if ((oflags & (O_CREAT | O_TRUNC)) !== 0 && (oflags & O_DIRECTORY) === 0) return ISDIR;
        opened = { kind: 'dir', path };
      } else {
        if ((oflags & O_DIRECTORY) !== 0) return contents.has(path) ? NOTDIR : NOENT;
        let file = contents.get(path);
        if (file && (oflags & O_CREAT) !== 0 && (oflags & O_EXCL) !== 0) return EXIST;
        if (!file) {
          if ((oflags & O_CREAT) === 0 || !directories.has(parentOf(path))) return NOENT;
          contents.set(path, file = { bytes: new Uint8Array(0), size: 0, ino: nextIno++ });
        } else if ((oflags & O_TRUNC) !== 0) {
          held -= file.size;
          file.bytes = new Uint8Array(0);
          file.size = 0;
        } else file.bytes = file.bytes.slice(0, file.size); // an input is the caller's: never written in place
        opened = { kind: 'file', file, at: 0, append: (fdflags & 1) !== 0 };
      }
      let free = 4;
      while (descriptors.has(free)) free++;
      descriptors.set(free, opened);
      put32(out, free);
      return OK;
    },
  };
  let cwd = '/';
  const imports: WebAssembly.Imports = {
    wasi_snapshot_preview1: wasi,
    wasi_ext: {
      proc_ids: (out: number) => { put32(out, 1); put32(out + 4, 0); return OK; },
      proc_chdir: (fd: number, ptr: number, len: number) => {
        const path = resolvePath(base(fd) ?? cwd, text(ptr, len));
        if (!directories.has(path)) return contents.has(path) ? NOTDIR : NOENT;
        cwd = path;
        return OK;
      },
      proc_getcwd: (ptr: number, cap: number, out: number) => {
        const bytes = encoder.encode(cwd);
        put32(out, bytes.byteLength);
        if (bytes.byteLength > cap >>> 0) return RANGE;
        bytesAt(ptr, bytes.byteLength).set(bytes);
        return OK;
      },
    },
    chronolog_proc: {
      sha256: (ptr: number, len: number, out: number) => {
        bytesAt(out, 64).set(encoder.encode(bytesToHex(sha256(bytesAt(ptr, len).slice()))));
        return 64;
      },
    },
  };
  // A newer compiler may ask for a call this host has not: it is told so, and says which
  for (const { module: from, name, kind } of WebAssembly.Module.imports(module)) {
    if (kind === 'function') ((imports[from] ??= {}) as Record<string, unknown>)[name] ??= () => NOTSUP;
  }
  const instance = await WebAssembly.instantiate(module, imports);
  memory = instance.exports.memory as WebAssembly.Memory;
  let exitCode = 0;
  try { (instance.exports._start as () => void)(); }
  catch (error) {
    if (!(error instanceof Exit)) {
      throw Object.assign(new Error(`The page compiler stopped: ${error instanceof Error ? error.message : String(error)}. ${joined(stderr)}`.trim(), { cause: error }), { code: 'page_compiler_stopped' });
    }
    exitCode = error.exitCode;
  }
  return {
    exitCode, stdout: joined(stdout), stderr: joined(stderr),
    files: new Map([...contents].map(([path, file]) => [path, file.bytes.subarray(0, file.size)])),
  };
}
