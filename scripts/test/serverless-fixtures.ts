// Shared fake-session observations for the serverless adapter tests. The fakes
// follow the current Chronolog session: command() resolves with an
// ApplicationOperation-like handle once the intent is durable, and facts are
// observed independently through inspect()/materialized()/finalized().
import type { ServerlessOperationHandle, ServerlessSessionInspection } from '../../contract/serverless-types.mjs';

export interface AcceptedOutcome {
  outcome: 'accepted';
  rejectionCode: null;
  failingStatementIndex: null;
  revision: { digest: string; stateRoot: string; evidence: string };
}

export const inspection = (
  applicationId: string,
  operationId: string,
  extra: Record<string, unknown> = {},
): ServerlessSessionInspection => ({
  applicationId,
  author: 'ab'.repeat(32),
  authorTimestampMs: '1700000000000',
  opId: 'c'.repeat(64),
  operationId,
  stored: true,
  pending: null,
  materialized: null,
  finalized: false,
  excluded: false,
  ...extra,
}) as ServerlessSessionInspection;

export const accepted: AcceptedOutcome = {
  outcome: 'accepted',
  rejectionCode: null,
  failingStatementIndex: null,
  revision: { digest: 'd'.repeat(64), stateRoot: 'e'.repeat(64), evidence: 'f'.repeat(32) },
};

export const handleFor = (
  applicationId: string,
  operationId: string,
  over: Record<string, unknown> = {},
): ServerlessOperationHandle => {
  let done = false;
  return {
    inspect: () => inspection(applicationId, operationId, done ? { materialized: accepted } : {}),
    materialized: async () => { done = true; return accepted; },
    finalized: async () => accepted,
    ...over,
  } as ServerlessOperationHandle;
};
