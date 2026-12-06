import { createEffectDispatcher, type EffectOwner, type EffectSink, type VerifiedEffectRelease } from '../effects.mjs';
import { NativeBytesStore } from '@chronolog/peer-session/native';
import type { ApplicationSession } from '@chronolog/peer-session';
import type { WorkerApplicationSession } from '@chronolog/peer-session/browser';
import { connectApplicationOwner } from '@chronolog/peer-session/browser';
import { createCollaborationClient, createViewStore, mountParticipantPanel, captureCollaborationReader, type ParticipantEntry } from '../index.mjs';
import { attachNativeSession } from '../../session/native.mjs';
import { serveBrowserOwner } from '../../session/worker.mjs';
declare const native: ApplicationSession;
declare const attached: WorkerApplicationSession;
const nativeAttachment=await attachNativeSession({directory:'private-owner',token:'credential',connect:connectApplicationOwner,
  applicationId:'application'});
const canonicalOperation:string=nativeAttachment.session.scopeOperationId('local-operation');void canonicalOperation;
// @ts-expect-error the supervisor binding namespace cannot be replaced
nativeAttachment.session.scopeOperationId=()=> 'forged';
serveBrowserOwner({load:async()=>({profileId:'retained',openSession:async()=>({session:native})})});
const nativeClient=createCollaborationClient({session:native});
const attachedClient=createCollaborationClient({session:attached});
const generated=await attachedClient.request({kind:'review',title:'Review',input:null,target:{kind:'signer',deviceId:'key'},slots:[]});
const interactionId:string=generated.identities.interactionId;
await attachedClient.waitForOutcome(interactionId);
// @ts-expect-error generated identity metadata is immutable
generated.identities.interactionId='replacement';
// @ts-expect-error the exact submitted input is readonly
generated.submission.input.interactionId='replacement';
const snapshot=await attachedClient.snapshot();
const reader=await captureCollaborationReader(attached),taskPage=await reader.tasks({limit:8,eligibleSigner:'key',state:'open'});
const cursor:string|null=taskPage.value.page.nextCursor;void cursor;
const acceptedResult=taskPage.value.acceptedResults[0];
if(acceptedResult){const disposition:'accepted'=acceptedResult.disposition;void disposition;
  // @ts-expect-error current accepted summaries deliberately omit full content
  void acceptedResult.content;}
await reader.thread({threadId:'thread',limit:16});await reader.close();
await attachedClient.results({taskId:'task',disposition:'superseded'});
const ownReader=await nativeClient.capture();await ownReader.close();
// @ts-expect-error thread pagination requires an exact thread identity
await attachedClient.thread({limit:16});
const reference=snapshot.value.tasks[0]?.operation;
if(reference){const proposal:string=reference.opId;const author:string=reference.author;await nativeClient.inspectOperation(reference);void proposal;void author;}
const store=createViewStore<{text:string}>({storage:localStorage,applicationId:'app',profileId:'profile',viewId:'view'});
// @ts-expect-error actor provenance cannot be omitted
await nativeClient.inspectOperation({applicationId:'app',operationId:'operation'});
store.writeDraft({text:'hello'});const text:string|undefined=store.readDraft()?.text;void text;
const people:ParticipantEntry[]=[{deviceId:'key',authorized:true,kind:'person'}];
mountParticipantPanel({container:document.body,participants:people,onSelect:participant=>{const available:boolean=participant.canRequest;void available;}});
declare const effectOwner:EffectOwner, sink:EffectSink, release:VerifiedEffectRelease;
const effectStore=await NativeBytesStore.open('separate-effects.db');
const effects=createEffectDispatcher({store:effectStore,owner:effectOwner,sink});
await effects.execute({release});
// @ts-expect-error a history-inclusion flag is not an source-settled release handle
await effects.execute({release:{finalized:true}});
await effects.list({status:'outcomeUnknown',limit:20});
await effectStore.close();
// @ts-expect-error request policy is a closed domain contract
await attachedClient.request({kind:'review',title:'Review',input:null,target:{kind:'signer',deviceId:'key'},slots:[],responsePolicy:'all-connected-tabs'});
// @ts-expect-error claims do not accept an arbitrary operation reference as an epoch
await attachedClient.claim({taskId:'task',slotId:'slot',expectedEpoch:'latest'});

const locallyStored:boolean=generated.stored;
const current=await generated.inspect();const signedProposal:string=current.opId;
const materialized=await generated.materialized();const digest:string=materialized.revision.digest;
const coverage=await generated.retained();const finalized=await generated.finalized();
// @ts-expect-error there is no ambiguous applied alias
await generated.applied();
// @ts-expect-error there is no ambiguous shared alias
await generated.shared();
// @ts-expect-error revisions do not contain a global ordering head
materialized.revision.generation;
void locallyStored;void signedProposal;void digest;void coverage;void finalized;

const witness = await attached.createWitness({queries:[{topic:'events',input:{query:'notes',arguments:null}}]});
if(witness.kind==='created'){const witnessId:string=witness.id;void witnessId;}
