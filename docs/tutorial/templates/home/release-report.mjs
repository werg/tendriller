// Display-only projection shared by Team Home and the isolated signer.
const el = (tag, text, cls = '') => Object.assign(document.createElement(tag), { textContent: text, className: cls });
export function renderReport(root, r) {
  const panel = el('section', '', 'release-report');
  const product = r.artifacts.some(a => a.key === 'shell/chronolog-peer-session/npm') ? 'Chronolog' : 'Tendriller';
  panel.append(el('h2', product + ' ' + r.version + ' · ' + r.commit.slice(0, 10)), el('p', 'Checked ' + new Date(r.updated).toLocaleString() + ' · Quorum generation ' + r.seq));
  const lane = el('div', '', 'release-lane');
  for (const [label, value, ready] of [
    ['Candidate', r.staged ? 'Staged' : 'Review required', r.staged],
    ['Build agreement', r.artifacts.filter(a => a.builders >= r.min).length + ' of ' + r.artifacts.length, r.built],
    ['Staging reviews', r.failed ? r.failed + ' failed' : r.passed + ' passed · ' + r.missing + ' pending', !r.failed && !r.missing],
    ['Promotion', r.approvals + ' of ' + r.threshold + ' votes', r.eligible],
  ]) {
    const card = el('div', '', 'release-cell');
    card.append(el('small', label), el('strong', value, ready ? 'release-ok' : ''));
    lane.append(card);
  }
  panel.append(lane);
  for (const v of r.views) {
    const row = el('div', '', 'release-cell');
    row.append(el('strong', v.stream === 'staging' ? 'Staging' : 'Production'),
      el('span', v.published ? 'Publication verified' : v.root ? 'Earlier quorum · republish required' : 'No verified publication for this candidate', v.published ? 'release-ok' : ''),
      el('span', v.deployment));
    if (v.root) row.append(el('code', v.root + ' · ' + new Date(v.at).toLocaleString()));
    panel.append(row);
  }
  if (r.delegated) panel.append(el('p', 'The owner has delegated release decisions to CI.'));
  if (r.os) {
    const os = el('details', '');
    os.append(el('summary', 'Chronolog OS · ' + r.os.archives.length + ' packages'));
    for (const archive of r.os.archives)
      os.append(el('p', archive.name + ' ' + archive.version), el('code', archive.integrity));
    for (const [profile, hash] of Object.entries(r.os.images))
      os.append(el('p', profile + ' image'), el('code', hash));
    panel.append(os);
  }
  const details = el('details', '');
  details.append(el('summary', 'Inspect ' + r.artifacts.length + ' artifacts and release identity'));
  for (const [label, hash] of [['Source', r.commit], ['Candidate', r.candidate], ['Log', r.log]]) details.append(el('p', label), el('code', hash));
  for (const a of r.artifacts) details.append(el('p', a.key + ' · ' + (a.matched ? a.builders + '/' + r.min + ' builders' : 'Different or missing on staging')), el('code', a.hash));
  panel.append(details);
  root.replaceChildren(panel);
}

export const reportStyles = `
.release-report {overflow-wrap:anywhere;line-height:1.55}
.release-report h2 {margin-bottom:0}
.release-lane {display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:.5rem}
.release-cell {border:1px solid #889e984d;border-radius:12px;padding:12px;margin:6px 0;display:grid;gap:3px}
.release-cell small {font-size:.82rem;opacity:.85}
.release-report code {white-space:normal;overflow-wrap:anywhere;font-size:.81rem}
.release-report summary {cursor:pointer;font-weight:600;padding:12px 0}
.release-report p {margin:10px 0 2px}
.release-ok {color:#177451}
@media(prefers-color-scheme:dark){.release-ok{color:#66d7a9}}
`;

export function mountTeamReleases(root, team) {
  const origin = 'http://127.0.0.1:8792';
  const card = el('section', '', 'ds-card');
  const setup = el('details', '', 'release-report');
  const start = el('a', 'Open owner setup ↗', 'ds-btn');
  start.href = 'http://127.0.0.1:8793/#team=' + encodeURIComponent(team);
  start.target = '_blank';
  start.rel = 'noopener noreferrer';
  setup.append(el('summary', 'Set up releases'),
    el('p', 'Use one passkey for Tendriller, Chronolog and Chronolog OS. Each project keeps its own history.'),
    el('p', 'Connect an encrypted recovery drive. In a trusted Tendriller checkout on the owner device, start the setup tool with a new folder on that drive.'),
    el('code', 'node scripts/team-setup.mjs /path/to/drive/releases'),
    el('p', 'Have your private link from the team release service ready. Enter the pairing code only at http://127.0.0.1:8793/.'), start);
  const feedback = el('p', '');
  feedback.role = 'status';
  const content = el('div', '');
  const open = el('button', 'Connect release console', 'ds-btn');
  const instructions = el('details', '');
  instructions.append(el('summary', 'Connect a maintainer or reviewer device'),
    el('p', 'Start the console in your trusted Tendriller checkout. The device configuration must pin this Team Home origin and team slug.'),
    el('code', 'node scripts/release-console.mjs ~/.release/device.json dist/manifest.json serve'),
    el('p', 'Enter the terminal pairing code only in the local window at ' + origin + '. No device key belongs in Home.'));
  let child;
  open.onclick = () => {
    if (!child || child.closed) child = window.open(origin, '_blank', 'popup,width=880,height=850');
    else child.focus();
    feedback.textContent = child ? 'Review and sign on the connected device. Refresh there to update this report.' : 'Allow the console window and retry.';
  };
  window.addEventListener('message', event => {
    if (event.origin !== origin || !child || event.source !== child || event.data?.type !== 'release.report') return;
    const r = event.data.report;
    if (r?.team !== team) { feedback.textContent = 'This console is pinned to a different team.'; return; }
    renderReport(content, r);
    feedback.textContent = 'Snapshot from your local device. Review all signing requests in the independent window.';
    open.textContent = 'Open signing console';
  });
  card.append(el('style', reportStyles), el('h2', '@' + team + ' releases'),
    el('p', 'Review template and service updates, check build results and track deployment.'), setup, open, feedback, content, instructions);
  root.replaceChildren(card);
}
