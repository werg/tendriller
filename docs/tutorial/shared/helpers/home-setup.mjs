import { authorityCommandId, normalizeAuthorityCommand } from '@chronolog/peer-session';

/** Explicit organization controller selection; OAuth groups do not choose cryptographic controllers. */
export async function configureHomeAuthority(configuration, {document: doc=globalThis.document, fetch: fetcher=globalThis.fetch}={}) {
  const setup=configuration?.homeSetup;
  if (!setup || setup.format !== 'tendriller-home-setup/v1') throw Object.assign(new Error('This Home predates owner-controlled authority. Create a new Home from Home recovery, then explicitly relink its targets; its existing immutable root cannot be upgraded in place.'), {code:'HOME_NATIVE_ROOT_REQUIRED'});
  if (setup.kind!=='organization') return;
  const base=new URL(configuration.page_url ?? globalThis.location.href);
  if (!base.pathname.endsWith('/')) base.pathname+='/';
  const response=await fetcher(new URL('_tendril/application?bootstrap=1',base),{credentials:'same-origin',cache:'no-store'});
  if (!response.ok) throw new Error('Could not verify organization Home setup.');
  const metadata=await response.json();
  if (metadata.homeSetup?.scope!==setup.scope || metadata.homeSetup?.applicationId!==setup.applicationId) throw new Error('Organization Home setup scope changed.');
  if (metadata.genesis!==null) return;
  configuration.homeAuthority=await new Promise(resolve=>{
    const form=doc.createElement('form');form.className='card';form.setAttribute('aria-label','Organization Home controller setup');
    const heading=doc.createElement('h2');heading.textContent='Choose your organization’s controllers';
    const explanation=doc.createElement('p');explanation.textContent='Controllers govern device authority. This browser is included as one controller. Add the public signing keys of any other controllers and choose how many signatures changes require. Organization sign-in alone never grants controller authority.';
    const custody=doc.createElement('p');custody.textContent='Home administrators, excluding agents, hold the access-group key and can decrypt keys shared by connected pages. This is separate from controller voting: requiring several signatures does not make decryption require several administrators. Organization writers and readers do not receive that key automatically.';
    const keysLabel=doc.createElement('label');keysLabel.textContent='Other controller public signing keys (one per line; this browser is included automatically)';
    const keys=doc.createElement('textarea');keys.rows=5;keys.maxLength=16*3905;keysLabel.append(keys);
    const thresholdLabel=doc.createElement('label');thresholdLabel.textContent='Required signatures (choose 1 explicitly for this browser alone)';
    const threshold=doc.createElement('input');threshold.type='number';threshold.min='1';threshold.max='16';threshold.required=true;thresholdLabel.append(threshold);
    const error=doc.createElement('p');error.setAttribute('role','alert');
    const submit=doc.createElement('button');submit.type='submit';submit.className='ds-btn';submit.textContent='Create organization Home';
    form.append(heading,explanation,custody,keysLabel,thresholdLabel,error,submit);
    form.addEventListener('submit',event=>{
      event.preventDefault();
      const controllers=keys.value.split(/\s+/u).filter(Boolean), count=Number(threshold.value);
      if (controllers.some(key=>!/^[0-9a-f]{3904}$/u.test(key)) || new Set(controllers).size!==controllers.length || controllers.length>=16 || !Number.isInteger(count) || count<1 || count>controllers.length+1) {
        error.textContent='Use distinct full ML-DSA-65 public keys and a signature count between one and the number of controllers.';return;
      }
      form.remove();resolve({controllers,threshold:count});
    });
    doc.body.append(form);threshold.focus();
  });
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
    if(!policy?.controllers?.includes(local))throw new Error('Open Home on a controller device to approve this browser.');
    const command=normalizeAuthorityCommand({action:'issue',epoch:policy.epoch,grant:{nonce,publicKey,wrapKey,capabilities:['member'],audiences:[logId],outbox:[]}});
    const generation=authorityCommandId(session.logId,command);
    dialog=doc.createElement('dialog');dialog.setAttribute('aria-label','Authorize a device through Home');
    dialog.style.cssText='max-width:34rem;width:calc(100% - 2rem);box-sizing:border-box;border:1px solid #888;border-radius:12px;padding:1.25rem;overflow-wrap:anywhere';
    const heading=doc.createElement('h2');heading.textContent='Authorize this browser?';
    const explanation=doc.createElement('p');explanation.textContent=`${origin} requests authorization for this browser. Approve only a request you just started. It can use the access this page grants to Home members; this approval does not grant access to other pages.`;
    const target=doc.createElement('p');target.textContent=`Target Chronolog: ${logId}`;
    const details=doc.createElement('details'),summary=doc.createElement('summary');summary.textContent='Review exact public keys and controller proposal';
    const proposal=doc.createElement('textarea');proposal.readOnly=true;proposal.rows=8;proposal.style.width='100%';proposal.setAttribute('aria-label','Exact device authorization proposal');
    proposal.value=JSON.stringify({source:session.logId,command},null,2);details.append(summary,proposal);
    const status=doc.createElement('p');status.setAttribute('role','status');
    const reject=doc.createElement('button');reject.type='button';reject.textContent='Decline';
    const approve=doc.createElement('button');approve.type='button';approve.textContent='Approve for this page';
    dialog.append(heading,explanation,target,details,status,reject,approve);doc.body.append(dialog);dialog.showModal();
    return await new Promise((resolve,rejectPromise)=>{
      let settled=false,stop;
      const finish=(error,generation)=>{if(settled)return;settled=true;stop?.();session.signal?.removeEventListener('abort',cancel);error?rejectPromise(error):resolve(generation);};
      const cancel=()=>finish(new Error('Device authorization was not approved.'));
      reject.addEventListener('click',cancel);dialog.addEventListener('cancel',event=>{event.preventDefault();cancel();});
      session.signal?.addEventListener('abort',cancel,{once:true});
      approve.addEventListener('click',async()=>{
        approve.disabled=true;
        try {
          const issued=await session.authority.endorse({operationId:'home-device-'+generation,command});
          if((await issued.operation.materialized()).outcome!=='accepted')throw new Error('Controller endorsement was rejected.');
          proposal.value=JSON.stringify({source:session.logId,generation:issued.id,command},null,2);
          const update=async()=>{
            if(settled)return;
            if(await session.authority.query({kind:'authorized',generation:issued.id,publicKey,wrapKey,target:logId,capability:'member'})===true){finish(null,issued.id);return;}
            status.textContent=`Your endorsement is recorded. This Home requires ${policy.threshold} controller signatures. Share the exact proposal with the other controllers; access remains pending.`;
            details.open=true;reject.textContent='Close pending request';
          };
          stop=session.onChange(()=>{void update().catch(error=>{status.textContent=error.message;});});
          await update();
        } catch(error) {status.textContent=error.message;approve.disabled=false;}
      });
    });
  } finally {dialog?.remove();deviceApprovalOpen=false;}
}
