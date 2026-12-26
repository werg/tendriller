import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyAdhocMachoSignature } from '../macho-signature.ts';
import { adhocMachO } from './helpers/macho.ts';
import type { Thrown } from './helpers/present.ts';

const invalid = (
  bytes: Uint8Array,
  pattern: RegExp,
  options: Parameters<typeof verifyAdhocMachoSignature>[1] = {},
) => assert.throws(
  () => verifyAdhocMachoSignature(bytes, options),
  (error: Thrown) => error.code === 'macho_signature_invalid' && pattern.test(error.message),
);

test('a valid ad-hoc Mach-O signature verifies: every 4 KiB page, the special slots, the executable segment', () => {
  for (const cpu of ['arm64', 'x64'] as const) {
    const facts = verifyAdhocMachoSignature(adhocMachO({ cpu, text: 'NODE_SEA_FUSE' }), { cpu });
    assert.equal(facts.identifier, 'dev.tendriller.tendril'); assert.equal(facts.pages, 5);
  }
});

test('a changed byte in any covered page, or a signature for another CPU, is refused', () => {
  const valid = adhocMachO({ text: 'x' });
  for (const offset of [0, 5000, 16000, 20000]) { const copy = Buffer.from(valid); copy[offset] ^= 1; invalid(copy, /does not match its signed hash|Malformed|Not a thin/); }
  invalid(valid, /not built for x64/, { cpu: 'x64' });
  invalid(valid.subarray(0, valid.length - 16), /fill the end|Truncated|Malformed|out-of-range|Out-of-range/i);
  invalid(Buffer.from('not a macho at all, just some text bytes that are long enough'), /Not a thin/);
});

test('a signature that is not ad hoc, is of an old CodeDirectory version, or whose special-slot hash is wrong is refused', () => {
  invalid(adhocMachO({ flags: 0 }), /not ad hoc/);
  invalid(adhocMachO({ version: 0x20100 }), /predates/);
  invalid(adhocMachO({ mutate: { directory: directory => { directory[37] = 1; } } }), /SHA-256/);
  invalid(adhocMachO({ mutate: { directory: directory => { directory[39] = 13; } } }), /4 KiB pages/);
  // hashOffset - 2 * 32 is the requirements slot: corrupt it.
  invalid(adhocMachO({ mutate: { directory: directory => { const hashOffset = directory.readUInt32BE(16); directory[hashOffset - 64] ^= 1; } } }), /special slot 2/);
  invalid(adhocMachO({ mutate: { directory: directory => { directory.writeBigUInt64BE(0n, 80); } } }), /executable segment/);
  invalid(adhocMachO({ mutate: { directory: directory => { directory.writeUInt32BE(directory.readUInt32BE(32) - 4096, 32); } } }), /every byte before the signature/);
});

test('a Mach-O whose signature load command is gone (what the SEA injection leaves) is refused', () => {
  const copy = Buffer.from(adhocMachO()); copy.writeUInt32LE(0x1b, 32 + 72 + 72);   // a different command id where LC_CODE_SIGNATURE was
  invalid(copy, /exactly one code signature/);
});
