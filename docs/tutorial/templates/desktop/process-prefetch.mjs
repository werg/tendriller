// Both generations of the generic CAS API queue explicit work at idle.
// Only the descriptor API distinguishes explicit from speculative programs.
function reference(value) {
  const hash = typeof value === 'string' && /^(?:cas:sha256-)?([0-9a-f]{64})$/u.exec(value)?.[1];
  return hash ? 'cas:sha256-' + hash : null;
}

export function queueProcessPrefetch(app, { descriptorRef, checkpointRoot, ramRoot, priority } = {}) {
  const descriptor = reference(descriptorRef);
  const refs = new Set([descriptor, reference(checkpointRoot), reference(ramRoot)]);
  refs.delete(null);
  const queued = refs.size;
  if (descriptor && typeof app.prefetchWasiDescriptor === 'function') {
    app.prefetchWasiDescriptor({ descriptorRef: descriptor, priority: priority === 'idle' ? 'idle' : 'explicit' });
    refs.delete(descriptor);
  }
  if (refs.size) app.prefetch([...refs], { priority: 'idle' });
  return { queued };
}
