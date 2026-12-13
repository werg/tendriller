// Verified poll page: vote, see the tally, share it so others can check it, and follow other polls.
//
// - The tally comes from this device's own fold of the signed ballots (`session.query`).
// - "Download certificate" saves a packet of the tally (the ballots, the genesis, the program) that
//   the static verifier (`<service>/verify/`) or any page checks in its own browser.
// - "Deliver to a page" writes the tally into this page's outbox for another page's log id; that
//   page follows this page's log and verifies the delivery on its own devices (administrators and
//   writers only).
// - "Follow a poll" connects to another verified poll (its page address and log id) and shows its
//   tally with this device's verdict (`mountObservation`).
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { pageElement, untilLocalOpen } from '@tendriller/kit/helpers/page-element';
import { downloadObservation, mountObservation, verifierUrl } from '@tendriller/kit/helpers/verified-observations';
import { TALLY_PROJECTION } from './domain.mjs';

const $ = selector => pageElement(selector);
const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
await untilLocalOpen();
const params = configuration.params ?? {};
if (params.title) { $('#title').textContent = params.title; document.title = params.title; }
const verifier = verifierUrl(configuration);
if (verifier) { $('#verifier').href = verifier; $('#verifier').hidden = false; }

let session = null, tally = null;
const followed = new Map();
const say = (text, tone = '') => { $('#notice').textContent = text; $('#notice').dataset.tone = tone; $('#notice').hidden = !text; };
$('#ask').addEventListener('toggle', () => { $('#ask-form').hidden = !$('#ask').open; });
const failed = error => say(error?.message ?? String(error), 'danger');

function renderTally() {
  const box = $('#tally');
  box.replaceChildren();
  if (!tally?.question) {
    $('#question').textContent = 'No question yet';
    $('#ask-form').hidden = !session?.status?.canAuthor;
    return;
  }
  $('#question').textContent = tally.question;
  const total = tally.ballots;
  for (const option of tally.options) {
    const count = tally.counts[option] ?? 0;
    const row = document.createElement('li');
    const button = Object.assign(document.createElement('button'), { type: 'button', className: 'vote', textContent: option });
    button.disabled = !session?.status?.canAuthor;
    button.addEventListener('click', () => vote(option));
    const bar = Object.assign(document.createElement('span'), { className: 'bar' });
    bar.style.setProperty('--share', total ? `${Math.round((count / total) * 100)}%` : '0%');
    const label = Object.assign(document.createElement('span'), { className: 'count', textContent: `${count}` });
    row.append(button, bar, label);
    box.append(row);
  }
  $('#ballots').textContent = `${total} ballot${total === 1 ? '' : 's'}`;
}

async function refresh() {
  try { tally = await session.query('tally', null); renderTally(); } catch (error) { failed(error); }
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
    render: value => value?.question
      ? `${value.question}: ${value.options.map(o => `${o} ${value.counts[o] ?? 0}`).join(', ')}`
      : 'No question yet',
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
  try { const shared = await downloadObservation(session, 'tally'); say(`Certificate ${shared.certificate.slice(11, 23)}… saved: anyone can verify it.`); }
  catch (error) { failed(error); }
});
$('#deliver-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const target = $('#deliver-target').value.trim().toLowerCase();
    await session.outbox.send('tally', target);
    say('Delivered: that page verifies it when it next checks this page.');
  } catch (error) { failed(error); }
});
$('#follow-form').addEventListener('submit', async event => {
  event.preventDefault();
  const page = $('#follow-page').value.trim(), source = $('#follow-source').value.trim().toLowerCase();
  const name = `poll-${source.slice(0, 12)}`;
  try {
    const connection = await session.observations.connect({ name, source, page, projection: TALLY_PROJECTION });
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
session.onChange(() => void refresh());
session.onStatus(() => renderTally());
await refresh();
for (const connection of await session.observations.connections().catch(() => [])) follow(connection);
window.addEventListener('pagehide', () => { for (const stop of followed.values()) stop(); void attachment.detach().catch(() => {}); });
