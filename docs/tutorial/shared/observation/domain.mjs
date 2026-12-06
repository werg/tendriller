import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session/browser';
import validationSource from '../helpers/programs/reviewed-observation-validation.source.mjs';
import { RETAINED_FEED_IMPORTS } from '../helpers/retained-feed.mjs';

// The pinned program owns review validation and retained query behavior.
// Each returned snapshot is labeled by the exact interpreted input cut.
export const definition = defineApplication({ id: 'reviewed-observations', version: '1', commands: {
  retainObservation: defineCommand({
    description: 'Retain only a person-reviewed observation, with sample time, source, and stream correlation.',
    input: { type: 'object', properties: {
      text: { type: 'string', minLength: 1, maxLength: 2000 },
      streamId: { type: 'string', minLength: 1, maxLength: 128 }, sequence: { type: 'integer', minimum: 1 },
      requestId: { anyOf: [{ type: 'null' }, { type: 'string', minLength: 1, maxLength: 128 }] },
      fix: { type: 'object', properties: {
        source: { type: 'string', enum: ['simulated', 'location'] }, sampledAtMs: { type: 'integer', minimum: 1 },
        latitude: { type: 'number', minimum: -90, maximum: 90 }, longitude: { type: 'number', minimum: -180, maximum: 180 },
        accuracyM: { type: 'number', minimum: 0, maximum: 100 },
      }, required: ['source', 'sampledAtMs', 'latitude', 'longitude', 'accuracyM'], additionalProperties: false },
    }, required: ['text', 'streamId', 'sequence', 'requestId', 'fix'], additionalProperties: false },
    topic: 'reviewed-observation', command: 'retainObservation',
  }),
}, queries: {
  observations: defineQuery({ description: 'Read retained observations from one coherent view.', input: { type: 'null' },
    topic: 'reviewed-observation', query: 'observations',
  }),
} });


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
