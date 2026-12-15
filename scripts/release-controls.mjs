import { renderReport, reportStyles } from './report.mjs';

const $ = id => document.getElementById(id);
document.head.append(Object.assign(document.createElement('style'), { textContent: reportStyles }));
let report, token, pending;
async function request(data) {
  const response = await fetch('/review', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(data) });
  const result = await response.json();
  if (!response.ok) throw Error(result.error || 'Console unavailable');
  return result;
}

function guide(r) {
  const buttons = $('next');
  buttons.replaceChildren();
  const offer = (action, text) => {
    const button = Object.assign(document.createElement('button'), { textContent: text, className: 'primary' });
    button.dataset.action = action;
    buttons.append(button);
  };
  if (!r.staged) {
    if (r.role === 'maintainer') offer('stage', 'Stage candidate');
    return ['Review this candidate', 'Inspect the commit and artifact hashes above. Staging starts a new round of evidence.'];
  }
  if (r.failed) return ['Review failed', 'Resolve the failed staging review before promotion.'];
  if (!r.built) return ['Waiting for builders', 'Each builder must independently reproduce all artifacts, including the Home tree.'];
  if (!r.views[0].published) return ['Publish staging', 'Collect the staging signatures below. Check for an unavailable reader before retrying an earlier submission.'];
  if (r.missing) {
    if (r.role === 'reviewer') { offer('pass', 'Record pass'); offer('fail', 'Record failure'); }
    return ['Test the staging deployment', 'Check the reported host commit and run the staging checks before recording a verdict.'];
  }
  if (!r.eligible) {
    if (!r.voted && r.role === 'maintainer') offer('approve', 'Approve production promotion');
    return ['Collect promotion votes', r.voted ? 'Your vote is recorded. Waiting for the other maintainers.' : 'Review the verified staging release and audit results.'];
  }
  if (!r.views[1].published) return ['Publish production', 'Collect fresh signatures on a single production draft below.'];
  return ['Publication verified', 'Deployment is separate. Check the host report above before completing rollout.'];
}

async function refresh() {
  const { report: r, teamHomeOrigin } = await request({ action: 'status' });
  report = r;
  $('pair').hidden = true;
  $('code').value = '';
  $('review').hidden = $('refresh').hidden = false;
  renderReport($('overview'), r);
  [$('step').textContent, $('guide').textContent] = guide(r);
  $('stream').value = r.eligible && r.views[0].published ? 'production' : 'staging';
  $('publish').hidden = r.role !== 'maintainer' || !r.built || !!r.failed;
  $('rotation').hidden = r.role !== 'maintainer';
  $('outgoing').replaceChildren(...r.maintainers.filter(k => k !== r.owner).map(k => new Option(k, k)));
  $('identity').textContent = '@' + r.team + ' · ' + r.role + ' · ' + r.signedIn;
  window.opener?.postMessage({ type: 'release.report', report: r }, teamHomeOrigin);
}
async function file(f) {
  if (!f || f.size > 512 * 1024) throw Error('Choose a valid JSON file under 512 KiB.');
  return JSON.parse(await f.text());
}
const hash = async text => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))),
  byte => byte.toString(16).padStart(2, '0')).join('');

async function perform(action, label) {
  const rotation = ['endorse', 'rotate'].includes(action);
  const stream = $('stream').value;
  const data = { action, candidate: report.candidate, stream };
  let detail = [report.log, report.commit, report.candidate].join('\n');
  if (action === 'admit' || action === 'plan') {
    data.remove = $('outgoing').value;
    data.add = $('incoming').value.trim();
    detail = 'New administrator fingerprint\n' + await hash(data.add) + '\nOutgoing fingerprint\n' + data.remove;
  }
  if (rotation || ['sign', 'publish'].includes(action)) {
    data.draft = await file($(rotation ? 'proposal' : 'draft').files[0]);
    if (rotation) {
      const keys = await Promise.all(data.draft.nextSigners.map(hash));
      detail = 'Log ' + report.log + '\nRemove ' + report.maintainers.filter(k => !keys.includes(k)).join(', ') +
        '\nAdd ' + keys.filter(k => !report.maintainers.includes(k)).join(', ') + '\nGeneration ' + data.draft.authoritySeq;
    } else detail += '\n' + stream + ' root ' + data.draft.viewRoot;
    if (action === 'publish' || action === 'rotate') data.votes = await Promise.all([...$(rotation ? 'endorsements' : 'votes').files].map(file));
  }
  if (!['prepare', 'plan'].includes(action) && !window.confirm(label + '?\n@' + report.team + '\n' + detail)) return;
  const result = await request(data);
  if (result.file) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(result.value, null, 2)], { type: 'application/json' }));
    Object.assign(document.createElement('a'), { download: result.file, href: url }).click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  if (action === 'rotate') $('review').hidden = $('refresh').hidden = true;
  else if (!result.file) await refresh();
  return result.message || 'Downloaded ' + result.file;
}

async function run(fn) {
  if (pending) return;
  pending = true;
  const fields = document.querySelectorAll('fieldset,button');
  fields.forEach(f => { f.disabled = true; });
  $('feedback').textContent = 'Checking the release log…';
  try { $('feedback').textContent = await fn() || ''; }
  catch (error) { $('feedback').textContent = error.message; }
  finally { fields.forEach(f => { f.disabled = false; }); pending = false; }
}
document.querySelector('form').onsubmit = event => {
  event.preventDefault();
  token = $('code').value.trim();
  void run(refresh);
};
$('refresh').onclick = () => run(refresh);
$('review').onclick = event => {
  const button = event.target.closest('button[data-action]');
  if (button) void run(() => perform(button.dataset.action, button.textContent));
};
