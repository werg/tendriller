import assert from 'node:assert/strict';

export async function authorizeHomeDevice(home, {target,publicKey,wrapKey}) {
  const {epoch}=await home.authority.query({kind:'controllers'});
  const nonce=Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('hex');
  const issued=await home.authority.endorse({operationId:'test-home-'+nonce,command:{action:'issue',epoch,
    grant:{nonce,publicKey,wrapKey,capabilities:['member'],audiences:'any',outbox:[]}}});
  assert.equal((await issued.operation.materialized()).outcome,'accepted');
  const result={source:home.logId,generation:issued.id};
  return {...result,packet:await exportHomeGrant(home,{...result,target,publicKey,wrapKey})};
}

export function exportHomeGrant(home,{generation,target,publicKey,wrapKey}) {
  return home.authority.export({kind:'authorized',generation,publicKey,wrapKey,target,capability:'member'});
}

export async function revokeHomeDevice(home,generation) {
  const {epoch}=await home.authority.query({kind:'controllers'});
  const revoked=await home.authority.endorse({operationId:'test-revoke-'+generation,command:{action:'revoke',epoch,generation}});
  assert.equal((await revoked.operation.materialized()).outcome,'accepted');
}
