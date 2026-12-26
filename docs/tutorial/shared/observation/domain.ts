import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session/browser';
import type { ApplicationInputSchema } from '@chronolog/peer-session/browser';
import validationSource from '../helpers/programs/reviewed-observation-validation.source.ts';
import { RETAINED_FEED_IMPORTS } from '../helpers/retained-feed.ts';

export interface ReviewedObservationFix {
  readonly source: 'simulated' | 'location';
  readonly sampledAtMs: number;
  readonly latitude: number;
  readonly longitude: number;
  readonly accuracyM: number;
}

export interface ReviewedObservation {
  readonly text: string;
  readonly streamId: string;
  readonly sequence: number;
  readonly requestId: string | null;
  readonly fix: ReviewedObservationFix;
  readonly author: string;
  readonly operationId: string;
  readonly opId: string;
}

const retainObservationInput = {
  type: 'object',
  properties: {
    text: { type: 'string', minLength: 1, maxLength: 2000 },
    streamId: { type: 'string', minLength: 1, maxLength: 128 },
    sequence: { type: 'integer', minimum: 1 },
    requestId: { anyOf: [{ type: 'null' }, { type: 'string', minLength: 1, maxLength: 128 }] },
    fix: {
      type: 'object',
      properties: {
        source: { type: 'string', enum: ['simulated', 'location'] },
        sampledAtMs: { type: 'integer', minimum: 1 },
        latitude: { type: 'number', minimum: -90, maximum: 90 },
        longitude: { type: 'number', minimum: -180, maximum: 180 },
        accuracyM: { type: 'number', minimum: 0, maximum: 100 },
      },
      required: ['source', 'sampledAtMs', 'latitude', 'longitude', 'accuracyM'],
      additionalProperties: false,
    },
  },
  required: ['text', 'streamId', 'sequence', 'requestId', 'fix'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

const observationsInput = { type: 'null' } as const satisfies ApplicationInputSchema;

// The pinned program owns review validation and retained query behavior.
// Each returned snapshot is labeled by the exact interpreted input cut.
export const definition = defineApplication({
  id: 'reviewed-observations',
  version: '1',
  commands: {
    retainObservation: defineCommand({
      description: 'Retain only a person-reviewed observation, with sample time, source, and stream correlation.',
      input: retainObservationInput,
      topic: 'reviewed-observation',
      command: 'retainObservation',
    }),
  },
  queries: {
    observations: defineQuery<typeof observationsInput, ReviewedObservation[]>({
      description: 'Read retained observations from one coherent view.',
      input: observationsInput,
      topic: 'reviewed-observation',
      query: 'observations',
    }),
  },
});

export const REVIEWED_OBSERVATION_REDUCER_SOURCE = String.raw`
import { appendEvents, collectEvents } from 'tendriller/retained-feed';
${validationSource}
export default {
  reduce(state, tx, ctx) {
    if (tx.payload?.command !== 'retainObservation') return { ok: false, code: 'unknown_command' };
    const input = tx.payload.arguments;
    if (!Program.validRetentionInput(input)) return { ok: false, code: 'INVALID_REVIEWED_OBSERVATION' };
    // Review is recorded; replay neither certifies sensor truth nor consults a clock.
    return appendEvents(state, tx, ctx, [{ topic: 'reviewed-observation', payload: input }]);
  },
  query(state, request) {
    if (request?.query !== 'observations') throw Error('unknown_query');
    return collectEvents(state).map(event => ({ ...event.payload, author: event.author, operationId: event.operationId, opId: event.opId }));
  },
};
`;
export const imports = Object.freeze({ ...RETAINED_FEED_IMPORTS, 'app/reviewed-observation': REVIEWED_OBSERVATION_REDUCER_SOURCE });
export const topics = Object.freeze({ 'reviewed-observation': Object.freeze({ module: 'app/reviewed-observation' }) });
