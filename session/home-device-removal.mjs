import { authorityCommandId } from '@chronolog/peer-session';

/** Retire a Home browser group and remove its Home membership. Quorum votes remain explicit. */
export async function removeHomeDevice(session, publicKey, removeMembership) {
  const policy = await session.authority.query({kind:'controllers'});
  if (publicKey === session.identity.publicKey) throw Error('ADMISSION_SELF_REMOVAL');
  const manager = policy?.controllers.includes(publicKey);
  if (manager && policy.controllers.length <= policy.threshold) throw Error('Add another Home manager before removing this device.');
  if(!policy?.controllers.includes(session.identity.publicKey)) throw Error('CONTROLLER_REQUIRED');
  const command={action:manager ? 'retireController' : 'retireDevice',epoch:policy.epoch,device:publicKey};
  const id=authorityCommandId(session.logId,command);
  const view=(await session.query('$authority',{query:'view',arguments:{}})).value;
  if(!view?.retiredDevices?.[publicKey] && !(view?.votes?.[id]??[]).includes(session.identity.publicKey)) {
    const result=await session.authority.endorse({operationId:'home-remove-'+id,command});
    if((await result.operation.materialized()).outcome!=='accepted')throw Error('AUTHORITY_REJECTED');
  }
  const removal=await removeMembership(publicKey);
  const retired=(await session.query('$authority',{query:'view',arguments:{}})).value?.retiredDevices?.[publicKey]===true;
  const notes=[removal.note,retired
    ? 'This browser group is retired. Connected pages will withdraw its Home-based access when they next connect. Reconnecting requires a new Home browser identity.'
    : 'Group removal still needs approval from another manager. The request is listed in Home.'];
  notes.push('Previously downloaded content cannot be recalled. Separate browser installations and independent page grants are not included.');
  return {...removal, pendingAccess:retired?[]:[id],note:notes.filter(Boolean).join(' ')};
}
