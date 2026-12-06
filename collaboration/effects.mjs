/** Explicit irreversible effects; ordinary collaboration imports do not load this subsystem. */
export * from '@chronolog/peer-session/effects';
export { createEffectDeliverySupervisor as createEffectDispatcher } from '@chronolog/peer-session/effects';
