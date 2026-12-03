import { describe, expect, it } from 'vitest';
import {
  bytesToHex, createWrapKeyPair, mldsa65PublicKeyFromSeedSync as signingPublicKey,
} from '@chronolog/peer-session';
import { sealKeyEnvelope } from '../../contract/key-envelope.mjs';
import {
  generateWrapKeyPair, sealHostedKeys, unsealHostedKeys, sealTokenWrapKey, unsealTokenWrapKey,
  type HostedKeyMaterial,
} from '../src/mcp-crypto';
import { sealMlKemPayload, unsealMlKemPayload } from '../src/oauth-outbound/crypto';

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const context = 'page-post-quantum:application-post-quantum:grant-post-quantum';

describe('hosted keys and agent handoffs use mandatory post-quantum envelopes in workerd', () => {
  it('opens the exact ML-DSA-65 seed/public pair and rejects another grant, recipient or tampered frame', async () => {
    const recipient = await generateWrapKeyPair(), other = await generateWrapKeyPair();
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const material = { signingSeedHex: bytesToHex(seed), signingPublicKey: bytesToHex(signingPublicKey(seed)) };
    const sealed = await sealHostedKeys(recipient.publicKeyHex, material, context);
    try {
      expect(recipient.publicKeyHex).toHaveLength(2368);
      expect(recipient.privateKeyBytes).toHaveLength(64);
      expect(material.signingPublicKey).toHaveLength(3904);
      expect(await unsealHostedKeys(recipient.privateKeyBytes, recipient.publicKeyHex, sealed, context)).toEqual(material);
      await expect(unsealHostedKeys(recipient.privateKeyBytes, recipient.publicKeyHex, sealed, context + ':wrong')).rejects.toMatchObject({ code: 'mcp_key_unwrap_failed' });
      await expect(unsealHostedKeys(other.privateKeyBytes, other.publicKeyHex, sealed, context)).rejects.toMatchObject({ code: 'mcp_key_unwrap_failed' });
      const envelope = JSON.parse(new TextDecoder().decode(sealed));
      for (const field of ['enc', 'ct']) {
        const value = envelope[field];
        const tampered = { ...envelope, [field]: (value[0] === 'a' ? 'b' : 'a') + value.slice(1) };
        await expect(unsealHostedKeys(recipient.privateKeyBytes, recipient.publicKeyHex, encode(tampered), context)).rejects.toMatchObject({ code: 'mcp_key_unwrap_failed' });
      }
      const wrongPurpose = await sealKeyEnvelope(recipient.publicKeyHex, material, 'tendriller-agent-oauth/v1', context);
      await expect(unsealHostedKeys(recipient.privateKeyBytes, recipient.publicKeyHex, encode(wrongPurpose), context)).rejects.toMatchObject({ code: 'mcp_key_unwrap_failed' });
    } finally { seed.fill(0); recipient.privateKeyBytes.fill(0); other.privateKeyBytes.fill(0); }
  });

  it('refuses correctly encrypted hosted material with an invalid, extra or mismatched signing field', async () => {
    const recipient = await generateWrapKeyPair(), seed = crypto.getRandomValues(new Uint8Array(32));
    const material = { signingSeedHex: bytesToHex(seed), signingPublicKey: bytesToHex(signingPublicKey(seed)) };
    try {
      for (const changed of [
        { ...material, signingSeedHex: '00'.repeat(48) },
        { ...material, signingPublicKey: 'aa'.repeat(32) },
        { ...material, signingPublicKey: bytesToHex(signingPublicKey(new Uint8Array(32))) },
        { ...material, epochKeys: { '0': '00'.repeat(32) } },
      ]) {
        await expect(sealHostedKeys(recipient.publicKeyHex, changed as HostedKeyMaterial, context)).rejects.toMatchObject({ code: 'invalid_wrapped_keys' });
        const sealed = await sealKeyEnvelope(recipient.publicKeyHex, changed, 'tendriller-mcp-keys/v1', context);
        await expect(unsealHostedKeys(recipient.privateKeyBytes, recipient.publicKeyHex, encode(sealed), context)).rejects.toMatchObject({ code: 'invalid_wrapped_keys' });
      }
    } finally { seed.fill(0); recipient.privateKeyBytes.fill(0); }
  });

  it('binds outbound OAuth handoffs and token-wrapped ML-KEM-768 seeds to their independent contexts', async () => {
    const recipient = await createWrapKeyPair(), copy = recipient.privateKey.slice();
    try {
      const payload = { access_token: 'fixture-access', refresh_token: 'fixture-refresh' };
      const sealed = await sealMlKemPayload(recipient.publicKey, payload, context);
      expect(await unsealMlKemPayload(recipient.privateKey, recipient.publicKey, sealed, context)).toEqual(payload);
      await expect(unsealMlKemPayload(recipient.privateKey, recipient.publicKey, sealed, context + ':wrong')).rejects.toBeDefined();
      await expect(sealTokenWrapKey('fixture JOSE secret material', context, new Uint8Array(32))).rejects.toThrow('Expected 64-byte ML-KEM-768 seed');
      const tokenEnvelope = await sealTokenWrapKey('fixture JOSE secret material', context, recipient.privateKey);
      const opened = await unsealTokenWrapKey('fixture JOSE secret material', context, tokenEnvelope);
      expect(opened).toEqual(copy);
      opened.fill(0);
      await expect(unsealTokenWrapKey('fixture JOSE secret material', context + ':wrong', tokenEnvelope)).rejects.toMatchObject({ code: 'invalid_token' });
      await expect(unsealTokenWrapKey('another JOSE secret', context, tokenEnvelope)).rejects.toMatchObject({ code: 'invalid_token' });
      expect(recipient.privateKey).toEqual(copy);
    } finally { recipient.privateKey.fill(0); copy.fill(0); }
  });
});
