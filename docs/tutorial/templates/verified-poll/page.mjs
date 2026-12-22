// Verified poll page: a public question, private ballots, a verified tally anyone can check.
//
// - The question is public (`poll`); ballots are in the `ballots` key group, which only the page's
//   writers hold: the log service, visitors and other pages never read one.
// - The tally visitors see is verified on their device, never read from a ballot: at once, attested
//   by `TALLY_QUORUM` members (each member's device signs the tally it computes and the page's
//   session delivers it when enough agree), and later proved, when the owner's agent proves the
//   `tally` export over the signed ballots (MCP `page_observation_prove`, `to: 'self'`). Both arrive
//   through the page's outbox at the page itself. This page follows its own outbox
//   (`verified-tally`) and every device checks what arrives (the attestation quorum, or the proof
//   with the pinned verifier) with the log's signed consent, without seeing a ballot.
// - "Download certificate" saves the certificate this device verified: the static verifier
//   (`<service>/verify/`) or any page checks it in its own browser.
// - "Follow a poll" connects to another verified poll's tally and shows this device's verdict.
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { pageElement, untilLocalOpen } from '@tendriller/kit/helpers/page-element';
import { downloadObservation, mountObservation, verifierUrl, watchObservation } from '@tendriller/kit/helpers/verified-observations';
import { TALLY_PROJECTION, TALLY_QUORUM } from './domain.mjs';
import { readPoll, readVoterCount, tallyLine, verifiedCounts } from './view.mjs';

const SELF = 'verified-tally';

const $ = (/** @type {string} */ selector) => pageElement(selector);
const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
await untilLocalOpen();
const params = configuration.params ?? {};
if (params.title) { $('#title').textContent = params.title; document.title = params.title; }
const verifier = verifierUrl(configuration);
if (verifier) { $('#verifier').href = verifier; $('#verifier').hidden = false; }

/** @typedef {Awaited<ReturnType<typeof openBrowserOwner>>['session']} PageLogSession */
/** @typedef {Awaited<ReturnType<NonNullable<PageLogSession['observations']>['connect']>>} Connection */

let session = /** @type {PageLogSession | null} */ (null);
let poll = /** @type {Awaited<ReturnType<typeof readPoll>>} */ (null);
let verified = /** @type {import('./view.mjs').TallyState | null} */ (null);
let ballotCount = /** @type {number | null} */ (null);
let canVote = false;
const followed = /** @type {Map<string, () => void>} */ (new Map());
/** The open session; a control used before it opens says so. */
const opened = () => {
  if (!session) throw Error('This device is still opening its local copy.');
  return session;
};
/** A page session records observations (`session.observations`). */
const observations = () => /** @type {NonNullable<PageLogSession['observations']>} */ (opened().observations);
const say = (/** @type {string} */ text, tone = '') => { $('#notice').textContent = text; $('#notice').dataset.tone = tone; $('#notice').hidden = !text; };
$('#ask').addEventListener('toggle', () => { $('#ask-form').hidden = !$('#ask').open; });
const failed = (/** @type {unknown} */ error) => say(/** @type {{ message?: string } | null | undefined} */ (error)?.message ?? String(error), 'danger');

// The evidence to share: the attested tally this device verified, otherwise the proof
const tallyEvidence = () => verified?.evidence === 'attested' ? 'attested' : 'proof';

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
  // The verified tally (attested or proved): counts of each voter key's last ballot, checked on this device
  const counts = verifiedCounts(verified);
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
    tallyLine(verified, TALLY_QUORUM),
    ballotCount === null ? '' : `${ballotCount} voter${ballotCount === 1 ? '' : 's'} so far (your group\'s own count)`,
  ].filter(Boolean).join(' · ');
}

async function refresh() {
  const page = opened();
  try { poll = await readPoll(page); } catch (error) { failed(error); }
  // Only the ballots group's members can fold the ballots; everyone else sees the proved tally.
  // A device becomes one when it is admitted and given the group's key, after the page opened.
  ballotCount = await readVoterCount(page);
  canVote = ballotCount !== null;
  renderTally();
}

/** @param {string} choice */
async function vote(choice) {
  try { await opened().command('vote', { choice }, { operationId: `vote-${crypto.randomUUID()}` }); say(`Your ballot: ${choice}`); }
  catch (error) { failed(error); }
}

/** @param {Connection} connection */
function follow(connection) {
  if (followed.has(connection.name)) return;
  const card = Object.assign(document.createElement('article'), { className: 'followed' });
  const remove = Object.assign(document.createElement('button'), { type: 'button', className: 'quiet', textContent: 'Stop following' });
  const body = document.createElement('div');
  card.append(body, remove);
  $('#followed').append(card);
  const stop = mountObservation(body, opened(), connection.name, {
    title: connection.page ?? connection.source?.slice(0, 12) ?? connection.name,
    render: (/** @type {unknown} */ value) => Object.entries(value ?? {}).map(([choice, count]) => `${choice} ${count}`).join(', ') || 'No ballots yet',
  });
  remove.addEventListener('click', async () => {
    stop(); card.remove(); followed.delete(connection.name);
    await observations().disconnect(connection.name).catch(failed);
  });
  followed.set(connection.name, stop);
}

$('#ask-form').addEventListener('submit', async event => {
  event.preventDefault();
  const options = ($('#ask-options').value ?? '').split(',').map(o => o.trim()).filter(Boolean);
  try { await opened().command('ask', { question: ($('#ask-question').value ?? '').trim(), options }, { operationId: `ask-${crypto.randomUUID()}` }); }
  catch (error) { failed(error); }
});
$('#download').addEventListener('click', async () => {
  // The certificate of the tally this device verified: receipts or members' signatures, and the log's consent, no ballot
  try { const shared = await downloadObservation(opened(), 'tally', { evidence: tallyEvidence() }); say(`Certificate ${shared.certificate.slice(11, 23)}… saved: anyone can verify it.`); }
  catch (error) { failed(String(/** @type {{ message?: string } | null | undefined} */ (error)?.message).includes('PAGE_OBSERVATION_PROOF_UNAVAILABLE') ? new Error(`No verified tally to save yet: ${TALLY_QUORUM} members attest it, or the owner\'s agent proves it (page_observation_prove).`) : error); }
});
$('#deliver-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const target = ($('#deliver-target').value ?? '').trim().toLowerCase();
    await /** @type {NonNullable<PageLogSession['outbox']>} */ (opened().outbox).send('tally', target, { evidence: tallyEvidence() });
    say('Delivered: that page verifies the tally when it next checks this page.');
  } catch (error) { failed(error); }
});
$('#follow-form').addEventListener('submit', async event => {
  event.preventDefault();
  const page = ($('#follow-page').value ?? '').trim(), source = ($('#follow-source').value ?? '').trim().toLowerCase();
  const name = `poll-${source.slice(0, 12)}`;
  try {
    const connection = await observations().connect({ name, source, page, domain: null, projection: TALLY_PROJECTION });
    follow(connection);
    /** @type {HTMLFormElement} */ (event.target).reset();
  } catch (error) { failed(error); }
});

const attachment = await openBrowserOwner({
  workerUrl: new URL('./worker.mjs', import.meta.url), profileId: browserProfileId(configuration.applicationId),
  applicationId: configuration.applicationId, configuration, timeoutMs: 30_000,
});
const page = attachment.session;
session = page;
$('#self').textContent = `This page: ${configuration.page_url ?? location.origin} · log ${page.logId ?? ''}`;
$('#ask-question').value = params.question ?? '';
$('#ask-options').value = Array.isArray(params.options) ? params.options.join(', ') : String(params.options ?? 'Yes, No');
page.onChange(() => void refresh());
page.onStatus(() => void refresh());
await refresh();
// Follow this page's own outbox: the proved tally it delivers to itself
const selfPage = configuration.page_url ?? new URL('./', location.href).href;
await observations().connect({ name: SELF, source: /** @type {string} */ (page.logId), page: selfPage, domain: null, projection: TALLY_PROJECTION }).catch(() => {});
watchObservation(page, SELF, state => { verified = state.status === 'verified' || state.status === 'behind' ? state : null; renderTally(); });
for (const connection of await observations().connections().catch(() => /** @type {Connection[]} */ ([]))) if (connection.name !== SELF) follow(connection);
window.addEventListener('pagehide', () => { for (const stop of followed.values()) stop(); void attachment.detach().catch(() => {}); });
