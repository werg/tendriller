// A minimal thin 64-bit Mach-O executable with a valid ad-hoc code signature, built from the format (not by a signing tool), for tests of
// the signature verifier and of the release checks that run it. `mutate` edits the pieces before they are written.
import { createHash } from 'node:crypto';

const sha = (data: Buffer): Buffer => createHash('sha256').update(data).digest();
const be32 = (value: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(value >>> 0);
  return b;
};
const CPUS = { arm64: 0x0100000c, x64: 0x01000007 } as const;

export interface MachOMutate {
  body?: (body: Buffer) => unknown;
  directory?: (directory: Buffer) => unknown;
}

export interface AdhocMachOOptions {
  cpu?: keyof typeof CPUS;
  text?: string;
  identifier?: string;
  flags?: number;
  version?: number;
  pageLog2?: number;
  mutate?: MachOMutate;
}

export function adhocMachO({
  cpu = 'arm64',
  text = '',
  identifier = 'dev.tendriller.tendril',
  flags = 0x2,
  version = 0x20400,
  pageLog2 = 12,
  mutate = {},
}: AdhocMachOOptions = {}): Buffer {
  const pageSize = 1 << pageLog2;
  const textSize = 16384;
  const linkeditData = 4096;
  const commandBytes = 72 + 72 + 16;
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeUInt32LE(CPUS[cpu], 4);
  header.writeUInt32LE(2, 12);
  header.writeUInt32LE(3, 16);
  header.writeUInt32LE(commandBytes, 20);
  const dataoff = textSize + linkeditData;
  const requirements = Buffer.concat([be32(0xfade0c01), be32(12), be32(0)]);
  const cms = Buffer.concat([be32(0xfade0b01), be32(8)]);
  const pages = Math.ceil(dataoff / pageSize);
  const special = 2;
  const ident = Buffer.from(identifier + '\0');
  const hashOffset = 88 + ident.length + special * 32;
  const directoryLength = hashOffset + pages * 32;
  const body = Buffer.alloc(dataoff);
  body.write(text, 4096);
  const segment = (name: string, fileoff: number, filesize: number): Buffer => {
    const b = Buffer.alloc(72);
    b.writeUInt32LE(0x19, 0);
    b.writeUInt32LE(72, 4);
    b.write(name, 8);
    b.writeBigUInt64LE(BigInt(0x100000000 + fileoff), 24);
    b.writeBigUInt64LE(BigInt(filesize), 32);
    b.writeBigUInt64LE(BigInt(fileoff), 40);
    b.writeBigUInt64LE(BigInt(filesize), 48);
    return b;
  };
  const signatureCommand = Buffer.alloc(16);
  signatureCommand.writeUInt32LE(0x1d, 0);
  signatureCommand.writeUInt32LE(16, 4);
  const superLength = 12 + 3 * 8 + directoryLength + requirements.length + cms.length;
  const datasize = Math.ceil(superLength / 16) * 16 + 32;
  signatureCommand.writeUInt32LE(dataoff, 8);
  signatureCommand.writeUInt32LE(datasize, 12);
  const commands = Buffer.concat([
    segment('__TEXT', 0, textSize),
    segment('__LINKEDIT', textSize, linkeditData + datasize),
    signatureCommand,
  ]);
  header.copy(body, 0);
  commands.copy(body, 32);
  mutate.body?.(body);
  const directory = Buffer.alloc(directoryLength);
  directory.writeUInt32BE(0xfade0c02, 0);
  directory.writeUInt32BE(directoryLength, 4);
  directory.writeUInt32BE(version, 8);
  directory.writeUInt32BE(flags, 12);
  directory.writeUInt32BE(hashOffset, 16);
  directory.writeUInt32BE(88, 20);
  directory.writeUInt32BE(special, 24);
  directory.writeUInt32BE(pages, 28);
  directory.writeUInt32BE(dataoff, 32);
  directory[36] = 32;
  directory[37] = 2;
  directory[39] = pageLog2;
  directory.writeBigUInt64BE(BigInt(0), 56);
  directory.writeBigUInt64BE(BigInt(0), 64);
  directory.writeBigUInt64BE(BigInt(textSize), 72);
  directory.writeBigUInt64BE(1n, 80);
  ident.copy(directory, 88);
  sha(requirements).copy(directory, hashOffset - 2 * 32);   // special slot 2; slot 1 (Info.plist) stays zero
  for (let page = 0; page < pages; page++) {
    sha(body.subarray(page * pageSize, Math.min((page + 1) * pageSize, dataoff))).copy(directory, hashOffset + page * 32);
  }
  mutate.directory?.(directory);
  const first = 12 + 3 * 8;
  const index = Buffer.concat([
    be32(0), be32(first),
    be32(2), be32(first + directory.length),
    be32(0x10000), be32(first + directory.length + requirements.length),
  ]);
  const superBlob = Buffer.concat([be32(0xfade0cc0), be32(superLength), be32(3), index, directory, requirements, cms]);
  const signature = Buffer.concat([superBlob, Buffer.alloc(datasize - superBlob.length)]);
  return Buffer.concat([body, signature]);
}
