import { accessFeedback } from './access-feedback.mjs';
import { authorityCommandId, normalizeAuthorityCommand } from '@chronolog/peer-session';

/**
 * A Home page carries its reservation (`configuration.homeSetup`, `tendriller-home-setup/v1`).
 * Home governance is the page log's: roles, admission mode and approval scope, set on the log
 * after its first owner device opened it (no controller or threshold choice at setup).
 */
export function requireHomeSetup(configuration) {
  const setup=configuration?.homeSetup;
  if (!setup || setup.format !== 'tendriller-home-setup/v1') throw Object.assign(new Error('This Home needs to be set up again. Open Home recovery to create its replacement and reconnect your pages. Your existing pages are not deleted.'), {code:'HOME_NATIVE_ROOT_REQUIRED'});
  return setup;
}

let deviceApprovalOpen=false;
/** A linked origin may request access; only an explicit controller decision can
 * create device authority. This approval grants access to the named target only. */
export async function approveHomeDevice(session, request, {document:doc=globalThis.document}={}) {
  if(deviceApprovalOpen)throw new Error('Review the pending device request in Home first.');
  const {origin,logId,publicKey,wrapKey,nonce}=request;
  if(!/^[0-9a-f]{64}$/u.test(logId??'') || !/^[0-9a-f]{3904}$/u.test(publicKey??'') ||
     !/^[0-9a-f]{2368}$/u.test(wrapKey??'') || !/^[0-9a-f]{32}$/u.test(nonce??'') || new URL(origin).origin!==origin)
    throw new Error('Invalid device authorization request.');
  deviceApprovalOpen=true;
  let dialog;
  try {
    const policy=await session.authority.query({kind:'controllers'});
    const local=(await session.extensions.call('admission.state',[])).publicKey;
    const manager = policy?.controllers?.includes(local);
    const parent = manager ? null : (await session.authority.query({kind:'devices',publicKey:local,target:session.logId})).find(g=>g.capabilities.includes('link-device'));
    if (!manager && !parent) throw Error('Recover this Home browser or ask a Home manager to approve the page.');
    let command, generation;
    dialog = doc.createElement('dialog');
    dialog.setAttribute('aria-label', 'Allow this browser to open the page?');
    dialog.style.cssText = 'max-width:34rem;width:calc(100% - 2rem);box-sizing:border-box;background:var(--ds-surface,#fff);color:var(--ds-ink,#111);border:1px solid var(--ds-line,#d4d4d8);border-radius:16px;padding:1.35rem;box-shadow:0 20px 56px rgba(0,0,0,.22);overflow-wrap:anywhere';
    const heading = doc.createElement('h2');
    heading.textContent = 'Allow this browser to open the page?';
    heading.style.margin = '0 0 .5rem';
    const explanation = doc.createElement('p');
    explanation.textContent = `${origin} requests authorization for this browser. Approve only a request you just started. It can use the access this page grants to Home members; this approval does not grant access to other pages.`;
    explanation.style.margin = '0 0 .6rem';
    const target = doc.createElement('p');
    target.textContent = `Page reference: ${logId.slice(0, 12)}…${logId.slice(-6)}`;
    target.title = logId;
    target.style.cssText = 'margin:0 0 .75rem;font-size:.84rem;opacity:.75;font-family:monospace';
    const details = doc.createElement('details'), summary = doc.createElement('summary');
    summary.textContent = 'Technical details';
    summary.style.cssText = 'cursor:pointer;font-size:.88rem;margin-bottom:.35rem';
    const proposal = doc.createElement('textarea');
    proposal.readOnly = true; proposal.rows = 8; proposal.style.cssText = 'width:100%;box-sizing:border-box;font-family:monospace;font-size:.78rem';
    proposal.setAttribute('aria-label', 'Exact device authorization proposal');

    details.append(summary, proposal);
    const groupLabel=doc.createElement('label'), group=doc.createElement('input');
    group.type='checkbox';group.checked=true;group.disabled=!manager;
    groupLabel.append(group,doc.createTextNode(' Group this page with this Home browser'));
    const groupHint=doc.createElement('p');groupHint.textContent='Keep this selected when you opened this page on this device. If you are approving another device, leave it separate. Grouped page entries can be removed together. The association is recorded in Home’s public authorization history.';
    groupHint.style.cssText='font-size:.86rem;margin:.5rem 0';
    const refreshCommand=()=>{
      command=normalizeAuthorityCommand(parent ? {action:'linkDevice',epoch:policy.epoch,parent:parent.generation,target:logId,publicKey,wrapKey}
        : {action:'issue',epoch:policy.epoch,grant:{nonce,publicKey,wrapKey,...(group.checked?{device:local}:{}),capabilities:['member'],audiences:[logId],outbox:[]}});
      generation=authorityCommandId(session.logId,command);
      proposal.value=JSON.stringify({source:session.logId,command},null,2);
    };
    group.addEventListener('change',refreshCommand);refreshCommand();
    const status = doc.createElement('p'); status.setAttribute('role', 'status'); status.style.cssText = 'margin:.65rem 0;font-size:.88rem';
    const actions = doc.createElement('div');
    actions.style.cssText = 'display:flex;gap:.55rem;flex-wrap:wrap;justify-content:flex-end;margin-top:.85rem';
    const reject = doc.createElement('button'); reject.type = 'button'; reject.className = 'ds-btn secondary'; reject.textContent = 'Decline';
    const approve = doc.createElement('button'); approve.type = 'button'; approve.className = 'ds-btn'; approve.textContent = 'Approve for this page';
    actions.append(reject, approve);
    details.append(target);
    dialog.append(heading, explanation, groupLabel, groupHint, details, status, actions);
    doc.body.append(dialog); dialog.showModal();
    return await new Promise((resolve,rejectPromise)=>{
      let settled=false,stop;
      const finish=(error,generation)=>{if(settled)return;settled=true;stop?.();session.signal?.removeEventListener('abort',cancel);error?rejectPromise(error):resolve(generation);};
      const cancel=()=>finish(new Error('Device authorization was not approved.'));
      reject.addEventListener('click',cancel);dialog.addEventListener('cancel',event=>{event.preventDefault();cancel();});
      session.signal?.addEventListener('abort',cancel,{once:true});
      approve.addEventListener('click',async()=>{
        approve.disabled=true;group.disabled=true;
        try {
          if(group.checked&&(await session.query?.('$authority',{query:'view',arguments:{}}))?.value?.retiredDevices?.[local])throw Error('DEVICE_GROUP_RETIRED');
          const issued=await session.authority.endorse({operationId:'home-device-'+generation,command});
          if((await issued.operation.materialized()).outcome!=='accepted')throw new Error('Controller endorsement was rejected.');
          proposal.value=JSON.stringify({source:session.logId,generation:issued.id,command},null,2);
          const update=async()=>{
            if(settled)return;
            if(group.checked&&(await session.query?.('$authority',{query:'view',arguments:{}}))?.value?.retiredDevices?.[local]){finish(new Error('DEVICE_GROUP_RETIRED'));return;}
            if(await session.authority.query({kind:'authorized',generation:issued.id,publicKey,wrapKey,target:logId,capability:'member'})===true){finish(null,issued.id);return;}
            status.textContent=`Your approval is saved. This Home needs ${policy.threshold} approvals. Ask another manager to open Devices & access in Home and review this request. Access will open here automatically when approved.`;
            reject.textContent='Close for now';
          };
          stop=session.onChange(()=>{void update().catch(error=>{status.textContent=accessFeedback(error);});});
          await update();
        } catch(error) {status.textContent=accessFeedback(error);approve.disabled=false;}
      });
    });
  } finally {dialog?.remove();deviceApprovalOpen=false;}
}
