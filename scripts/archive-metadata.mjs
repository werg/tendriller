import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';

// Bind archive metadata as well as contents: neither checkout permissions nor
// the builder's umask may change a release composition. Keep executable bits.
export const ARCHIVE_METADATA = Object.freeze([
  '--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner',
  '--mode=u+rwX,go+rX,go-w',
]);

let gnu;
/** Whether `tar` here is GNU tar, which alone takes ARCHIVE_METADATA (macOS ships BSD tar). */
export const hasGnuTar = () => gnu ??= /GNU tar/.test(spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout ?? '');

/**
 * Pack `paths` under `cwd` into the gzipped tar `file`, with metadata that depends on neither the
 * checkout nor the builder. Without GNU tar the same entries are written here, in the same order;
 * the compressed bytes may differ from GNU tar's, so releases keep building on Linux.
 * @param {string} file @param {string} cwd @param {readonly string[]} paths
 * @param {{ exclude?: readonly string[], portable?: boolean }} [options]
 */
export function packArchive(file, cwd, paths, { exclude = [], portable = !hasGnuTar() } = {}) {
  if (!portable) {
    execFileSync('tar', [...ARCHIVE_METADATA, ...exclude.map(path => '--exclude=' + path), '-czf', file, '-C', cwd, ...paths]);
    return;
  }
  const plain = file + '.tar.tmp', out = openSync(plain, 'w');
  try {
    const add = name => {
      if (exclude.includes(name)) return;
      const path = join(cwd, name), stat = lstatSync(path);
      const mode = (stat.mode & 0o111) || stat.isDirectory() ? 0o755 : 0o644;
      if (stat.isDirectory()) {
        writeSync(out, header(name + '/', { mode, type: '5' }));
        for (const child of readdirSync(path).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) add(name + '/' + child);
      } else if (stat.isSymbolicLink()) writeSync(out, header(name, { mode: 0o777, type: '2', link: readlinkSync(path) }));
      else if (stat.isFile()) {
        const bytes = readFileSync(path);
        writeSync(out, header(name, { mode, type: '0', size: bytes.length }));
        writeAll(out, bytes);
        writeSync(out, Buffer.alloc(padding(bytes.length)));
      } else throw new Error(`Cannot archive ${path}: not a file, directory or link`);
    };
    for (const path of paths) add(path);
    writeSync(out, Buffer.alloc(1024));
  } finally { closeSync(out); }
  const target = openSync(file, 'w');
  try { execFileSync('gzip', ['-n', '-c', plain], { stdio: ['ignore', target, 'inherit'] }); }
  finally { closeSync(target); rmSync(plain, { force: true }); }
}
const padding = size => (512 - size % 512) % 512;
function writeAll(fd, bytes) {
  for (let offset = 0; offset < bytes.length;) offset += writeSync(fd, bytes, offset);
}
function header(name, { mode, type, size = 0, link = '' }) {
  const block = Buffer.alloc(512), octal = (value, width) => value.toString(8).padStart(width - 1, '0') + '\0';
  // GNU's long-name records carry what does not fit the 100-byte fields
  const long = [['L', name], ['K', link]].filter(([, value]) => Buffer.byteLength(value) > 100).map(([kind, value]) => {
    const bytes = Buffer.from(value + '\0');
    return Buffer.concat([header('././@LongLink', { mode: 0o644, type: kind, size: bytes.length }), bytes, Buffer.alloc(padding(bytes.length))]);
  });
  Buffer.from(name).copy(block, 0, 0, 100);
  block.write(octal(mode, 8), 100); block.write(octal(0, 8), 108); block.write(octal(0, 8), 116);
  block.write(octal(size, 12), 124); block.write(octal(0, 12), 136); block.write('        ', 148); block.write(type, 156);
  Buffer.from(link).copy(block, 157, 0, 100);
  block.write('ustar  \0', 257);
  block.write(block.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
  return Buffer.concat([...long, block]);
}
