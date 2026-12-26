// A write to a compute topic and a consuming update share a single intent.
// Applications supply the request constructor and command admission policy.
// Only the descriptor in the signed binding can authorize a program.

import type { LogApplicationSession } from '@chronolog/peer-session';
import type { SettledWrite } from '@chronolog/wasm-os/operation';

/**
 * The reducer source of a compute topic: `prepare` is JavaScript source declaring
 * `prepare(tx, ctx)`.
 */
export function derivedCommandSource(prepare: string): string {
  return `
import { derive } from 'chronolog:derive';
import { open } from 'chronolog:pages';
import { sha256 } from 'chronolog:crypto';
${prepare}
export default {
  reduce(state,tx,ctx) {
    const job=prepare(tx,ctx);
    if(job.code) return {ok:false,code:job.code};
    const out=derive({fn:job.descriptor,inputs:job.inputs,context:null});
    // The runner may word an unexpected failure with the engine's own message, which differs
    // between browsers: only a runner code (one lowercase word) is recorded.
    if(out.rejected) return {ok:false,code:/^wasi:[a-z][a-z0-9_]{0,63}$/.test(out.rejected)?out.rejected:'wasi:quantum_failed'};
    if(out.exitCode!==0 || out.commands?.length || Object.keys(out.writes||{}).length ||
       typeof out.stdout!=='string' || out.stdout.length!==4*Math.ceil(job.size/3) ||
       !Number.isSafeInteger(out.usage?.wasmOps) || out.usage.wasmOps<1)
      return {ok:false,code:'run:invalid_output'};
    const file=open();
    try {
      file.write(0,{base64:out.stdout});
      if(file.size()!==job.size || file.readBase64(0,job.size)!==out.stdout)
        return {ok:false,code:'run:invalid_length'};
      const receipt={intent:tx.factId ?? tx.opId,author:tx.author,descriptor:job.descriptor,
        inputDigest:sha256(job.inputs.stdinBase64),usage:out.usage,
        digest:sha256(file.read(0,job.size)),root:file.commit(),size:job.size};
      if (job.expectedDigest != null && job.expectedDigest !== receipt.digest)
        return {ok:false,code:'run:probe_mismatch'};
      return {ok:true,state:{receipt,metadata:job.metadata}};
    } finally { file.close(); }
  },
  query(state){return state;}
};
`;
}

export interface DerivedUpdate {
  topic: string;
  command: string;
  args?: unknown;
}

export interface DerivedCommandIntent {
  domain: string;
  operationId: string;
  compute: DerivedUpdate;
  consume: DerivedUpdate;
}

/**
 * Submit `compute` and `consume` as one attested intent; throws unless both were accepted.
 */
export async function submitDerivedCommand(
  session: LogApplicationSession,
  { domain, operationId, compute, consume }: DerivedCommandIntent,
): Promise<SettledWrite> {
  const updates = [compute, consume].map(({ topic, command, args }) => ({
    topic,
    command,
    input: { command, arguments: args },
  }));
  // `domain` is not part of `LogSubmission`'s type; a variable passes it as before
  const submission = { domain, operationId, attest: true, updates };
  const op = await session.submit(submission);
  const result = await op.materialized() as SettledWrite;
  if (result.outcome !== 'accepted' || result.conflictRecorded) {
    throw Object.assign(Error(result.rejectionCode || 'Derivation refused.'), {
      refusal: result.outcome === 'rejected' ? result.rejectionCode : null,
    });
  }
  return result;
}
