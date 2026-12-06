import { accessFeedback } from './access-feedback.mjs';
// @tendriller/kit/helpers/team-access — Plain-English UI helpers for native `$authority`
// Team access grants on both subsidiary Tendrils (`authority.trust`) and Team Homes (`authority.endorse`).
import { authorityCommandId, normalizeAuthorityCommand } from '@chronolog/peer-session';
import { badge, confirmInPlace, el, icon, toast } from '../ui/design.mjs';

const stable=value=>JSON.stringify(value,(_key,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(key=>[key,v[key]])):v);
const HEX64_RE = /^[0-9a-f]{64}$/u;
const PUBKEY_RE = /^[0-9a-f]{3904}$/u;
const WRAPKEY_RE = /^[0-9a-f]{2368}$/u;

function randomNonce16Hex() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Mount a plain-English "Team access" card on any subsidiary Tendril so an owner can
 * trust a Team Home (`session.authority.trust`) without handling raw JSON or hex keys.
 */
export function mountTeamAccessControl(container, { session, teams = [] } = {}) {
  if (!container || !session?.authority) return { destroy() {} };
  const readyTeams = teams.filter(t => typeof t?.home_log_id === 'string' && HEX64_RE.test(t.home_log_id));
  const byLogId = new Map(readyTeams.map(t => [t.home_log_id, t]));
  const card = el('section.ds-card', { dataset: { teamAccessCard: '1' } });
  container.append(card);

  let closed=false, revision=0;
  const list=el('div', {style:'display:grid;gap:.4rem'});
  const feedback=el('p', {role:'status'});
  const count=badge('Checking…','neutral');
  const retry=el('button.ds-btn.secondary.sm',{type:'button',onclick:()=>void render()},'Check again');
  const teamSel=el('select.ds-input',{'aria-label':'Team to connect'},...readyTeams.map(t=>el('option',{value:t.home_log_id},t.name)));
  const roleSel=el('select.ds-input',{'aria-label':'Access level'},
    el('option',{value:'writer'},'Read and edit'),el('option',{value:'reader'},'Read only'),el('option',{value:'admin'},'Manage this page'));
  const grantBtn=el('button.ds-btn.sm',{type:'button'},'Allow team access');
  let attempt=null;
  const samePolicy=(current,policy)=>{
    const rule=value=>({writer:value?.writer===true,administrator:value?.administrator===true,publisher:value?.publisher===true,scopes:value?.scopes??[],accountId:value?.accountId??null});
    if(!current||current.accountId||current.maxDelegationDepth!==undefined||current.writer||current.administrator||current.publisher||(current.scopes??[]).length||current.capability&&current.capability!=='member')return false;
    return stable(Object.fromEntries(Object.entries(current.capabilities??{}).map(([key,value])=>[key,rule(value)])))===stable(Object.fromEntries(Object.entries(policy.capabilities).map(([key,value])=>[key,rule(value)])));
  };
  const reset=()=>{attempt=null;teamSel.disabled=false;roleSel.disabled=false;grantBtn.textContent='Allow team access';};
  grantBtn.addEventListener('click',async()=>{
    grantBtn.disabled=true;
    try {
      if(!attempt){
        const source=teamSel.value,role=roleSel.value;
        const current=(await session.query('$admission',null)).value?.admission?.observationSources?.[source];
        const policy={capabilities:{
          'team:reader':{writer:false,administrator:false,publisher:false},
          'team:member':{writer:role!=='reader',administrator:false,publisher:false},
          'team:admin':{writer:role!=='reader',administrator:role==='admin',publisher:role==='admin'},
        }};
        if(!await confirmInPlace(grantBtn,{message:`${current?'Replace this team’s current page access?':'Connect this team?'} Devices approved by ${byLogId.get(source)?.name} keep their team role, up to this limit: ${role==='admin'?'manage this page, including other people’s access':role==='writer'?'read and edit this page':'read this page'}.`,confirmLabel:'Allow access',cancelLabel:'Cancel'}))return;
        attempt={source,policy,previous:stable(current)};
        teamSel.disabled=true;roleSel.disabled=true;
      }
      const current=(await session.query('$admission',null)).value?.admission?.observationSources?.[attempt.source];
      const alreadyApplied=samePolicy(current,attempt.policy);
      if(!alreadyApplied){
        if(stable(current)!==attempt.previous){reset();throw Error('CONTROLLER_CHANGED');}
        const op=await session.authority.trust({source:attempt.source,...attempt.policy});
        if((await op.materialized()).outcome!=='accepted')throw Error('NOT_AUTHORIZED');
      }
      reset();feedback.textContent='Team access saved. Devices still need approval from that team’s Home.';await render();
    }catch(error){feedback.textContent=accessFeedback(error);grantBtn.textContent=attempt?'Try the same request again':'Allow team access';}
    finally{grantBtn.disabled=false;}
  });
  card.append(el('div.ds-section-head',el('strong','Team access'),count),
    el('p.ds-muted','Choose which approved team devices can use this page. Removing their access in Team Home takes effect here when the pages next connect.'),list,
    readyTeams.length?el('div.home-inline-form',teamSel,roleSel,grantBtn):el('p','Set up a Team Home first, then return here to connect it.'),feedback,retry);
  async function render(){
    const seq=++revision;
    try{
      const sources=(await session.query('$admission',null)).value?.admission?.observationSources??{};
      if(closed||seq!==revision)return;
      const rows=Object.entries(sources).filter(([id])=>byLogId.has(id)).map(([id,rule])=>el('div.home-code-row',el('strong',byLogId.get(id).name),
        el('span',rule?.capabilities?'Team roles apply within this page’s access limit':rule?.administrator?'Can manage this page':rule?.writer?'Can read and edit':'Can read')));
      list.replaceChildren(...(rows.length?rows:[el('p','No teams connected yet.')]));count.textContent=`${rows.length} connected`;retry.hidden=true;
    }catch(error){if(closed||seq!==revision)return;count.textContent='Could not check';feedback.textContent=accessFeedback(error);retry.hidden=false;}
  }
  void render();
  const stop=session.onChange?.(()=>void render());
  return {destroy(){closed=true;revision++;stop?.();card.remove();}};
}

/**
 * Mount a plain-English "Authorize a teammate’s device" card inside Team Home so controllers
 * can issue blanket (`any`) or page-scoped native `$authority` grants without hand-editing JSON.
 */
export function mountTeamDeviceGrantHelper(container, { session, team, pages = [] } = {}) {
  if (!container || !session?.authority) return { destroy() {} };
  const card = el('section.ds-card', { dataset: { teamAuthorityGrantCard: '1' } });
  container.append(card);

  const pubIn = el('input.ds-input', { type: 'text', placeholder: 'Teammate device signing key (ML-DSA-65 hex)', 'aria-label': 'Teammate device public signing key' });
  const wrapIn = el('input.ds-input', { type: 'text', placeholder: 'Teammate device encryption key (ML-KEM-768 hex)', 'aria-label': 'Teammate device encryption key' });
  const capSel = el('select.ds-input', { 'aria-label': 'What this device can do', style: 'width:auto' },
    el('option', { value: 'team:member' }, 'Team member (read & write)'),
    el('option', { value: 'team:reader' }, 'Team viewer (read-only)'),
    el('option', { value: 'team:admin' }, 'Team admin'),
    el('option', { value: 'member' }, 'Standard Home member'),
  );
  const scopeSel = el('select.ds-input', { 'aria-label': 'Which pages', style: 'width:auto' },
    el('option', { value: 'any' }, 'All pages connected to this Team Home'),
    ...pages.filter(p => p?.log_id && HEX64_RE.test(p.log_id)).map(p =>
      el('option', { value: p.log_id }, `Only: ${p.name || p.id}`),
    ),
  );
  let pendingCommand = null;
  const outSlot = el('div', { style: 'display:grid;gap:.45rem' });

  const issueBtn = el('button.ds-btn.sm', {
    type: 'button',
    dataset: { action: 'issue-team-device-grant' },
    onclick: async () => {
      const publicKey = pubIn.value.trim().toLowerCase();
      const wrapKey = wrapIn.value.trim().toLowerCase();
      if (!PUBKEY_RE.test(publicKey)) { toast('Enter a valid ML-DSA-65 public signing key (3904 hex chars).', { tone: 'warn' }); return; }
      if (!WRAPKEY_RE.test(wrapKey)) { toast('Enter a valid ML-KEM-768 wrap key (2368 hex chars).', { tone: 'warn' }); return; }
      issueBtn.disabled = true;
      try {
        const policy = await session.authority.query({ kind: 'controllers' });
        if (!policy) throw new Error('Controller authority is unavailable on this Team Home.');
        if (pendingCommand && pendingCommand.epoch !== policy.epoch) {
          pendingCommand=null;for(const field of [pubIn,wrapIn,capSel,scopeSel])field.disabled=false;
          throw Error('CONTROLLER_CHANGED');
        }
        const audiences = scopeSel.value === 'any' ? 'any' : [scopeSel.value];
        const command = pendingCommand ?? normalizeAuthorityCommand({
          action: 'issue',
          epoch: policy.epoch,
          grant: {
            nonce: randomNonce16Hex(),
            publicKey,
            wrapKey,
            capabilities: [capSel.value],
            audiences,
            outbox: [],
          },
        });
        const generation = authorityCommandId(session.logId, command);
        const ok = pendingCommand || await confirmInPlace(issueBtn, {
          message: `Allow ${capSel.selectedOptions[0].textContent} access on ${audiences === 'any' ? 'all connected team pages' : 'the selected page'} for this device? Only approve a device you recognize.`,
          confirmLabel: 'Approve access',
          cancelLabel: 'Cancel',
        });
        if (!ok) { issueBtn.disabled = false; return; }
        pendingCommand = command;
        for (const field of [pubIn, wrapIn, capSel, scopeSel]) field.disabled = true;
        const res = await session.authority.endorse({ operationId: `team-grant-${generation}`, command });
        const outcome = await res.operation.materialized();
        if (outcome.outcome !== 'accepted') throw new Error(outcome.rejectionCode || 'Controller endorsement was rejected.');
        const active = await session.authority.query({kind:'grant',generation});
        const view = (await session.query('$authority',{query:'view',arguments:{}})).value;
        const count = view?.votes?.[generation]?.length ?? 0;
        outSlot.replaceChildren(el('p', {role:'status'}, active
          ? 'Access approved. Connected pages will pick it up when they connect.'
          : `Your approval is saved. ${count} of ${policy.threshold} approvals received. Other managers can open Devices & access in Home and review this request.`));
        pendingCommand = null;
        pubIn.value = ''; wrapIn.value = '';
        issueBtn.textContent = 'Approve device access';
        for (const field of [pubIn, wrapIn, capSel, scopeSel]) field.disabled = false;

      } catch (err) {
        outSlot.replaceChildren(el('p', {role:'alert'}, accessFeedback(err)));
        issueBtn.textContent = pendingCommand ? 'Try the same request again' : 'Approve device access';
      } finally { issueBtn.disabled = false; }
    },
  }, icon('key'), el('span', 'Authorize device'));

  card.append(
    el('div.ds-section-head',
      el('strong', `Manual device access${team?.slug ? ` (@${team.slug})` : ''}`),
      badge('Advanced setup', 'neutral'),
    ),
    el('p.ds-muted', { style: 'margin:0;font-size:.85rem' }, 'For a device whose keys you already have. Review pending requests or remove existing access in Devices & access. Inviting someone to the team directory does not by itself approve their devices for private pages.'),
    el('details.home-disclosure',
      el('summary', 'Advanced: enter device keys'),
      el('div', { style: 'display:grid;gap:.5rem;margin-top:.5rem' },
        pubIn,
        wrapIn,
        el('div.home-inline-form', capSel, scopeSel, issueBtn),
        outSlot,
      ),
    ),
  );
  return { destroy() { card.remove(); } };
}
