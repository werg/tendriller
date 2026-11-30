import { mountPageBranches } from '../../shared/helpers/branches-view.mjs';
import {mountReviewedMedia} from '../../shared/media/panel.mjs';
import {createSignalRequests} from '../../shared/helpers/signal-request.mjs';
import {mountDiagnosticsPanel,registerLifecycleFlush} from '../../shared/helpers/diagnostics-panel.mjs';
import {mountDevTelemetry} from '../../shared/helpers/dev-telemetry.mjs';
import { createOperationView } from '../../shared/helpers/operation-view.mjs';
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { createLiveView, createViewStore, createApplicationBackend } from '@chronolog/peer-session/browser';
import { browserProfileId } from '../../shared/helpers/browser-profile.mjs';
import { createSubmissionState } from '../../shared/helpers/submission-state.mjs';
import { adoptedSnapshotReads, liveViewKey, liveViewStorage, persistedSnapshot, syncState, zeroRecordState } from '../../shared/helpers/persisted-view.mjs';
import { openPageStorage } from '../../shared/helpers/page-storage.mjs';
import { mountDevices } from '../../shared/helpers/devices-view.mjs';
import { mountHistoryAdmission } from '../../shared/helpers/admission-view.mjs';
import { deriveNotes } from './domain.mjs';
import { loadPublicConfiguration } from '../../shared/helpers/boot-fetch.mjs';
import { pageElement, untilLocalOpen } from '../../shared/helpers/page-element.mjs';
const $ = selector => pageElement(selector);
const diagnostics=mountDiagnosticsPanel($('main')??document.body,{appName:'Shared notes'});
let telemetry,unregisterFlush;
// A 5xx, a dropped connection or a truncated body retries by itself with a notice; only a 404 is final.
const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) }), profileId = browserProfileId(configuration.applicationId);
// Removed from this device while the configuration loaded: start nothing more.
await untilLocalOpen();
// This page's drafts and retained intents; every write is a no-op once a removal wipe starts.
const { storage, viewId, persistent } = openPageStorage({ profileId });
let persistence = persistent;
const local = createViewStore({ storage, applicationId: configuration.applicationId, profileId, viewId });
const viewKey = liveViewKey('notes');
const read = (key, fallback) => { try { return local.readDraft(key) ?? fallback; } catch { persistence = false; return fallback; } };
const save = (key, value) => { try { local.writeDraft(value, key); } catch { persistence = false; const help = $('#draft-help'); if (help) help.textContent = 'This browser could not persist the draft. Keep this page open or copy unsent text before leaving.'; } };
let editor = read('editor', { id: crypto.randomUUID(), isNew: true }), drafts = read('drafts', {}), intents = read('intents', {});
let attachment, session, live, devices, pageBranches, historyAdmission, stopAdmission, notes = [], more = false, stale = false, hasSnapshot = false, inspectToken = 0;
// How many of the newest notes the list shows; "Show older notes" grows it a page at a time.
// The view asks for one more than it shows, so it knows whether older notes exist.
const NOTES_PAGE = 200;
let shown = NOTES_PAGE;
// `session.status.extensions.history`: only `current` may show the empty state (awaiting-admission, catching-up, unknown say why the list is empty).
let history = null;
// The latest session status: `syncState(status)` marks a first-visit snapshot "Syncing…" until the device is current.
let syncStatus = null, lastSnapshot = null;
let operationView, observedOperationId, media;
const nodes = new Map(), selectedId = () => { try { return new URLSearchParams(location.hash.slice(1)).get('note'); } catch { return null; } };
$('#note').value = drafts[editor.id] ?? ''; $('#editor-heading').textContent = editor.isNew ? 'New note' : 'Edit note';
$('#operation-id').value = read('selected-operation', '');
if (!persistence) $('#draft-help').textContent = 'Private browser storage is unavailable. This draft lasts only while the page remains open.';
const submission = createSubmissionState(state => {
  media?.setBlocked(!state.canSubmit);
  $('#submit').disabled = !state.canSubmit; $('#delete').disabled = !state.canSubmit || !notes.some(note => note.id === selectedId());
  $('#inspect').disabled = !state.canInspect; $('#retry').disabled = !state.canRetry;
  $('#submission-status').textContent = state.message;
});
submission.update({ selected: $('#operation-id').value, pending: intents[$('#operation-id').value] ?? null });
const report = error => { const status = $('#operation-status'); if (status) status.textContent = error.message ?? String(error); };
// Also runs on pagehide, which can follow the removal page replacing this document: no #note then.
function retainEditor() { const note = $('#note'); if (!note) return; drafts[editor.id] = note.value; save('drafts', drafts); save('editor', editor); }
$('#note').addEventListener('input', retainEditor);
function renderDetail() {
  const id = selectedId(), note = notes.find(item => item.id === id);
  $('#detail-text').textContent = note?.text ?? (!hasSnapshot ? 'The local snapshot is loading or unavailable. Your draft remains local; Save does not require this read.' : id ? `This note is absent from the ${stale ? 'last known (not current)' : 'current materialized'} snapshot. A late operation may change its outcome.` : 'Select a note to inspect it.');
  $('#detail-meta').textContent = note ? `Author ${note.author}. Op ID ${note.opId}. Author time ${note.authorTimestampMs}. ${stale ? 'Last snapshot, not current.' : 'Current local projection; revisable.'}` : '';
  $('#edit').disabled = !note;
  $('#delete').disabled = !note || !submission.snapshot.canSubmit;
  for (const [key, node] of nodes) node.link.setAttribute('aria-current', String(key === id));
}
function renderNotes(snapshot) {
  const focus = document.activeElement, x = scrollX, y = scrollY;
  more = snapshot.value.length > shown; notes = more ? snapshot.value.slice(-shown) : snapshot.value; hasSnapshot = true; stale = snapshot.stale === true; lastSnapshot = snapshot; if (!stale) $('#view-error').hidden = true;
  const wanted = new Set(notes.map(note => note.id));
  for (const [id, node] of nodes) if (!wanted.has(id)) { node.item.remove(); nodes.delete(id); }
  for (const note of notes) {
    let node = nodes.get(note.id);
    if (!node) { const item = document.createElement('li'), link = document.createElement('a'); item.append(link); node = { item, link }; nodes.set(note.id, node); }
    const label = note.text.length > 180 ? note.text.slice(0, 180) + '…' : note.text;
    if (node.link.textContent !== label) node.link.textContent = label;
    const detailUrl = new URL(location.href); detailUrl.hash = 'note=' + encodeURIComponent(note.id); node.link.href = detailUrl.href;
    $('#notes').append(node.item);
  }
  renderCount(); renderEmpty(); renderDetail();
  if (focus?.isConnected && document.activeElement !== focus) focus.focus({ preventScroll: true });
  scrollTo(x, y);
}
function renderCount() {
  if (!lastSnapshot) return;
  const sync = syncState(syncStatus, { stale });
  const counted = more ? `newest ${notes.length} notes` : `${notes.length} ${notes.length === 1 ? 'note' : 'notes'}`;
  $('#older').hidden = !more;
  $('#count').textContent = `${counted} · local snapshot ${lastSnapshot.revision.digest.slice(0, 12)} · ${sync.text || 'revisable'}`;
  $('#count').dataset.sync = sync.kind;
}
function renderEmpty() {
  const zero = zeroRecordState(history, { empty: 'No notes yet. Create the first note on this device.' });
  $('#empty').hidden = !hasSnapshot || notes.length !== 0; $('#empty').textContent = zero.text; $('#empty').dataset.state = zero.kind;
}
window.addEventListener('hashchange', renderDetail);
$('#older').addEventListener('click', () => { shown += NOTES_PAGE; void live?.refresh().catch(viewError); });
$('#new').addEventListener('click', () => { retainEditor(); editor = { id: crypto.randomUUID(), isNew: true }; save('editor', editor); $('#note').value = ''; $('#editor-heading').textContent = 'New note'; $('#note').focus(); });
$('#edit').addEventListener('click', () => { const note = notes.find(item => item.id === selectedId()); if (!note) return; retainEditor(); editor = { id: note.id, isNew: false }; save('editor', editor); $('#note').value = Object.hasOwn(drafts, note.id) ? drafts[note.id] : note.text; $('#editor-heading').textContent = 'Edit note'; retainEditor(); $('#note').focus(); });
function showFacts(inspection) {
  submission.update({ observed: inspection });
  const materialized = inspection.materialized, peerRetention = inspection.retained.filter(item => item.signer !== session.identity.publicKey);
  $('#operation-status').textContent = [
    `Operation: ${inspection.operationId || $('#operation-id').value}`,
    `Op ID: ${inspection.opId ?? ''}`,
    `Stored locally: ${inspection.stored ? 'yes' : 'no'}`,
    `Materialized locally: ${materialized ? materialized.outcome + (materialized.rejectionCode ? ` (${materialized.rejectionCode})` : '') + ' — revisable at ' + materialized.revision.digest : inspection.excluded ? 'not executed — excluded by verified author-time evidence' : 'pending'}`,
    `Retained by peers: ${peerRetention.length ? peerRetention.map(item => item.signer).join(', ') : 'no authenticated evidence'}`,
    `Finalized: ${inspection.finalized ? 'yes' : 'no'}`,
    `Excluded: ${inspection.excluded ? 'yes — original signed intent remains inspectable' : 'no'}`,
    ...(inspection.pending ? [`Waiting for: ${inspection.pending}`] : []),
    ...(intents[inspection.operationId]?.input?.text ? [`Original reviewed text: ${intents[inspection.operationId].input.text}`] : []),
  ].join('\n');
}
function stopOperationObservation() { operationView?.close(); operationView = undefined; observedOperationId = undefined; }
function observeSelectedOperation() {
  const id = $('#operation-id').value;
  if (operationView && observedOperationId === id) return operationView;
  stopOperationObservation(); if (!session || !id) return;
  observedOperationId = id;
  operationView = createOperationView(session, { operationId: id,
    onChange({ inspection }) {
      if (id !== $('#operation-id').value) return;
      if (inspection) showFacts(inspection);
      else { submission.update({ observed: null }); $('#operation-status').textContent = 'No local signed proposal was found for this ID. Retry only its exact retained intent after an uncertain reply.'; }
    }, onError(error) { if (id === $('#operation-id').value) report(error); } });
  return operationView;
}
async function inspect() { await observeSelectedOperation()?.refresh(); }
$('#operation-id').addEventListener('input', () => { const id = $('#operation-id').value; ++inspectToken; save('selected-operation', id); submission.update({ selected: id, pending: intents[id] ?? null, observed: null }); observeSelectedOperation(); });
$('#inspect').addEventListener('click', () => { void inspect().catch(report); });
async function submitIntent(intent, retry = false) {
  const done = submission.begin(retry ? 'retry' : 'submit');
  intents[intent.operationId] = intent; save('intents', intents); save('selected-operation', intent.operationId);
  $('#operation-id').value = intent.operationId; submission.update({ selected: intent.operationId, pending: intent, observed: null });
  try {
    const retained = retry ? await session.operations.get(intent.operationId) : null;
    const operation = retained ? await session.operations.retry(intent.operationId) : await session.command(intent.command, intent.input, { operationId: intent.operationId });
    // Only the durable local acknowledgment can clear the exact draft that was sent.
    if (intent.command === 'putNote' && editor.id === intent.input.noteId && $('#note').value === intent.input.text) {
      $('#note').value = ''; drafts[editor.id] = ''; save('drafts', drafts);
    }
    diagnostics.update({lastStoredOperationId:intent.operationId}); showFacts(await operation.inspect()); observeSelectedOperation();
  } catch (error) { $('#operation-status').textContent = submission.failure(error, intent); }
  finally { done(); }
}
$('#form').addEventListener('submit', event => { event.preventDefault(); const text = $('#note').value.trim(); if (!text) return; retainEditor(); void submitIntent({ operationId: crypto.randomUUID(), command: 'putNote', input: { noteId: editor.id, text } }).catch(report); });
$('#delete').addEventListener('click', () => { const noteId = selectedId(); if (noteId) void submitIntent({ operationId: crypto.randomUUID(), command: 'deleteNote', input: { noteId } }).catch(report); });
$('#retry').addEventListener('click', () => { const id = $('#operation-id').value, intent = intents[id]; if (intent) void submitIntent(intent, true).catch(report); else void session.operations.retry(id).then(async operation => showFacts(await operation.inspect())).catch(report); });
$('#save-offline').addEventListener('click', async () => {
  try { $('#save-offline').disabled = true; const saved = await window.tendril.publication.saveOffline(); $('#offline-status').textContent = `Offline ready: complete immutable publication ${saved.id}. Local keys/data stay separate on this device.`; }
  catch (error) { $('#offline-status').textContent = `Not offline ready: ${error.message}`; }
  finally { $('#save-offline').disabled = false; }
});
let photoUrl;
$('#photo').addEventListener('change', () => { if (photoUrl) URL.revokeObjectURL(photoUrl); const file = $('#photo').files[0]; $('#photo-preview').hidden = !file; if (file) { photoUrl = URL.createObjectURL(file); $('#photo-preview').src = photoUrl; } $('#analysis-consent').checked = false; });
function viewError(error) { stale = true; $('#view-error').hidden = false; $('#view-error').textContent = `View not current: ${error.message}. The last snapshot and your draft are retained. Local Save remains independent of this read.`; $('#count').textContent = hasSnapshot ? `${notes.length} notes in last snapshot — not current` : 'Local snapshot unavailable — not an empty-data result.'; renderDetail(); }
async function connect() {
  $('#reconnect').hidden = true;
  try {
    attachment = await openBrowserOwner({
      workerUrl: new URL('./worker.mjs', import.meta.url),
      profileId,
      applicationId: configuration.applicationId,
      configuration,
      context: { viewId },
      timeoutMs: 30_000,
      // Transient failures (host unreachable, 429, 5xx, timeouts) retry by themselves.
      onRetry: ({ delayMs }) => { $('#connection-status').textContent = `The host could not be reached. Opening retries in ${Math.ceil(delayMs / 1000)} s; your draft stays on this device.`; },
    });
    session = attachment.session;
    syncStatus = session.status ?? null;
    submission.update({ attached: true });
    let lastStatus = session.status, admissionState = null;
    const renderConnectionStatus = () => {
      if (!lastStatus) return;
      const accessLabel = lastStatus.canAuthor ? 'Local signing and storage ready'
        : admissionState?.phase === 'removed' ? 'This browser was removed (see Devices and access)'
        : admissionState?.phase === 'waiting-approval' ? 'Waiting for approval in paranoid mode (see Devices and access)'
        : admissionState?.phase === 'waiting-keys' ? 'Admitted; waiting for the latest page key (see Devices and access)'
        : submission.snapshot.readOnly ? 'Read-only access (admitted)'
        : 'This browser is not admitted yet (see Devices and access)';
      $('#connection-status').textContent = `${accessLabel} · ${lastStatus.connectedPeers} connected peers · database ${lastStatus.database}. Peer availability never gates Save on an admitted device.`;
    };
    session.onStatus(status => {
      lastStatus = status; submission.application(status);
      const syncChanged = syncState(status).kind !== syncState(syncStatus).kind; syncStatus = status;
      if ((status.extensions?.history ?? null) !== history) { history = status.extensions?.history ?? null; renderEmpty(); }
      if (syncChanged && !stale) renderCount();
      diagnostics.update({localOwnerStatus:'open',sessionStatus:{phase:status.phase,canAuthor:status.canAuthor,connectedPeers:status.connectedPeers,history:status.extensions?.history??null,snapshotRejections:status.snapshotRejections?.length??0}});
      renderConnectionStatus();
    });
    stopAdmission?.();
    stopAdmission = session.extensions?.subscribe?.(message => { if (message?.topic === 'admission' && message.state) { admissionState = message.state; submission.admission(admissionState); renderConnectionStatus(); } });
    void session.extensions?.call?.('admission.state', []).then(next => { if (next) { admissionState = next; submission.admission(admissionState); renderConnectionStatus(); } }).catch(() => {});

    window.tendril.application.install(createApplicationBackend(session));
  window.tendril.signals.install(session.signals);
  window.tendril.transport.install(session);
  telemetry=mountDevTelemetry({session,runtime:window.tendril});
  unregisterFlush=registerLifecycleFlush(()=>telemetry.sendSnapshot());
    devices = mountDevices({ root: $('#devices'), session, pageUrl: configuration.page_url, storage, configuration });
    pageBranches = mountPageBranches({ root: $('#branches'), session, configuration });
    historyAdmission = mountHistoryAdmission({ root: $('#history-admission'), session });
    // Every current snapshot is persisted for the next launch's first paint.
    live = createLiveView(adoptedSnapshotReads(session), view => deriveNotes(view, { limit: shown + 1 }), { onError: viewError, persistKey: viewKey, storage: liveViewStorage(profileId) });
    live.subscribe(renderNotes);
    media=mountReviewedMedia({container:$('#media-panel'),session,runtime:window.tendril,inferenceParticipantKey:configuration.optionalAnalysisPeer,
      getContext:()=>live.snapshot?{revision:live.snapshot.revision,collection:'shared-notes'}:{viewCurrent:false},
      blocked:!submission.snapshot.canSubmit,prepareCommit:prepareEvidence,commit:commitEvidence,
      onVoiceDraft:text=>{$('#note').value=[$('#note').value,text].filter(Boolean).join('\n');retainEditor();}});
    window.appRequests=createSignalRequests(session,{peer:configuration.optionalAnalysisPeer});
    try { await live.ready({ timeoutMs: 30_000 }); } catch (error) { viewError(error); }
    window.tendril.ready();
    if ($('#operation-id').value) void inspect().catch(report);
  } catch (error) { $('#connection-status').textContent = `Local session could not open: ${error.message}. Retain this browser profile and original work.`; $('#reconnect').hidden = false; }
}
$('#reconnect').addEventListener('click', () => { if (session) location.reload(); else void connect(); });
// Stale-while-revalidate first paint: this device's last snapshot (IndexedDB), before the Worker opens.
void persistedSnapshot(viewKey, profileId).then(saved => { if (saved && !live?.snapshot) renderNotes(saved); });
let shutDown = false;
function shutdown() { if (shutDown) return; shutDown = true; stopOperationObservation(); telemetry?.close(); unregisterFlush?.(); media?.close(); window.appRequests?.close(); live?.close(); stopAdmission?.(); devices?.close(); pageBranches?.close(); historyAdmission?.destroy(); void attachment?.detach().catch(() => {}); }
window.addEventListener('pagehide', event => { stopOperationObservation(); retainEditor(); if (event.persisted) void attachment?.suspend().catch(report); else shutdown(); });
// A removal wipe (or "Sign out and remove") replaces this document: stop every view and listener first.
window.tendril?.local?.onClose?.(shutdown);
// Resume re-sends status and one change notice, so the live view re-derives by itself.
window.addEventListener('pageshow', event => { if (event.persisted) void attachment?.resume().then(() => { observeSelectedOperation(); }).catch(report); });
void connect();

// Media is staged only after an explicit reviewed Save (or separately consented
// analysis). Its exact semantic intent is retained before dispatch, like edits.
async function prepareEvidence({candidate,reviewed,operationId,signal}) {
 signal.throwIfAborted();const text=reviewed.text?.trim();if(!text||text.length>2000)throw Error('Review an observation of 1–2000 characters');
 let source=reviewed.source;
 if(!source){const bytes=new Uint8Array(await candidate.blob.arrayBuffer());signal.throwIfAborted();const reference=await session.content.put(bytes,{mediaType:candidate.type,signal});source={candidateId:candidate.id,sha256:candidate.sha256,reference};}
 if(source.candidateId!==candidate.id||source.sha256!==candidate.sha256||source.reference.applicationId!==session.applicationId)throw Error('Reviewed content belongs to another candidate or application');
 const capturedRevision=JSON.stringify(candidate.context?.revision??{viewCurrent:false});if(capturedRevision.length>16384)throw Error('Captured revision exceeds the reviewed input bound');
 const intent={operationId,command:'addEvidence',input:{noteId:operationId,text,source,capturedRevision}};intents[operationId]=intent;save('intents',intents);save('selected-operation',operationId);$('#operation-id').value=operationId;submission.update({selected:operationId,pending:intent,observed:null});
}
async function commitEvidence({candidate,reviewed,operationId,signal}) {
 signal.throwIfAborted();const intent=intents[operationId];if(intent?.command!=='addEvidence'||intent.input.source.candidateId!==candidate.id||intent.input.source.sha256!==candidate.sha256||intent.input.text!==reviewed.text.trim())throw Error('Inspect the original prepared evidence intent');
 const done=submission.begin('submit');try{const previous=await session.operations.get(operationId),operation=previous?await session.operations.retry(operationId):await session.command(intent.command,intent.input,{operationId});const inspection=await operation.inspect();showFacts(inspection);observeSelectedOperation();diagnostics.update({lastStoredOperationId:operationId});return{stored:true,operationId,materialized:inspection.materialized};}finally{done();}
}
