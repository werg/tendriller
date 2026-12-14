// Verified poll page: a public question, private ballots, a proved tally anyone can verify.
//
// - The question is public (`poll`); ballots are in the `ballots` key group, which only the page's
//   writers hold: the log service, visitors and other pages never read one.
// - The tally visitors see is the proved one: the owner's agent proves the `tally` export over the
//   signed ballots (MCP `page_observation_prove`, `to: 'self'`) and delivers the proof certificate
//   through the page's outbox to the page itself. This page follows its own outbox
//   (`verified-tally`) and every device verifies the proof with the pinned verifier, with the log's
//   signed consent, without seeing a ballot.
// - "Download certificate" saves that proof certificate: the static verifier (`<service>/verify/`)
//   or any page checks it in its own browser.
// - "Follow a poll" connects to another verified poll's tally and shows this device's verdict.
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { pageElement, untilLocalOpen } from '@tendriller/kit/helpers/page-element';
import { downloadObservation, mountObservation, verifierUrl, watchObservation } from '@tendriller/kit/helpers/verified-observations';
import { TALLY_PROJECTION } from './domain.mjs';
import { readBallotCount, readPoll } from './view.mjs';

const SELF = 'verified-tally';

const $ = selector => pageElement(selector);
const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
await untilLocalOpen();
const params = configuration.params ?? {};
if (params.title) { $('#title').textContent = params.title; document.title = params.title; }
const verifier = verifierUrl(configuration);
if (verifier) { $('#verifier').href = verifier; $('#verifier').hidden = false; }

let session = null, poll = null, verified = null, ballotCount = null, canVote = false;
const followed = new Map();
const say = (text, tone = '') => { $('#notice').textContent = text; $('#notice').dataset.tone = tone; $('#notice').hidden = !text; };
$('#ask').addEventListener('toggle', () => { $('#ask-form').hidden = !$('#ask').open; });
const failed = error => say(error?.message ?? String(error), 'danger');

function renderTally() {
  const box = $('#tally');
  box.replaceChildren();
  if (!poll?.question) {
    $('#question').textContent = 'No question yet';
    $('#ask-form').hidden = !session?.status?.canAuthor;
    $('#ask').hidden = !session?.status?.canAuthor;
    return;
  }
  $('#ask').hidden = true;
  $('#question').textContent = poll.question;
  // The proved tally: counts of each voter key's last ballot, verified on this device
  const counts = verified?.status && verified.result?.present ? verified.result.value : null;
  const total = counts ? Object.values(counts).reduce((a, b) => a + b, 0) : 0;
  for (const option of poll.options) {
    const count = counts?.[option] ?? 0;
    const row = document.createElement('li');
    const button = Object.assign(document.createElement('button'), { type: 'button', className: 'vote', textContent: option });
    button.disabled = !canVote;
    button.addEventListener('click', () => vote(option));
    const bar = Object.assign(document.createElement('span'), { className: 'bar' });
    bar.style.setProperty('--share', total ? `${Math.round((count / total) * 100)}%` : '0%');
    const label = Object.assign(document.createElement('span'), { className: 'count', textContent: counts ? `${count}` : '–' });
    row.append(button, bar, label);
    box.append(row);
  }
  $('#ballots').textContent = [
    counts ? `Proved tally of ${total} ballot${total === 1 ? '' : 's'} (${verified.coverage?.count ?? '?'} signed ballots covered)` : 'No proved tally yet: the owner\'s agent proves it (page_observation_prove).',
    ballotCount === null ? '' : `${ballotCount} voter${ballotCount === 1 ? '' : 's'} so far (your group\'s own count)`,
  ].filter(Boolean).join(' · ');
}

async function refresh() {
  try { poll = await readPoll(session); } catch (error) { failed(error); }
  // Only the ballots group's members can fold the ballots; everyone else sees the proved tally
  ballotCount = canVote ? await readBallotCount(session).catch(() => null) : null;
  renderTally();
}

async function vote(choice) {
  try { await session.command('vote', { choice }, { operationId: `vote-${crypto.randomUUID()}` }); say(`Your ballot: ${choice}`); }
  catch (error) { failed(error); }
}

function follow(connection) {
  if (followed.has(connection.name)) return;
  const card = Object.assign(document.createElement('article'), { className: 'followed' });
  const remove = Object.assign(document.createElement('button'), { type: 'button', className: 'quiet', textContent: 'Stop following' });
  const body = document.createElement('div');
  card.append(body, remove);
  $('#followed').append(card);
  const stop = mountObservation(body, session, connection.name, {
    title: connection.page ?? connection.source.slice(0, 12),
    render: value => Object.entries(value ?? {}).map(([choice, count]) => `${choice} ${count}`).join(', ') || 'No ballots yet',
  });
  remove.addEventListener('click', async () => {
    stop(); card.remove(); followed.delete(connection.name);
    await session.observations.disconnect(connection.name).catch(failed);
  });
  followed.set(connection.name, stop);
}

$('#ask-form').addEventListener('submit', async event => {
  event.preventDefault();
  const options = $('#ask-options').value.split(',').map(o => o.trim()).filter(Boolean);
  try { await session.command('ask', { question: $('#ask-question').value.trim(), options }, { operationId: `ask-${crypto.randomUUID()}` }); }
  catch (error) { failed(error); }
});
$('#download').addEventListener('click', async () => {
  // The proof certificate this device verified: it carries receipts and the log's consent, no ballot
  try { const shared = await downloadObservation(session, 'tally'); say(`Certificate ${shared.certificate.slice(11, 23)}… saved: anyone can verify it.`); }
  catch (error) { failed(String(error?.message).includes('PAGE_OBSERVATION_PROOF_UNAVAILABLE') ? new Error('No proof yet: the owner\'s agent proves the tally first (page_observation_prove).') : error); }
});
$('#deliver-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const target = $('#deliver-target').value.trim().toLowerCase();
    await session.outbox.send('tally', target, { evidence: 'proof' });
    say('Delivered: that page verifies the proof when it next checks this page.');
  } catch (error) { failed(error); }
});
$('#follow-form').addEventListener('submit', async event => {
  event.preventDefault();
  const page = $('#follow-page').value.trim(), source = $('#follow-source').value.trim().toLowerCase();
  const name = `poll-${source.slice(0, 12)}`;
  try {
    const connection = await session.observations.connect({ name, source, page, domain: null, projection: TALLY_PROJECTION });
    follow(connection);
    event.target.reset();
  } catch (error) { failed(error); }
});

const attachment = await openBrowserOwner({
  workerUrl: new URL('./worker.mjs', import.meta.url), profileId: browserProfileId(configuration.applicationId),
  applicationId: configuration.applicationId, configuration, timeoutMs: 30_000,
});
session = attachment.session;
$('#self').textContent = `This page: ${configuration.page_url ?? location.origin} · log ${session.logId ?? ''}`;
$('#ask-question').value = params.question ?? '';
$('#ask-options').value = Array.isArray(params.options) ? params.options.join(', ') : String(params.options ?? 'Yes, No');
canVote = await session.query('count', null).then(() => Boolean(session.status?.canAuthor), () => false);
session.onChange(() => void refresh());
session.onStatus(() => renderTally());
await refresh();
// Follow this page's own outbox: the proved tally it delivers to itself
const selfPage = configuration.page_url ?? new URL('./', location.href).href;
await session.observations.connect({ name: SELF, source: session.logId, page: selfPage, domain: null, projection: TALLY_PROJECTION }).catch(() => {});
watchObservation(session, SELF, state => { verified = state.status === 'verified' || state.status === 'behind' ? state : null; renderTally(); });
for (const connection of await session.observations.connections().catch(() => [])) if (connection.name !== SELF) follow(connection);
window.addEventListener('pagehide', () => { for (const stop of followed.values()) stop(); void attachment.detach().catch(() => {}); });
