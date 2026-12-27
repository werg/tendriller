// Verify the ad-hoc code signature of a Mach-O executable, the way the loader's first checks do: parse the LC_CODE_SIGNATURE load
// command, the SuperBlob and its CodeDirectory, and recompute the SHA-256 of every 4 KiB page the CodeDirectory covers. macOS refuses
// to run an arm64 binary whose signature does not match its pages (and Gatekeeper judges x64 the same way), and injecting the Node SEA
// blob invalidates Node's own signature, so every darwin executable is re-signed ad hoc and must pass this check.
import { createHash } from 'node:crypto';

const MH_MAGIC_64 = 0xfeedfacf;
const LC_SEGMENT_64 = 0x19;
const LC_CODE_SIGNATURE = 0x1d;
const CPU = Object.freeze({ arm64: 0x0100000c, x64: 0x01000007 });
const MAGIC = Object.freeze({ superBlob: 0xfade0cc0, codeDirectory: 0xfade0c02, requirements: 0xfade0c01, cms: 0xfade0b01 });
const SLOT = Object.freeze({ codeDirectory: 0, requirements: 2, cms: 0x10000 });
const ADHOC = 0x2;
const PAGE_SIZE_LOG2 = 12;
const ARM64_PAGE_SIZE_LOG2 = 14;
const SHA256 = 2;
function fail(message: string): never {
  throw Object.assign(new Error(message), { code: 'macho_signature_invalid' });
}

export interface MachoSignatureInfo {
  identifier: string;
  pages: number;
  codeLimit: number;
  version: number;
}

/** The facts of a valid ad-hoc signature; throws `macho_signature_invalid` naming what is wrong. `cpu` is 'arm64' or 'x64'. */
export function verifyAdhocMachoSignature(bytes: Uint8Array | Buffer, { cpu }: { cpu?: 'arm64' | 'x64' } = {}): MachoSignatureInfo {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < 32 + 8 || buffer.readUInt32LE(0) !== MH_MAGIC_64) fail('Not a thin 64-bit Mach-O executable.');
  const machoCpu = buffer.readUInt32LE(4);
  if (cpu !== undefined && machoCpu !== CPU[cpu]) fail(`The Mach-O is not built for ${cpu}.`);
  const commands = buffer.readUInt32LE(16);
  const commandBytes = buffer.readUInt32LE(20);
  if (32 + commandBytes > buffer.length) fail('Truncated Mach-O load commands.');
  const segments = new Map<string, { fileoff: number; filesize: number }>();
  const signatures: Array<{ dataoff: number; datasize: number }> = [];
  for (let offset = 32, index = 0; index < commands; index++) {
    if (offset + 8 > 32 + commandBytes) fail('Malformed Mach-O load commands.');
    const command = buffer.readUInt32LE(offset);
    const size = buffer.readUInt32LE(offset + 4);
    if (size < 8 || offset + size > 32 + commandBytes) fail('Malformed Mach-O load command size.');
    if (command === LC_SEGMENT_64) {
      segments.set(buffer.subarray(offset + 8, offset + 24).toString('latin1').replace(/\0.*$/su, ''), {
        fileoff: Number(buffer.readBigUInt64LE(offset + 40)),
        filesize: Number(buffer.readBigUInt64LE(offset + 48)),
      });
    } else if (command === LC_CODE_SIGNATURE) {
      signatures.push({ dataoff: buffer.readUInt32LE(offset + 8), datasize: buffer.readUInt32LE(offset + 12) });
    }
    offset += size;
  }
  const signature = signatures[0];
  if (signatures.length !== 1 || !signature) fail(`The Mach-O must carry exactly one code signature (found ${signatures.length}).`);
  const { dataoff, datasize } = signature;
  const linkedit = segments.get('__LINKEDIT');
  const text = segments.get('__TEXT');
  if (!linkedit || !text) fail('The Mach-O has no __TEXT or __LINKEDIT segment.');
  if (dataoff % 16 !== 0 || dataoff < linkedit.fileoff || dataoff + datasize !== linkedit.fileoff + linkedit.filesize || dataoff + datasize !== buffer.length) {
    fail('The code signature must be 16-byte aligned and fill the end of __LINKEDIT and of the file.');
  }
  if ([...segments.values()].some(segment => segment.fileoff > linkedit.fileoff)) fail('__LINKEDIT must be the last segment.');

  const blob = buffer.subarray(dataoff, dataoff + datasize);
  if (blob.readUInt32BE(0) !== MAGIC.superBlob) fail('The code signature is not a SuperBlob.');
  const length = blob.readUInt32BE(4);
  const count = blob.readUInt32BE(8);
  if (length < 12 || length > datasize || count < 1 || count > 16 || 12 + count * 8 > length) fail('Malformed SuperBlob header.');
  if (!blob.subarray(length).every(byte => byte === 0)) fail('Unexpected data after the SuperBlob.');
  const entries = new Map<number, Buffer>();
  for (let index = 0; index < count; index++) {
    const type = blob.readUInt32BE(12 + index * 8);
    const offset = blob.readUInt32BE(16 + index * 8);
    if (entries.has(type) || offset + 8 > length) fail('Duplicate or out-of-range SuperBlob entry.');
    const size = blob.readUInt32BE(offset + 4);
    if (size < 8 || offset + size > length) fail('Out-of-range SuperBlob entry size.');
    entries.set(type, blob.subarray(offset, offset + size));
  }
  const directory = entries.get(SLOT.codeDirectory);
  if (!directory || directory.readUInt32BE(0) !== MAGIC.codeDirectory) fail('The signature has no CodeDirectory.');
  if (directory.length < 88) fail('The CodeDirectory is too short (it must be version 0x20400 or later).');
  const version = directory.readUInt32BE(8);
  const flags = directory.readUInt32BE(12);
  const hashOffset = directory.readUInt32BE(16);
  const identOffset = directory.readUInt32BE(20);
  const special = directory.readUInt32BE(24);
  const slots = directory.readUInt32BE(28);
  const codeLimit = directory.readUInt32BE(32);
  const hashSize = directory[36];
  const hashType = directory[37];
  const pageLog2 = directory[39];
  if (version < 0x20400) fail('The CodeDirectory predates the executable-segment fields macOS expects.');
  if ((flags & ADHOC) === 0) fail('The signature is not ad hoc.');
  if (hashType !== SHA256 || hashSize !== 32) fail('The CodeDirectory must hash with SHA-256.');
  if (pageLog2 !== PAGE_SIZE_LOG2 && !(machoCpu === CPU.arm64 && pageLog2 === ARM64_PAGE_SIZE_LOG2))
    fail(machoCpu === CPU.arm64 ? 'The CodeDirectory must hash 4 KiB or 16 KiB pages.' : 'The CodeDirectory must hash 4 KiB pages.');
  if (codeLimit !== dataoff) fail('The CodeDirectory must cover every byte before the signature.');
  const pageSize = 1 << pageLog2;
  if (slots !== Math.ceil(codeLimit / pageSize)) fail('The CodeDirectory has the wrong number of page hashes.');
  if (hashOffset < special * hashSize || hashOffset + slots * hashSize > directory.length) fail('CodeDirectory hash slots are out of range.');
  const end = directory.indexOf(0, identOffset);
  if (identOffset >= directory.length || end <= identOffset) fail('The CodeDirectory has no identifier.');
  const identifier = directory.subarray(identOffset, end).toString('utf8');
  // The executable segment the loader maps as code: the whole __TEXT segment, flagged as the main binary.
  if (Number(directory.readBigUInt64BE(64)) !== text.fileoff || Number(directory.readBigUInt64BE(72)) !== text.filesize || (Number(directory.readBigUInt64BE(80)) & 1) !== 1) {
    fail('The CodeDirectory must declare __TEXT as the executable segment of a main binary.');
  }
  const sha = (data: Uint8Array): Buffer => createHash('sha256').update(data).digest();
  for (let slot = 1; slot <= special; slot++) {
    const recorded = directory.subarray(hashOffset - slot * hashSize, hashOffset - (slot - 1) * hashSize);
    const related = entries.get(slot);
    if (!recorded.equals(related ? sha(related) : Buffer.alloc(hashSize))) fail(`The CodeDirectory's hash for special slot ${slot} does not match its blob.`);
  }
  for (const type of entries.keys()) {
    if (type !== SLOT.codeDirectory && type !== SLOT.cms && (type > special || type < 1)) fail(`Unexpected signature blob ${type}.`);
  }
  const cms = entries.get(SLOT.cms);
  if (cms && (cms.readUInt32BE(0) !== MAGIC.cms || cms.length !== 8)) fail('An ad-hoc signature carries no CMS signature.');
  for (let page = 0; page < slots; page++) {
    const start = page * pageSize;
    const recorded = directory.subarray(hashOffset + page * hashSize, hashOffset + (page + 1) * hashSize);
    if (!sha(buffer.subarray(start, Math.min(start + pageSize, codeLimit))).equals(recorded)) fail(`Page ${page} does not match its signed hash.`);
  }
  return { identifier, pages: slots, codeLimit, version };
}
