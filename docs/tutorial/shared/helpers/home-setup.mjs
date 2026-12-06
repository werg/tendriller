import { accessFeedback } from './access-feedback.mjs';
import { authorityCommandId, normalizeAuthorityCommand } from '@chronolog/peer-session';

/** Explicit organization controller selection; OAuth groups do not choose cryptographic controllers. */
export async function configureHomeAuthority(configuration, {document: doc=globalThis.document, fetch: fetcher=globalThis.fetch}={}) {
  const setup=configuration?.homeSetup;
  if (!setup || setup.format !== 'tendriller-home-setup/v1') throw Object.assign(new Error('This Home needs to be set up again. Open Home recovery to create its replacement and reconnect your pages. Your existing pages are not deleted.'), {code:'HOME_NATIVE_ROOT_REQUIRED'});
  if (setup.kind!=='organization') return;
  const base=new URL(configuration.page_url ?? globalThis.location.href);
  if (!base.pathname.endsWith('/')) base.pathname+='/';
  const response=await fetcher(new URL('_tendril/application?bootstrap=1',base),{credentials:'same-origin',cache:'no-store'});
  if (!response.ok) throw new Error('Could not verify organization Home setup.');
  const metadata=await response.json();
  if (metadata.homeSetup?.scope!==setup.scope || metadata.homeSetup?.applicationId!==setup.applicationId) throw new Error('Organization Home setup scope changed.');
  if (metadata.genesis!==null) return;
  const bootEl = doc.getElementById?.('boot');
  const prevBootDisplay = bootEl?.style?.display;
  if (bootEl?.style) bootEl.style.display = 'none';
  try {
    configuration.homeAuthority = await new Promise(resolve => {
      const isTeam = typeof setup.scope === 'string' && setup.scope.startsWith('team:');
      const teamLabel = isTeam ? `@${setup.scope.slice(5)}` : setup.scope;
      const form = doc.createElement('form');
      form.className = 'card ds-card';
      form.setAttribute('aria-label', 'Set up team Home');
      if (form.style) {
        form.style.cssText = 'max-width:36rem;margin:2rem auto;padding:1.5rem;display:grid;gap:.85rem;box-sizing:border-box;overflow-wrap:anywhere';
      }
      const heading = doc.createElement('h2');
      heading.textContent = 'Set up your team Home';
      if (heading.style) heading.style.margin = '0';
      const intro = doc.createElement('p');
      intro.textContent = `You will manage ${isTeam ? teamLabel : 'your organization'} from this device. You can connect another device and invite teammates after setup. Signing in to an account alone does not give it permission to approve access.`;
      if (intro.style) intro.style.margin = '0';
      const custody = doc.createElement('p');
      custody.textContent = 'Managers with access to Home can read pages shared with it. Requiring several approvals protects access changes; it does not require several people to read a page.';
      if (custody.style) custody.style.cssText = 'margin:0;font-size:.86rem;opacity:.8';
      const keysLabel = doc.createElement('label');
      keysLabel.textContent = 'Additional manager device keys (one per line)';
      if (keysLabel.style) keysLabel.style.cssText = 'display:grid;gap:.35rem;font-size:.9rem;font-weight:500';
      const keys = doc.createElement('textarea');
      keys.className = 'ds-input';
      keys.rows = 4;
      keys.maxLength = 16 * 3905;
      keys.placeholder = 'For an existing shared-management setup. This device is already included.';
      if (keys.style) keys.style.cssText = 'width:100%;box-sizing:border-box;font-family:monospace;font-size:.82rem';
      keysLabel.append(keys);
      const thresholdLabel = doc.createElement('label');
      thresholdLabel.textContent = 'Approvals needed for access changes';
      if (thresholdLabel.style) thresholdLabel.style.cssText = 'display:grid;gap:.35rem;font-size:.9rem;font-weight:500';
      const threshold = doc.createElement('input');
      threshold.className = 'ds-input';
      threshold.type = 'number';
      threshold.min = '1';
      threshold.max = '16';
      threshold.required = true;
      threshold.value = '1';
      thresholdLabel.append(threshold);
      const quickSolo = doc.createElement('button');
      quickSolo.type = 'button';
      quickSolo.className = 'ds-btn secondary sm';
      quickSolo.textContent = 'Use only this device for now';
      quickSolo.addEventListener('click', () => {
        keys.value = '';
        threshold.value = '1';
        error.textContent = '';
        submit.focus?.();
      });
      const error = doc.createElement('p');
      error.setAttribute('role', 'alert');
      if (error.style) error.style.cssText = 'margin:0;color:var(--ds-danger,#c62828);font-size:.88rem';
      const submit = doc.createElement('button');
      submit.type = 'submit';
      submit.className = 'ds-btn';
      submit.textContent = 'Create team Home';
      const advanced = doc.createElement('details');
      const summary = doc.createElement('summary'); summary.textContent = 'Require approval from more than one device';
      advanced.append(summary, custody, keysLabel, thresholdLabel, quickSolo);
      form.append(heading, intro, advanced, error, submit);
      form.addEventListener('submit', event => {
        event.preventDefault();
        const controllers = keys.value.split(/\s+/u).filter(Boolean), count = Number(threshold.value);
        if (controllers.some(key => !/^[0-9a-f]{3904}$/u.test(key)) || new Set(controllers).size !== controllers.length || controllers.length >= 16 || !Number.isInteger(count) || count < 1 || count > controllers.length + 1) {
          error.textContent = 'Check the additional device keys. Each device must be listed once, and the number of approvals cannot exceed the number of devices, including this one.';
          return;
        }
        form.remove();
        resolve({ controllers, threshold: count });
      });
      doc.body.append(form);
      submit.focus();
    });
  } finally {
    if (bootEl?.style) bootEl.style.display = prevBootDisplay ?? '';
  }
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
