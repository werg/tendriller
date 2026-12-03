// The former guest verifies Ed25519/X25519 history and cannot certify the current
// ML-DSA-65/X-Wing registry. Do not generate fixtures that imply it is supported.
throw Object.assign(new Error('DEVICE_PROOF_PROFILE_UNSUPPORTED: qualify a new ML-DSA-65 device-registry guest before generating private proof fixtures; use full replay for current sharing'), {
  code: 'DEVICE_PROOF_PROFILE_UNSUPPORTED',
});
