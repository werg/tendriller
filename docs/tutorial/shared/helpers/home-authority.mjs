import { collectDeviceGroups } from './device-groups.mjs';
import { authorityCommandId, normalizeAuthorityCommand } from '@chronolog/peer-session';

/** Parse the exact native command; a pasted proposal never selects another root. */
export function homeAuthorityProposal(source, raw) {
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!value || value.source !== source) throw Object.assign(new Error('This request belongs to a different Home. Ask for a request for this Home.'),{code:'HOME_AUTHORITY_SOURCE_MISMATCH'});
  if (Object.keys(value).some(key => !['source', 'generation', 'command'].includes(key))) throw Object.assign(new Error('This approval request has an unsupported format. Ask for a new copy.'),{code:'HOME_AUTHORITY_FORMAT_INVALID'});
  const command = normalizeAuthorityCommand(value.command);
  const generation = authorityCommandId(source, command);
  if (value.generation !== undefined && value.generation !== generation) throw Object.assign(new Error('This approval request changed after it was prepared. Ask for a new copy.'),{code:'HOME_AUTHORITY_COMMAND_MISMATCH'});
  return { source, generation, command };
}

/** One review path for ordinary actions and advanced imported requests. */
export async function mountHomeAuthority(session, configuration, {document:doc=globalThis.document, initialProposal, root, pageName}={}) {
  const { accessFeedback } = await import('./access-feedback.mjs');
  const el=(tag,text)=>{const n=doc.createElement(tag);if(text)n.textContent=text;if(['p','h2','h3'].includes(tag))n.style.margin='0';return n;};
  const button=(text,action)=>{const n=el('button',text);n.type='button';n.className='ds-btn secondary sm';n.addEventListener('click',action);return n;};
  const section=el('section');section.className='card ds-card';section.setAttribute('aria-label','Connected page access');
  section.style.cssText='max-width:100%;overflow-wrap:anywhere;box-sizing:border-box;display:grid;gap:.75rem';
  const status=el('p');status.setAttribute('role','status');
  const feedback=el('p');feedback.setAttribute('role','alert');
  const grants=el('ul'),pending=el('ul');
  for(const list of [grants,pending])list.style.cssText='list-style:none;padding:0;margin:0;display:grid;gap:.5rem';
  const reviewBox=el('section');reviewBox.hidden=true;reviewBox.setAttribute('aria-label','Review access change');
  const description=el('p');
  const technical=el('details');technical.append(el('summary','Technical details'));
  const exact=el('pre');exact.style.cssText='white-space:pre-wrap;overflow-wrap:anywhere;font-size:.75rem';technical.append(exact);
  const approve=button('Approve change',()=>void submit());
  const cancel=button('Cancel',()=>{reviewed=null;reviewBox.hidden=true;feedback.textContent='';});
  reviewBox.append(el('h3','Review change'),description,technical,approve,cancel);
  const advanced=el('details');advanced.append(el('summary','Advanced access settings'));
  const inputLabel=el('label','Import an access request');const input=el('textarea');input.className='ds-input';input.rows=4;input.maxLength=65536;inputLabel.append(input);
  const review=button('Review imported request',()=>{try{stage(homeAuthorityProposal(session.logId,input.value));}catch(e){showError(e);}});
  const keysLabel=el('label','Manager device keys (one per line)');const keys=el('textarea');keys.className='ds-input';keys.rows=3;keys.maxLength=16*3905;keysLabel.append(keys);
  const thresholdLabel=el('label','Approvals needed for access changes');const threshold=el('input');threshold.type='number';threshold.min='1';threshold.max='16';threshold.className='ds-input';thresholdLabel.append(threshold);
  const rotation=el('details');rotation.append(el('summary','Change who can approve access'));
  const managerChoices=el('fieldset');managerChoices.append(el('legend','Manager devices'));
  const manualKeys=el('details');manualKeys.append(el('summary','Advanced: enter device keys'),keysLabel);
  let selectionEpoch=null,selectionDirty=false;
  keys.addEventListener('input',()=>{selectionDirty=true;});
  const carryLabel=el('label');const keep=el('input');keep.type='checkbox';keep.checked=true;carryLabel.append(keep,doc.createTextNode(' Keep existing device and team access'));
  const draft=button('Review manager changes',()=>{
    try{
      if(!policy)throw Error('CONTROLLER_UNAVAILABLE');
      if(selectionEpoch!==policy.epoch)throw Error('CONTROLLER_CHANGED');
      const selected=keys.value.split(/\s+/u).filter(Boolean), required=Number(threshold.value);
      if(!selected.length||selected.length>16||!Number.isInteger(required)||required<1||required>selected.length){
        feedback.textContent='Choose at least one manager and an approval count between one and the number selected.';return;
      }
      if(selected.some(key=>!/^[0-9a-f]{3904}$/u.test(key))||new Set(selected).size!==selected.length){
        feedback.textContent='Check that each pasted device key is complete and appears once.';return;
      }
      const nonce=Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
      stage({source:session.logId,command:{action:'rotate',epoch:policy.epoch,nonce,policy:{controllers:selected.sort(),threshold:required},carry:keep.checked?[...activeGenerations].sort():[]}});
    }catch(e){showError(e);}
  });
  rotation.append(el('p','Manager devices approve new access. Keep at least one device you can use. Existing access is kept unless you explicitly turn it off below.'),managerChoices,manualKeys,thresholdLabel,carryLabel,draft,button('Reload manager list',()=>{selectionDirty=false;selectionEpoch=null;void update().catch(showError);}));
  advanced.append(inputLabel,review);
  for(const label of [inputLabel,keysLabel,thresholdLabel])label.style.cssText='display:grid;gap:.3rem;margin:.5rem 0';
  for(const field of [input,keys])field.style.cssText='width:100%;box-sizing:border-box';
  const retry=button('Check again',()=>void update().catch(showError));
  status.textContent='Checking connected-page access…';retry.hidden=true;approve.disabled=true;draft.disabled=true;
  section.append(el('h2','Access to connected pages'),el('p','Manage browser groups and their connected pages. Grouping is approved in Home; separate browsers and browser profiles remain separate devices. Removing access here takes effect on those pages when they next connect. Previously downloaded content cannot be recalled.'),status,retry,el('h3','Devices and teams'),grants,el('h3','Requests needing approval'),pending,reviewBox,feedback,rotation,advanced);
  (root??doc.body).append(section);
  let closed=false,policy=null,local=null,view=null,reviewed=null,reviewedAccess=null,submitting=false,revision=0,stop,activeGenerations=[],members=[];
  const name=key=>members.find(m=>m.publicKey===key)?.label || (key===local?'This device':`Browser ${key.slice(-4).toUpperCase()}`);
  const pages=audiences=>audiences==='any'?'all pages connected to this Home':audiences.map(id=>pageName?.(id)||'a connected page').join(', ');
  const showError=e=>{feedback.textContent=accessFeedback(e);};
  const canApprove=p=>Boolean(!(p.command.action==='issue'&&view?.retiredDevices?.[p.command.grant.device??p.command.grant.publicKey])&&(p!==reviewed||p.command.action!=='rotate'||reviewedAccess===activeGenerations.join(','))&&policy?.controllers.includes(local)&&p.command.epoch===policy.epoch&&!(view?.votes?.[p.generation]??[]).includes(local)&&(view?.votes?.[p.generation]?.length??0)<policy.threshold);
  const permissions = values => values.map(value => ({member:'the access configured for Home members', 'team:reader':'read-only team access', 'team:member':'read and edit team access', 'team:admin':'team administrator access'}[value] ?? `permission “${value}”`)).join(', ');
  function summary(p){const c=p.command;
    if(c.action==='retireController')return `Remove ${name(c.device)} as a Home manager and retire this device’s connected-page access?`;
    if(c.action==='retireDevice')return `Retire all connected-page access for ${name(c.device)}? This permanently retires the group, including later grants to the same identity. Connected pages update when they next connect. Separate browser installations and independent page grants remain separate.`;
    if(c.action==='revoke'){const row=view?.grants?.[c.generation];return `Remove ${row?name(row.grant.publicKey):'this team or device'}’s access to connected pages? Access to Home itself is managed in the device list. This needs ${policy?.threshold??1} approval(s).`;}
    if(c.action==='issue')return `Allow ${name(c.grant.publicKey)} to open ${pages(c.grant.audiences)} with ${permissions(c.grant.capabilities)}?${c.grant.device?' Group this entry with '+name(c.grant.device)+'.':''}${c.grant.outbox.length?' It can also send '+c.grant.outbox.join(', ')+'.':''} Only approve a device you recognize.`;
    if(c.action==='delegate')return `Allow devices approved by another Home to use ${c.delegation.audiences==='any'?'all connected pages':c.delegation.audiences.length+' selected page(s)'} with ${permissions(c.delegation.capabilities)}? Only approve a Home you recognize; check its reference in Technical details.`;
    return `Require ${c.policy.threshold} approval(s) from ${c.policy.controllers.length} manager device(s). ${c.carry.length?'Keep '+c.carry.length+' existing access permission(s).':activeGenerations.length?'Remove ALL existing connected-page access.':'No current access will be removed.'}`;
  }
  function stage(value){
    const p=homeAuthorityProposal(session.logId,value);
    if(!policy||p.command.epoch!==policy.epoch)throw Error('CONTROLLER_CHANGED');
    reviewed=p;reviewedAccess=activeGenerations.join(',');input.value=JSON.stringify(p,null,2);exact.textContent=input.value;description.textContent=summary(p);
    approve.textContent=['revoke','retireDevice','retireController'].includes(p.command.action)?'Remove access':'Approve change';approve.disabled=submitting||!canApprove(p);reviewBox.hidden=false;
    feedback.textContent=p.command.action==='issue'&&view?.retiredDevices?.[p.command.grant.device??p.command.grant.publicKey]?accessFeedback(Error('DEVICE_GROUP_RETIRED')):canApprove(p)?'Review the change, then confirm.':'This request is already approved, or needs approval from another manager device.';
    reviewBox.scrollIntoView?.({block:'nearest'});approve.focus();
  }
  input.addEventListener('input',()=>{reviewed=null;reviewBox.hidden=true;});
  async function submit(){
    const p=reviewed;if(!p||submitting)return;let required=policy?.threshold;submitting=true;approve.disabled=true;
    try{
      await update();if(closed||reviewed!==p||!canApprove(p))throw Error('CONTROLLER_CHANGED');
      required=policy.threshold;
      const result=await session.authority.endorse({operationId:'home-authority-'+p.generation,command:p.command});
      if((await result.operation.materialized()).outcome!=='accepted')throw Error('AUTHORITY_REJECTED');
      await update();const count=view?.votes?.[p.generation]?.length??0;
      feedback.textContent=count>=required?'Change approved. Connected pages will pick it up when they connect.':`Your approval is saved. ${count} of ${required} approvals received. Other managers can approve this request here in Home.`;
      reviewBox.hidden=true;reviewed=null;
    }catch(e){
      await update().catch(()=>{});
      if((view?.votes?.[p.generation]??[]).includes(local)){
        const count=view.votes[p.generation].length;
        feedback.textContent=count>=required?'Change approved. Connected pages will pick it up when they connect.':`Your approval is saved. ${count} of ${required} approvals received. Other managers can approve this request here in Home.`;
        reviewBox.hidden=true;reviewed=null;
      }else{showError(e);approve.textContent='Try again';}
    }
    finally{submitting=false;if(reviewed)approve.disabled=!canApprove(reviewed);}
  }
  async function update(){
    const seq=++revision;
    const focused=doc.activeElement?.closest?.('li[data-request]')?.dataset.request;
    const restoreFocus=()=>{if(focused&&doc.activeElement===doc.body)section.querySelector(`li[data-request="${focused}"] button`)?.focus();};
    const [nextPolicy,{value:nextView},state]=await Promise.all([session.authority.query({kind:'controllers'}),session.query('$authority',{query:'view',arguments:{}}),session.extensions.call('admission.state',[])]);
    if(closed||seq!==revision)return;
    policy=nextPolicy;view=nextView;local=state.publicKey;members=Array.isArray(state.members)?state.members:[];
    status.textContent=policy?`${policy.threshold===1?'One manager approval is':policy.threshold+' of '+policy.controllers.length+' manager approvals are'} needed.${policy.controllers.includes(local)?' This device can approve requests.':' Use a manager device to approve requests.'}`:'Access changes are not ready. Check your connection and try again. Your saved pages are still here.';
    retry.hidden=Boolean(policy);draft.disabled=!policy?.controllers.includes(local);
    if(policy&&!selectionDirty&&(selectionEpoch!==policy.epoch||!keys.value)){
      keys.value=policy.controllers.join('\n');threshold.value=String(policy.threshold);selectionEpoch=policy.epoch;
      managerChoices.replaceChildren(el('legend','Manager devices'));
      const available=[...new Set([...policy.controllers,...members.filter(m=>m.subject!=='agent').map(m=>m.publicKey)])];
      for(const key of available){
        const label=el('label');label.style.cssText='display:block;margin:.5rem 0';
        const check=el('input');check.type='checkbox';check.checked=policy.controllers.includes(key);check.value=key;
        label.append(check,doc.createTextNode(' '+name(key)));managerChoices.append(label);
        check.addEventListener('change',()=>{selectionDirty=true;keys.value=[...managerChoices.querySelectorAll('input:checked')].map(n=>n.value).sort().join('\n');});
      }
    }
    const items=[],active=[];
    const rows=Object.entries({...view?.grants,...view?.delegations}).sort();
    // Independent checks can overlap; keep both request pressure and publication
    // bounded. A superseded refresh must never publish its partial result.
    for(let offset=0;offset<rows.length;offset+=4){
      const batch=rows.slice(offset,offset+4);
      const availability=await Promise.all(batch.map(([generation,row])=>session.authority.query({kind:row.grant?'grant':'delegation',generation})));
      if(closed||seq!==revision)return;
      for(const [index,[generation,row]]of batch.entries()){
        const grant=row.grant??row.delegation;
        const available=availability[index];
        if(available)active.push(generation);
        const item=el('li');item.dataset.request=generation;item.style.cssText='padding:.7rem;border:1px solid var(--ds-line,#ddd);border-radius:10px';
        item.append(el('strong',row.grant?name(grant.publicKey):'Connected Home'),el('p',`${available?'Access enabled':'Access removed'} · ${pages(grant.audiences)}`));
        const details=el('details');details.append(el('summary','Permission details'));
        const code=el('pre',JSON.stringify({generation,...grant},null,2));code.style.cssText='white-space:pre-wrap;overflow-wrap:anywhere;font-size:.75rem';details.append(code);item.append(details);
        if(available&&policy?.controllers.includes(local))item.append(button('Remove access',()=>{try{stage({source:session.logId,command:{action:'revoke',epoch:policy.epoch,generation}});}catch(e){showError(e);}}));
        items.push(item);
      }
    }
    const grouped=collectDeviceGroups(view?.grants,members).filter(group=>group.grants.some(({grant})=>grant.device));
    const groupKeys=new Set(grouped.map(group=>group.key));
    const groupItems=grouped.map(group=>{
      const item=el('li');item.dataset.request='group-'+group.key;item.style.cssText='padding:.7rem;border:1px solid var(--ds-line,#ddd);border-radius:10px';
      item.append(el('strong',group.label),el('p',`${group.grants.filter(g=>active.includes(g.generation)).length} active page entries${view?.retiredDevices?.[group.key]?' · Retired':''}`));
      const entries=el('details');entries.append(el('summary','Connected pages'));
      for(const row of group.grants)entries.append(el('p',`${pages(row.grant.audiences)} · ${active.includes(row.generation)?'Enabled':'Removed'}`));
      item.append(entries);
      if(!view?.retiredDevices?.[group.key]&&policy?.controllers.includes(local))item.append(button('Retire page access',()=>{
        if(policy.controllers.includes(group.key)){feedback.textContent='This browser is a manager. Change who can approve access first, then remove its group.';return;}
        try{stage({source:session.logId,command:{action:'retireDevice',epoch:policy.epoch,device:group.key}});}catch(e){showError(e);}
      }));
      return item;
    });
    const independent=items.filter(item=>{const grant=view?.grants?.[item.dataset.request]?.grant;return !grant||!groupKeys.has(grant.device??grant.publicKey);});
    items.splice(0,items.length,...groupItems,...independent);
    activeGenerations=active;grants.replaceChildren(...(items.length?items:[el('li','No connected-page access yet. Open a page from Home to connect it.')]));
    restoreFocus();
    try{
      const requests=await session.extensions.call('admission.authority.proposals',[]);
      if(closed||seq!==revision)return;
      pending.replaceChildren(...(Array.isArray(requests)&&requests.length?requests.map(p=>{const row=el('li');row.dataset.request=p.generation;row.append(el('p',summary(p)),button('Review request',()=>{try{stage(p);}catch(e){showError(e);}}));return row;}):[el('li','No requests waiting for approval.')]));
    }catch{pending.replaceChildren(el('li','Requests could not be loaded. Check your connection, then choose Check again.'));retry.hidden=false;}
    restoreFocus();
    if(reviewed){
      approve.disabled=submitting||!canApprove(reviewed);
      if(reviewed.command.action==='rotate'&&reviewedAccess!==activeGenerations.join(',')) feedback.textContent='Connected-page access changed while you were reviewing. Cancel this review and review the manager changes again.';
    }
  }
  const close=()=>{closed=true;revision++;stop?.();session.signal?.removeEventListener('abort',close);section.remove();};
  try{
    stop=session.onChange(()=>void update().catch(e=>{policy=null;approve.disabled=true;draft.disabled=true;retry.hidden=false;showError(e);}));
    session.signal?.addEventListener('abort',close,{once:true});
    if(session.signal?.aborted){close();return close;}
    await update().catch(e=>{retry.hidden=false;showError(e);});
    if(!closed&&initialProposal&&policy){const p=homeAuthorityProposal(session.logId,initialProposal);if(canApprove(p))stage(p);}
    return close;
  }catch(e){close();throw e;}
}
