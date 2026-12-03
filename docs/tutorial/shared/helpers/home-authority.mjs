import { authorityCommandId, normalizeAuthorityCommand } from '@chronolog/peer-session';

/** Parse the exact native command; a pasted proposal never selects another root. */
export function homeAuthorityProposal(source, raw) {
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!value || value.source !== source) throw new Error('This proposal belongs to another Home root.');
  if (Object.keys(value).some(key => !['source', 'generation', 'command'].includes(key))) throw new Error('Unexpected proposal fields.');
  const command = normalizeAuthorityCommand(value.command);
  const generation = authorityCommandId(source, command);
  if (value.generation !== undefined && value.generation !== generation) throw new Error('Proposal digest does not match its exact command.');
  return { source, generation, command };
}

/** All Home governance uses the same native command review and endorsement path. */
export async function mountHomeAuthority(session, configuration, {document:doc=globalThis.document, fetch:fetcher=globalThis.fetch, initialProposal}={}) {
  const el = (tag, text) => { const node=doc.createElement(tag); if(text)node.textContent=text; return node; };
  const section=el('section');section.className='card';section.setAttribute('aria-label','Home native authority');
  section.style.cssText='max-width:100%;overflow-wrap:anywhere;box-sizing:border-box';
  const heading=el('h2','Home device authority');
  const explanation=el('p','Controllers authorize devices independently of Home membership. Revoke a native grant here to retract its target permissions. Removing ordinary Home membership is a separate action.');
  const status=el('p');status.setAttribute('role','status');
  const controllers=el('details');controllers.append(el('summary','Current controllers'));
  const controllerText=el('pre');controllerText.style.whiteSpace='pre-wrap';controllers.append(controllerText);
  const grants=el('ul'), pending=el('ul');
  const inputLabel=el('label','Exact proposal to review');const input=el('textarea');input.rows=7;input.maxLength=65536;input.style.width='100%';inputLabel.append(input);
  const review=el('button','Review exact proposal');review.type='button';
  const preview=el('pre');preview.style.cssText='white-space:pre-wrap;overflow-wrap:anywhere';
  const endorse=el('button','Endorse reviewed proposal');endorse.type='button';endorse.disabled=true;
  const feedback=el('p');feedback.setAttribute('role','alert');
  const rotation=el('details');rotation.append(el('summary','Propose controller rotation'));
  const keysLabel=el('label','New controller public signing keys (one per line)');const keys=el('textarea');keys.rows=4;keys.maxLength=16*3905;keysLabel.append(keys);
  const thresholdLabel=el('label','New required signatures');const threshold=el('input');threshold.type='number';threshold.min='1';threshold.max='16';thresholdLabel.append(threshold);
  const carryLabel=el('label','Device generation IDs to carry forward (one per line; empty retires every current grant)');const carry=el('textarea');carry.rows=3;carry.maxLength=512*65;carryLabel.append(carry);
  const draftRotation=el('button','Draft controller rotation');draftRotation.type='button';
  rotation.append(el('p','Review the full replacement policy and carried grants. Conflicting completed successors make authority unavailable. A removed controller cannot regain authority through ordinary sign-in.'),keysLabel,thresholdLabel,carryLabel,draftRotation);
  section.append(heading,explanation,status,controllers,el('h3','Device grants'),grants,el('h3','Controller proposals'),pending,inputLabel,review,preview,endorse,feedback,rotation);
  for(const label of [inputLabel,keysLabel,thresholdLabel,carryLabel])label.style.display='block';
  for(const field of [input,keys,carry]){field.style.width='100%';field.style.boxSizing='border-box';}
  for(const button of [review,endorse,draftRotation])button.className='ds-btn secondary';
  doc.body.append(section);
  let closed=false, policy=null, local=null, reviewed=null, view=null, revision=0, stop, submitting=false;
  const showError=error=>{feedback.textContent=error?.message || String(error);};
  const clearReview=()=>{reviewed=null;endorse.disabled=true;preview.textContent='';};
  const canEndorse=proposal=>Boolean(policy && local && policy.controllers.includes(local) && proposal.command.epoch===policy.epoch &&
    !(view?.votes?.[proposal.generation]??[]).includes(local) && (view?.votes?.[proposal.generation]?.length??0)<policy.threshold);
  function stage(value) {
    clearReview();
    const proposal=homeAuthorityProposal(session.logId,value);
    input.value=JSON.stringify(proposal,null,2);feedback.textContent='Review the exact command, keys, audience and digest before endorsing.';
  }
  input.addEventListener('input',clearReview);
  review.addEventListener('click',()=>{
    clearReview();
    try {
      const proposal=homeAuthorityProposal(session.logId,input.value);
      if(!policy || proposal.command.epoch!==policy.epoch)throw new Error('Proposal does not name the current controller epoch.');
      reviewed=proposal;preview.textContent=JSON.stringify(proposal,null,2);endorse.disabled=submitting || !canEndorse(proposal);
      feedback.textContent=endorse.disabled?'This controller has already endorsed, the proposal is complete, or this device is not a current controller.':'Review complete. Endorsing signs exactly the proposal shown above.';
    } catch(error){showError(error);}
  });
  draftRotation.addEventListener('click',()=>{
    try {
      if(!policy)throw new Error('Current authority is unavailable.');
      const nonce=Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
      stage({source:session.logId,command:{action:'rotate',epoch:policy.epoch,nonce,
        policy:{controllers:keys.value.split(/\s+/u).filter(Boolean).sort(),threshold:Number(threshold.value)},
        carry:carry.value.split(/\s+/u).filter(Boolean).sort()}});
    }catch(error){showError(error);}
  });
  async function update() {
    const seq=++revision;
    const [nextPolicy,{value:nextView},state]=await Promise.all([
      session.authority.query({kind:'controllers'}),session.query('$authority',null),session.extensions.call('admission.state',[]),
    ]);
    if(closed || seq!==revision)return;
    policy=nextPolicy;view=nextView;local=state.publicKey;
    status.textContent=policy?`Controller epoch ${policy.epoch}; ${policy.threshold} of ${policy.controllers.length} signatures required.`:'Authority unavailable: incomplete history or conflicting controller successors. No proposal can be endorsed here.';
    controllerText.textContent=policy?.controllers.join('\n')??'';
    draftRotation.disabled=!policy?.controllers.includes(local);
    grants.replaceChildren();pending.replaceChildren();
    for(const [generation,row]of Object.entries(view?.grants??{}).sort()){
      const active=await session.authority.query({kind:'grant',generation});
      if(closed || seq!==revision)return;
      const item=el('li');item.append(el('p',`${active?'Active':'Inactive'} generation ${generation}`),el('p',`Device ${row.grant.publicKey.slice(0,20)}…; capabilities: ${row.grant.capabilities.join(', ')}; audiences: ${JSON.stringify(row.grant.audiences)}; outbox: ${JSON.stringify(row.grant.outbox)}`));
      const details=el('details');details.append(el('summary','Full device grant'));const full=el('pre',JSON.stringify(row.grant,null,2));full.style.whiteSpace='pre-wrap';details.append(full);item.append(details);
      if(active && policy?.controllers.includes(local)){
        const revoke=el('button','Draft revoke '+generation.slice(0,12));revoke.type='button';
        revoke.addEventListener('click',()=>{try{stage({source:session.logId,command:{action:'revoke',epoch:policy.epoch,generation}});}catch(error){showError(error);}});item.append(revoke);
      }
      grants.append(item);
    }
    if(!grants.children.length)grants.append(el('li','No completed device grants.'));
    for(const [id,votes]of Object.entries(view?.votes??{}).sort())pending.append(el('li',`Proposal ${id}: ${votes.length} recorded controller signature${votes.length===1?'':'s'}. Paste its exact command to inspect or endorse it; historical proposals may belong to older epochs.`));
    if(!pending.children.length)pending.append(el('li','No controller endorsements recorded.'));
    if(reviewed)endorse.disabled=submitting || !canEndorse(reviewed);
  }
  endorse.addEventListener('click',async()=>{
    const proposal=reviewed;if(!proposal || submitting)return;submitting=true;endorse.disabled=true;
    try {
      // Query again after review: source state may have changed while the dialog was open.
      await update();
      if(closed || reviewed!==proposal || !canEndorse(proposal))throw new Error('Controller state changed; review the proposal again.');
      const result=await session.authority.endorse({operationId:'home-authority-'+proposal.generation,command:proposal.command});
      const outcome=await result.operation.materialized();
      if(outcome.outcome!=='accepted')throw new Error(outcome.rejectionCode || 'Controller endorsement rejected.');
      await update();
      const count=view?.votes?.[proposal.generation]?.length??0;
      feedback.textContent=`Endorsement recorded for ${proposal.generation}. ${count} signature${count===1?'':'s'} recorded; effective grants and controller policy above determine the result.`;
    }catch(error){showError(error);}
    finally{submitting=false;if(reviewed)endorse.disabled=!canEndorse(reviewed);}
  });
  const close=()=>{closed=true;revision++;stop?.();session.signal?.removeEventListener('abort',close);section.remove();};
  try {
    await update();
    // Recover the immutable initial proposal in the same editor used for all later governance.
    try { if(!initialProposal && configuration?.homeSetup && configuration.page_url){
      const [{authorityRecordBytes},{decodeLogGenesis,genesisLogId,bytesToHex},{homeInitialDeviceCommand}]=await Promise.all([
        import('@tendriller/core/authority'),import('@chronolog/peer-session'),import('@tendriller/core/admission'),
      ]);
      const base=new URL(configuration.page_url);if(!base.pathname.endsWith('/'))base.pathname+='/';
      const response=await fetcher(new URL('_tendril/application?bootstrap=1',base),{credentials:'same-origin',cache:'no-store',signal:AbortSignal.timeout(5000)});
      if(!response.ok)throw new Error('Could not read the initial Home controller proposal.');
      const bytes=authorityRecordBytes((await response.json()).genesis);
      if(bytesToHex(genesisLogId(bytes))!==session.logId)throw new Error('Initial proposal belongs to another Home root.');
      initialProposal={source:session.logId,command:homeInitialDeviceCommand(decodeLogGenesis(bytes))};
    }}catch(error){showError(new Error('Initial proposal could not be loaded; current local authority remains available. '+error.message));}
    if(initialProposal)stage(initialProposal);
    stop=session.onChange(()=>{void update().catch(error=>{policy=null;endorse.disabled=true;draftRotation.disabled=true;showError(error);});});
    session.signal?.addEventListener('abort',close,{once:true});
    return close;
  }catch(error){close();throw error;}
}
