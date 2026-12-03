import { authorityCommandId } from '@chronolog/peer-session';

/** Remove Home membership and direct grants for the same key; this is not physical-device discovery. Never report pending votes as revocation. */
export async function removeHomeDevice(session, publicKey, removeMembership) {
  const policy = await session.authority.query({kind:'controllers'});
  if (publicKey === session.identity.publicKey) throw Error('ADMISSION_SELF_REMOVAL');
  // Removing membership cannot retire a controller: require an explicit policy review.
  if (policy?.controllers.includes(publicKey)) throw Error('HOME_MANAGER_REMOVAL');
  const view = (await session.query('$authority',null)).value;
  const active=[];
  for(const [generation,row] of Object.entries(view?.grants??{})) {
    if(row.grant.publicKey===publicKey && await session.authority.query({kind:'grant',generation})) active.push(generation);
  }
  if(active.length && !policy?.controllers.includes(session.identity.publicKey)) throw Error('CONTROLLER_REQUIRED');
  for(const generation of active) {
    const command={action:'revoke',epoch:policy.epoch,generation};
    const id=authorityCommandId(session.logId,command);
    const result=await session.authority.endorse({operationId:'home-remove-'+id,command});
    if((await result.operation.materialized()).outcome!=='accepted') throw Error('AUTHORITY_REJECTED');
  }
  const removal=await removeMembership(publicKey);
  const remaining=[];
  for(const generation of active) if(await session.authority.query({kind:'grant',generation})) remaining.push(generation);
  const notes=[removal.note];
  if(remaining.length) notes.push('Removal from connected pages still needs approval from another manager. The requests are listed below.');
  else if(active.length) notes.push('Connected-page permissions tied to this entry will end when those pages next connect.');
  notes.push('Other browser entries are managed in Access to connected pages. Previously downloaded content cannot be recalled.');
  return {...removal, pendingAccess:remaining, note:notes.filter(Boolean).join(' ')};
}
