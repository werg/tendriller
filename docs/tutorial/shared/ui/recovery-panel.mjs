// Zero-jargon "Trusted Backup Contacts" UI panel for threshold social recovery.
import {
  approveContactRecovery,
  finishDeviceRecovery,
  inspectRecoveryState,
  setupTrustedContacts,
  startDeviceRecovery,
} from '../helpers/social-recovery.mjs';
import { adoptDesign, el, icon, avatar, badge, toast, whatsThis, emptyState } from './design.mjs';

const STYLE = `
.rv [hidden],.rv[hidden]{display:none!important}
.rv,.rv *{box-sizing:border-box}
.rv{display:grid;gap:1rem;min-width:0}
.rv>section>h3{margin:0;font-size:.78rem;letter-spacing:.06em;text-transform:uppercase;color:var(--ds-muted);display:flex;align-items:center;gap:.4rem}
.rv .hero{display:grid;grid-template-columns:auto minmax(0,1fr);gap:.25rem .85rem;align-items:center;padding:1rem 1.1rem;border-radius:16px;border:1px solid var(--ds-line);background:var(--ds-surface)}
.rv .hero .bubble{grid-row:1/3;display:grid;place-items:center;width:2.6rem;height:2.6rem;border-radius:12px;background:color-mix(in srgb,var(--ds-accent) 12%,var(--ds-surface));color:var(--ds-accent-ink,var(--ds-accent))}
.rv .hero b{font-size:1.02rem}.rv .hero span{color:var(--ds-muted);font-size:.88rem}
.rv ul{list-style:none;margin:0;padding:0;display:grid;gap:.4rem}
.rv .contact{display:flex;gap:.7rem;align-items:center;padding:.6rem .8rem;border-radius:14px;border:1px solid var(--ds-line);background:var(--ds-surface)}
.rv .contact .who{flex:1;min-width:0;font-weight:600;overflow-wrap:anywhere}.rv .contact small{display:block;font-weight:400;color:var(--ds-muted)}
.rv label.contact{cursor:pointer}.rv label.contact:has(input:checked){border-color:var(--ds-accent);background:color-mix(in srgb,var(--ds-accent) 7%,var(--ds-surface))}
.rv label.contact input{accent-color:var(--ds-accent);width:1.1rem;height:1.1rem}
.rv .card{display:grid;gap:.75rem;padding:1rem 1.1rem;border-radius:16px;border:1px solid var(--ds-line);background:var(--ds-surface)}
.rv .card p{margin:0;font-size:.9rem}
.rv .code{font:700 1.6rem/1 var(--ds-mono,ui-monospace,monospace);letter-spacing:.18em;padding:.55rem .8rem;border-radius:12px;background:var(--ds-surface-2);justify-self:start}
.rv .request{border-color:color-mix(in srgb,var(--ds-warn) 40%,var(--ds-line));background:color-mix(in srgb,var(--ds-warn) 7%,var(--ds-surface))}
.rv .row{display:flex;gap:.5rem;flex-wrap:wrap;align-items:center}
.rv .hint{margin:0;font-size:.84rem;color:var(--ds-muted)}
`;

const nameOf = member => member.label || (member.subject === 'agent' ? 'An agent' : `Device ${member.publicKey.slice(0, 8)}`);

/**
 * Mount a calm recovery panel: who your trusted contacts are, how many must agree,
 * pending requests with their match codes and one-tap Approve, and — when none are set
 * up yet and this device administers the page — picking contacts from the page's people.
 */
export async function mountRecoveryPanel(container, session, { onRecovered } = {}) {
  adoptDesign(document, { page: false });
  if (!document.getElementById('rv-style')) document.head.append(el('style', { id: 'rv-style' }, STYLE));
  container.classList.add('rv');
  const rerender = () => mountRecoveryPanel(container, session, { onRecovered });
  let state;
  try { state = await inspectRecoveryState(session); }
  catch (error) {
    container.replaceChildren(emptyState({ icon: 'shield', title: 'Backup contacts aren’t available here', body: 'This page doesn’t support recovery through trusted contacts yet. Keep a second device or a passkey instead.' }));
    return;
  }
  const myPk = session.identity?.publicKey;
  const roster = await Promise.resolve(session.query('$admission', { kind: 'roster' })).then(r => r?.value ?? r).catch(() => null);
  const members = Array.isArray(roster?.members) ? roster.members : [];
  const administrator = Array.isArray(roster?.administrators) ? roster.administrators.includes(myPk) : false;
  const hero = (title, text) => el('div.hero', el('span.bubble', icon('shield')), el('b', title), el('span', text));
  const explain = whatsThis('Each contact holds one locked piece of a spare key. Enough pieces together let a new device of yours in; fewer reveal nothing, and no contact can read your data.', { title: 'How backup contacts work' });

  if (!state.guardians) {
    const nodes = [hero('No backup contacts yet', 'If you lose every device, nobody can help you back in.')];
    const candidates = members.filter(member => member.publicKey !== myPk && member.wrapKey);
    if (!administrator) {
      nodes.push(el('p.hint', 'An administrator of this page can choose trusted people who can help you get back in. ', explain));
    } else if (!candidates.length) {
      nodes.push(el('div.card', el('p', 'Pick a few people you trust (or your own spare devices) who already have this page. Any two of them can later let a new device of yours in. ', explain),
        el('p.hint', 'Nobody else is on this page yet. Invite someone from Devices & access first, then come back here.')));
    } else {
      const picked = new Set();
      const threshold = el('select.ds-input', { 'aria-label': 'How many must agree', style: 'width:auto' });
      const save = el('button.ds-btn.sm', { type: 'button', disabled: true }, icon('shield'), 'Save backup contacts');
      const sync = () => {
        const n = picked.size, prev = Number(threshold.value) || 2;
        threshold.replaceChildren(...Array.from({ length: Math.max(n, 1) }, (_, i) => el('option', { value: String(i + 1) }, `${i + 1} of ${Math.max(n, 1)}`)));
        threshold.value = String(Math.min(Math.max(n > 1 ? 2 : 1, Math.min(prev, n)), Math.max(n, 1)));
        save.disabled = n === 0;
      };
      const list = el('ul', { 'aria-label': 'People on this page' }, candidates.map(member => {
        const box = el('input', { type: 'checkbox' });
        box.addEventListener('change', () => { box.checked ? picked.add(member.publicKey) : picked.delete(member.publicKey); sync(); });
        return el('li', el('label.contact', avatar(member.publicKey, { name: nameOf(member), kind: member.subject === 'agent' ? 'agent' : 'person' }),
          el('span.who', nameOf(member), el('small', member.subject === 'agent' ? 'Agent' : 'Device')), box));
      }));
      save.addEventListener('click', async () => {
        save.disabled = true;
        try {
          const contacts = candidates.filter(member => picked.has(member.publicKey)).map(member => ({ publicKey: member.publicKey, wrapKey: member.wrapKey, label: nameOf(member) }));
          const result = await setupTrustedContacts(session, { contacts, threshold: Number(threshold.value) });
          if (!result.ok) throw Error(result.reason ?? 'refused');
          toast('Backup contacts saved'); await rerender();
        } catch (error) { toast(`Couldn’t save backup contacts: ${error.message ?? error}`, { tone: 'danger' }); save.disabled = false; }
      });
      sync();
      nodes.push(el('section', el('h3', icon('user'), 'Choose trusted people'),
        el('p.hint', 'Pick people you trust, or your own spare devices. ', explain), list,
        el('div.row', el('span.hint', 'Needed to let you back in:'), threshold, save)));
    }
    container.replaceChildren(...nodes);
    return;
  }

  const { threshold } = state.guardians, contacts = state.guardians.members;
  const amGuardian = contacts.some(g => g.publicKey === myPk);
  const nodes = [hero(`${threshold} of ${contacts.length} contacts can let you back in`, 'They can’t read your data; they only vouch for your new device.'),
    el('section', el('h3', icon('user'), 'Your backup contacts'),
      el('ul', contacts.map(g => el('li.contact', avatar(g.publicKey, { name: g.label || 'Contact' }),
        el('span.who', g.label || `Contact ${g.publicKey.slice(0, 8)}`, g.publicKey === myPk ? el('small', 'This device') : null)))))];

  const pending = state.requests.filter(r => r.status === 'pending');
  if (pending.length) {
    nodes.push(el('section', el('h3', icon('clock'), 'Someone is asking to get back in'), ...pending.map(req => {
      const approved = req.approvals.includes(myPk);
      const approve = amGuardian && !approved ? el('button.ds-btn.sm', { type: 'button' }, icon('check'), 'The codes match: approve') : null;
      approve?.addEventListener('click', async () => {
        approve.disabled = true;
        try { const result = await approveContactRecovery(session, req.requestId); if (!result.ok) throw Error(result.reason ?? 'refused'); toast('Approved'); await rerender(); }
        catch (error) { toast(`Couldn’t approve: ${error.message ?? error}`, { tone: 'danger' }); approve.disabled = false; }
      });
      return el('div.card.request.tendril-recovery-request',
        el('p', el('b', req.label || 'A new device'), ' ', badge(`${req.approvals.length} of ${threshold} approved`, req.approvals.length >= threshold ? 'ok' : 'warn')),
        el('div.code', { 'aria-label': `Match code ${req.verificationCode}` }, req.verificationCode),
        el('p.hint', amGuardian ? (approved ? 'You approved this. Waiting for the others.' : 'Call or text the person first. Approve only if they read you this exact code.') : 'Your backup contacts must confirm this code with you.'),
        approve);
    })));
  }

  const completedForMe = state.requests.find(r => r.newPublicKey === myPk && r.status === 'completed');
  let isReader = false;
  if (typeof session.isReader === 'function') isReader = Boolean(session.isReader(myPk));
  else isReader = members.some(m => m.publicKey === myPk) || Boolean(session.status?.canAuthor);
  if (completedForMe) {
    const finish = el('button.ds-btn', { type: 'button' }, icon('key'), 'Unlock my recovered space');
    finish.addEventListener('click', async () => {
      finish.disabled = true;
      try { onRecovered?.(await finishDeviceRecovery(session)); toast('Welcome back'); }
      catch (error) { toast(`Couldn’t unlock yet: ${error.message ?? error}`, { tone: 'danger' }); finish.disabled = false; }
    });
    nodes.push(el('div.card', el('p', 'Your contacts approved. Unlock to open your page on this device.'), finish));
  } else if (!isReader) {
    const ask = el('button.ds-btn', { type: 'button' }, icon('shield'), 'Ask my contacts to let me back in');
    const out = el('div', { role: 'status' });
    ask.addEventListener('click', async () => {
      ask.disabled = true;
      try {
        const res = await startDeviceRecovery(session);
        out.replaceChildren(el('div.card', el('p', `Read this code to ${threshold} of your contacts:`), el('div.code', res.verificationCode), el('p.hint', 'This page opens here once enough of them approve.')));
      } catch (error) { toast(`Couldn’t send the request: ${error.message ?? error}`, { tone: 'danger' }); ask.disabled = false; }
    });
    nodes.push(el('div.card', el('p', 'Lost your other devices? Your contacts can let this one in.'), ask, out));
  }
  container.replaceChildren(...nodes);
}
