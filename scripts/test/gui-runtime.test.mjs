import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GUI_CHECKPOINT_LIMIT, guiCommand, guiFingerprint, guiReplayPlan, replayGuiCommand,
} from '../../docs/tutorial/shared/helpers/gui-runtime.mjs';
import { planAction, reconstruct } from '../../docs/tutorial/templates/desktop/app-actions.mjs';
import { encode, decodePoint } from '../../docs/tutorial/templates/desktop/app-saves.mjs';

const bytes = value => new TextEncoder().encode(JSON.stringify(value));
const observation = 'a'.repeat(64);
const predecessor = { id: 'initial', path: '/' };
const successor = action => ({ id: 'changed', parent: predecessor.id, path: '/', action });

for (const [app, title, command] of [
  ['fifteen', 'Fifteen', ['slide', 12]],
  ['qt', 'Qt Robot Arm', ['Switch to dark mode', 'Set rotation 1 to -33°']],
]) {
  test(`${title} actions plan and replay against the same observed checkpoint`, async () => {
    const action = await planAction({ id: app, title }, {
      executable: true, command, observed: observation, summary: 'Make a change',
    }, title, bytes({}), predecessor);
    assert.equal(action.kind, 'input');
    assert.equal(action.summary, 'Make a change');
    assert.equal(action.verdict, 'pending');
    assert.deepEqual(action.command, command);
    assert.notEqual(action.command, command);

    const plan = guiReplayPlan(predecessor, successor(action));
    const view = { async request(...args) {
      assert.deepEqual(args, ['perform', null, observation, command]);
      return { restored: true, observed: observation };
    } };
    assert.equal((await replayGuiCommand(view, plan)).observed, observation);
    view.request = async () => ({ restored: true, observed: 'b'.repeat(64) });
    await assert.rejects(replayGuiCommand(view, plan), /different result/);
    view.request = async () => ({ restored: false, observed: observation });
    await assert.rejects(replayGuiCommand(view, plan), /rejected/);
  });
}

test('an unsafe or incomplete command cannot advance the replica', async () => {
  const action = { kind: 'input', observed: observation, command: ['slide', 12] };
  const point = successor(action);
  for (const candidate of [
    undefined, { ...point, parent: 'other' }, { ...point, path: '/different' },
    successor({ ...action, observed: 'missing' }), successor({ ...action, kind: 'snapshot' }),
    successor({ ...action, command: ['slide', Infinity] }),
    successor({ ...action, command: ['slide', { x: 4 }] }),
    successor({ ...action, command: ['slide', '🟪'.repeat(600)] }),
  ]) assert.equal(guiReplayPlan(predecessor, candidate), null);
  assert.equal(guiCommand(['slide', , 12]), null);
  const result = await planAction({ id: 'fifteen' }, { ...action, executable: false }, 'Checkpoint', bytes(1), predecessor);
  assert.equal(result.kind, 'snapshot');
  assert.equal(result.command, null);
});

test('a structured project edit reconstructs exactly and retains a separately checked checkpoint', async () => {
  const app = { id: 'art', project: 'json', title: 'Piskel' };
  const project = { piskel: { fps: 12, layers: [{ name: 'Sprite', data: '•••'.repeat(512) }] } };
  const original = bytes({ project, primary: '#000000', frame: 0, layer: 0 });
  const edited = bytes({ project, primary: '#8844ff', frame: 0, layer: 0 });
  const previous = { ...predecessor, length: original.length };
  const action = await planAction(app, undefined, 'Save sprite', edited, previous, async () => original);
  const digest = await guiFingerprint(edited);
  assert.equal(action.kind, 'edit');
  assert.equal(action.verdict, 'exact');
  assert.match(action.summary, /Ink.*#8844ff/);
  assert.deepEqual(await reconstruct(original, action.command, digest), edited);
  await assert.rejects(reconstruct(original, action.command, '0'.repeat(64)), /did not match/);

  const { blob, gzip } = await encode(edited);
  const retained = { gzip, digest, size: blob.size, length: edited.byteLength };
  assert.deepEqual(await decodePoint(blob, retained), edited);
  await assert.rejects(decodePoint(blob, { ...retained, digest: '0'.repeat(64) }), /integrity/);
  await assert.rejects(decodePoint(blob, { ...retained, length: GUI_CHECKPOINT_LIMIT + 1 }), /size/);
  await assert.rejects(decodePoint(blob, { ...retained, length: edited.byteLength - 1 }), /length/);
  await assert.rejects(decodePoint(blob, { ...retained, size: blob.size - 1 }), /missing/);
  await assert.rejects(encode(new Uint8Array()), /size/);
});

const { reconcileGuiCheckpoint, mergeGuiText, guiRecoveryBasis, guiSameProject, guiCheckpointFormat, guiSameCheckpoint } = await import('../../docs/tutorial/shared/helpers/gui-reconcile.mjs');
const { compareGuiSuccessors } = await import('../../docs/tutorial/shared/helpers/gui-runtime.mjs');
const { writePoint } = await import('../../docs/tutorial/templates/desktop/shared-points.mjs');
const unpack = payload => JSON.parse(new TextDecoder().decode(payload));

const black = [0,0,0,255], red = [255,0,0,255], blue = [0,0,255,255], clear = [0,0,0,0];
// Test codec: a PNG signature and dimensions followed by raw RGBA. Chromium
// integration tests exercise the real image decoder and encoder instead.
const packedPixels = (pixels,width=2,height=1) => {
  const png = Buffer.alloc(24 + pixels.length);
  png.writeUInt32BE(0x89504e47,0);
  png.writeUInt32BE(0x0d0a1a0a,4);
  png.writeUInt32BE(13,8);
  png.write('IHDR',12,'ascii');
  png.writeUInt32BE(width,16);
  png.writeUInt32BE(height,20);
  png.set(pixels,24);
  return png;
};
const pngUrl = (pixels,width,height) => 'data:image/png;base64,' + packedPixels(pixels,width,height).toString('base64');
const pngPixels = url => [...Buffer.from(url.split(',')[1],'base64').subarray(24)];
const sprite = (pixels, options = {}) => ({
  version:1, frame:0, layer:0, tool:'pen', primary:options.ink ?? '#000',
  project:{modelVersion:2,piskel:{ name:'Sprite',description:'Original',fps:options.fps ?? 12,
    width:2,height:1,layers:[JSON.stringify({name:'Layer 1',opacity:1,frameCount:1,
      chunks:[{layout:[[0]],base64PNG:pngUrl(pixels.flat())}],
    })] }},
});
const fakePng = {
  decode: async url => Uint8ClampedArray.from(pngPixels(url)),
  encode: async (pixels,width,height) => pngUrl(pixels,width,height),
};
const spritePixels = state => pngPixels(JSON.parse(state.project.piskel.layers[0]).chunks[0].base64PNG);
const artMerge = (base,mine,theirs) => reconcileGuiCheckpoint(bytes(base),bytes(mine),bytes(theirs),{pixels:fakePng});

test('Piskel reconciles separate pixels and fields and undoes only the chosen edit', async () => {
  const base = sprite([clear,clear]);
  const mine = sprite([red,clear], {fps:8,ink:'#f00'});
  const theirs = sprite([clear,blue], {ink:'#00f'});
  const result = await artMerge(base,mine,theirs);
  assert.deepEqual(result.conflicts,[]);
  const merged = unpack(result.bytes);
  assert.deepEqual(spritePixels(merged),[...red,...blue]);
  assert.equal(merged.project.piskel.fps,8);
  assert.equal(merged.primary,'#00f');
  const inverse = unpack((await artMerge(merged,theirs,merged)).bytes);
  assert.deepEqual(spritePixels(inverse),[...clear,...blue]);
  assert.equal(inverse.project.piskel.fps,12);
  const later = sprite([black,blue], {fps:8});
  assert.match((await artMerge(merged,theirs,later)).conflicts[0],/1 overlapping pixel/);
});

test('Piskel refuses concurrent replacement of the same pixel, size changes and multiple frames', async () => {
  const base = sprite([clear,clear]);
  const mine = sprite([red,clear]);
  assert.match((await artMerge(base,mine,sprite([blue,clear]))).conflicts[0],/1 overlapping pixel/);
  const resized = sprite([clear,blue]); resized.project.piskel.width = 3;
  assert.match((await artMerge(base,mine,resized)).conflicts[0],/width.*geometry changed/);
  const multi = sprite([clear,blue]);
  const layer = JSON.parse(multi.project.piskel.layers[0]);
  multi.project.piskel.layers[0] = JSON.stringify({...layer,frameCount:2});
  assert.match((await artMerge(base,mine,multi)).conflicts[0],/frameCount.*geometry changed/);
});

test('text merge composes disjoint splices and refuses overlap and ambiguous insertions', async () => {
  assert.deepEqual(mergeGuiText('one two three','ONE two three','one two THREE'),{value:'ONE two THREE',conflict:false});
  assert.deepEqual(mergeGuiText('abc','aXbc','aYbc'),{value:'aYbc',conflict:true});
  assert.deepEqual(mergeGuiText('abc','aXc','aYc'),{value:'aYc',conflict:true});
  const scad = (first,second,quality) => ({version:1,project:{params:{activePath:'/a.scad',quality,sources:[
    {path:'/a.scad',content:first},{path:'/b.scad',content:second},
  ]},view:{layout:{mode:'multi'}}}});
  const base = scad('cube(1);','sphere(1);',1);
  const mine = scad('cube(2);','sphere(1);',1);
  const theirs = scad('cube(1);','sphere(2);',2);
  const result = await reconcileGuiCheckpoint(bytes(base),bytes(mine),bytes(theirs));
  assert.deepEqual(unpack(result.bytes),scad('cube(2);','sphere(2);',2));
  const changedPaths = structuredClone(theirs); changedPaths.project.params.sources.reverse();
  const refused = await reconcileGuiCheckpoint(bytes(base),bytes(mine),bytes(changedPaths));
  assert.deepEqual(refused,{conflicts:['/project/params/sources · Collection identities changed']});
});

test('unfamiliar checkpoints merge their stored structure, plain text, or standalone PNG without an app identity', async () => {
  const base = {title:'Annotated record', detail:'quiet sky above', slots:[{id:'a',n:1},{id:'b',n:2}]};
  const mine = {title:base.title,detail:'bright sky above',slots:[{id:'a',n:7},{id:'b',n:2}]};
  const theirs = {title:base.title,detail:'quiet sky below',slots:[{id:'a',n:1},{id:'b',n:8}]};
  const merged = await reconcileGuiCheckpoint(bytes(base),bytes(mine),bytes(theirs));
  assert.deepEqual(unpack(merged.bytes),{...base,detail:'bright sky below',slots:[{id:'a',n:7},{id:'b',n:8}]});
  const text = value => new TextEncoder().encode(value);
  const raw = await reconcileGuiCheckpoint(text('quiet sky above'),text('bright sky above'),text('quiet sky below'));
  assert.equal(new TextDecoder().decode(raw.bytes),'bright sky below');
  const images = [[...clear,...clear],[...red,...clear],[...clear,...blue]].map(value => packedPixels(value));
  assert.equal(guiCheckpointFormat(images[0]),'png');
  const raster = await reconcileGuiCheckpoint(...images,{pixels:fakePng});
  assert.deepEqual([...raster.bytes.subarray(24)],[...red,...blue]);
});

test('classification and structural guards refuse opaque bytes, format changes, and ambiguous collections', async () => {
  assert.equal(guiCheckpointFormat(Uint8Array.of(0xff,0x01,0x02)),null);
  assert.equal(guiCheckpointFormat(bytes({check:42})),'json');
  const changed = await reconcileGuiCheckpoint(bytes({mode:1}),bytes({mode:2}),new TextEncoder().encode('plain note'));
  assert.deepEqual(changed,{conflicts:['Unsupported or changed checkpoint format']});
  const ambiguous = await reconcileGuiCheckpoint(bytes({slots:[{n:1},{n:2}]}),bytes({slots:[{n:7},{n:2}]}),bytes({slots:[{n:1},{n:3}]}));
  assert.deepEqual(ambiguous,{conflicts:['/slots · Collection has no stable item identities']});
  const binary = 'a'.repeat(300);
  const opaque = await reconcileGuiCheckpoint(bytes({binary}),bytes({binary:'b'.repeat(300)}),bytes({binary:'c'.repeat(300)}));
  assert.deepEqual(opaque,{conflicts:['/binary · Opaque value changed on both branches']});
  const serialized = bytes({layer:'{"name":"Ink","opacity":1}'});
  assert.equal(await guiSameCheckpoint(serialized,bytes({layer:'{"opacity":1,"name":"Ink"}'})),true);
  assert.equal(await guiSameCheckpoint(serialized,bytes({layer:{name:'Ink',opacity:1}})),false);
});

test('DOM control projections merge by stable address and refuse reordered controls', async () => {
  const project = (left,right) => ({format:'tendriller-control-surface/v1',controls:[
    {address:'main/left',kind:'checkbox',value:left}, {address:'main/right',kind:'checkbox',value:right},
  ]});
  const base = project(false,false), mine = project(true,false), theirs = project(false,true);
  const merged = await reconcileGuiCheckpoint(bytes(base),bytes(mine),bytes(theirs));
  assert.deepEqual(unpack(merged.bytes),project(true,true));
  theirs.controls.reverse();
  assert.deepEqual((await reconcileGuiCheckpoint(bytes(base),bytes(mine),bytes(theirs))).conflicts,
    ['/controls · Collection identities changed']);
});

test('verification detects a divergent successor and a refusal that changes state', async () => {
  const a = 'a'.repeat(64), b = 'b'.repeat(64), c = 'c'.repeat(64);
  const steps = [{label:'Advance',command:['go']},{label:'Refuse',command:['bad'],rejection:'illegal'}];
  const replica = (next, afterRefusal) => ({ async request(type, _, _expected, command) {
    if (type === 'save') return {action:{observed:afterRefusal}};
    if (command[0] === 'bad') throw Error('illegal');
    return {restored:true,observed:next};
  } });
  assert.deepEqual(await compareGuiSuccessors(replica(b,b),replica(b,b),steps,a),{checks:['Advance','Refuse']});
  const divergent = await compareGuiSuccessors(replica(c,c),replica(b,b),steps,a);
  assert.deepEqual(divergent.checks,[]);
  assert.equal(divergent.mismatch.label,'Advance');
  assert.equal(divergent.mismatch.replay.observed,c);
  const changed = await compareGuiSuccessors(replica(b,c),replica(b,c),steps,a);
  assert.deepEqual(changed.checks,['Advance']);
  assert.equal(changed.mismatch.label,'Refuse');
  assert.equal(changed.mismatch.replay.result,'rejected');
});

test('a stale finalized shared save cannot succeed on a provisional acceptance', async () => {
  const writes = [];
  const options = {
    os:{}, session:{ async submit(update) {
      writes.push(update);
      return { materialized:async () => ({outcome:'accepted'}),
        finalized:async () => ({outcome:'rejected',rejectionCode:'wm:gui_stale'}) };
    } },
    win:{id:'win',build:'a'.repeat(64)},branch:{head:'first',entries:[]},
    bytes:bytes({source:'before'}),label:'Edit',parent:'first',route:'/',action:{summary:'Edit'},
    tabId:'tab',closed:()=>false,id:'edit-123',settle:true,
  };
  await assert.rejects(writePoint(options),error => error.rejected === true && error.code === 'wm:gui_stale');
  assert.equal(writes[0].operationId,'gui.edit-123');
  assert.equal(writes[0].updates[1].input.arguments.base,'first');
  let reminders = 0, submissions = 0;
  options.session.submit = async () => {
    submissions++;
    return { finalized: async ({timeoutMs}) => {
      assert.equal(timeoutMs,46000);
      await new Promise(resolve => setTimeout(resolve,30));
      return {outcome:'accepted'};
    } };
  };
  const saved = await writePoint({...options,noticeMs:1,onPending:()=>{reminders++}});
  assert.equal(reminders,1);
  assert.equal(submissions,1);
  assert.equal(saved.id,options.id);
  options.session.submit = async () => ({finalized:() => new Promise(()=>{})});
  await assert.rejects(writePoint({...options,settleMs:1}),error => error.code === 'wm:gui_pending' && !error.rejected);
});

test('a reopened recovery can only merge through its retained original ancestor', () => {
  const base = {id:'base',path:'/'};
  const head = {id:'next',path:'/'};
  const mine = {id:'local',path:'/'};
  const shared = {id:'studio',app:'art',build:'sha',entries:[base,head]};
  const recovered = {app:'art',build:'sha',entries:[mine],recovery:{window:'studio',task:{
    scope:'room',basis:{build:'sha',point:'base'},intent:{route:'/'},
  }}};
  assert.deepEqual(guiRecoveryBasis(structuredClone(recovered),shared,'room'),{base,head,mine});
  assert.throws(() => guiRecoveryBasis(recovered,{...shared,entries:[head]},'room'), /original shared checkpoint is unavailable/);
  assert.throws(() => guiRecoveryBasis(recovered,shared,'different-room'), /original shared application/);
});

test('a guest that rewrites project key order has the same document, while ordered data still differs', () => {
  const before = bytes({version:1, project:{sources:['a','b'], active:1}});
  const reopened = bytes({project:{active:1,sources:['a','b']},version:1});
  const reordered = bytes({project:{active:1,sources:['b','a']},version:1});
  assert.notDeepEqual(reopened,before);
  assert.equal(guiSameProject(before,reopened),true);
  assert.equal(guiSameProject(before,reordered),false);
});

test('all bundled puzzle interpreters offer reversible probes and projects use validated document permutations',async()=>{
  const {catalog}=await import('../../docs/tutorial/templates/desktop/gui-catalog.mjs');
  const {probesAvailable,successorSteps}=await import('../../docs/tutorial/templates/desktop/app-actions.mjs');
  const {documentProcess}=await import('../../docs/tutorial/templates/desktop/gui-experiments.mjs');
  const puzzles=catalog.filter(app=>app.runtime==='puzzle');
  assert.equal(puzzles.length,40);
  for(const app of puzzles){
    assert.ok(probesAvailable(app));
    if(app.id!=='fifteen')assert.deepEqual(successorSteps(app).map(s=>s.command),[['menu','undo'],['menu','redo']]);
  }
  const base=bytes({x:1,y:2}),first=bytes({x:3,y:2}),last=bytes({x:3,y:4});
  const seen=[];
  const proc=documentProcess('build',async data=>seen.push(unpack(data)));
  const compare=async end=>proc.experiment({checkpoint:{build:'build',state:base},
    actions:[{from:base,to:first},{from:first,to:end}],swap:true,capture:true,
    expected:await Promise.all([base,first,end].map(guiFingerprint))});
  const result=await compare(last);
  assert.equal(result.outcome,'matched');
  assert.deepEqual(seen,[{x:3,y:2},{x:3,y:4},{x:1,y:4},{x:3,y:4}]);
  await assert.rejects(compare(bytes({x:5,y:2})),/Overlapping edits/);
});

test('the replay lab shares one anchored class result and keeps private inputs off the wire', async()=>{
  const {replayLab}=await import('../../docs/tutorial/templates/desktop/replay-lab.mjs');
  const sent=[], store=new Map();
  const session={identity:{publicKey:'actor'},readView:async()=>({query:async()=>sent.length?[[2,3,1]]:[],release(){}}),
    submit:async op=>{sent.push(op);return {finalized:async()=>({outcome:'accepted'})}}};
  const trials=replayLab({session,processStorage:{storage:{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)}},canWrite:()=>true});
  for(const isLocal of [false,true]){
    const lab=trials({id:isLocal?'private':'shared',isLocal});
    for(const id of ['one','two']){
      lab.submit({id,build:observation,type:'gui',point:id,pair:[3,2],raw:'sensitive'},async()=>({surface:'test',outcome:'matched'}));
      await lab.flush();
    }
    lab.close();
  }
  assert.equal(store.size,2);
  assert.equal(sent.length,1);
  assert.deepEqual(sent[0].updates[0].input.arguments,{id:'shared',build:observation,point:'one',row:[2,3,1]});
  assert.ok(!JSON.stringify([...store,...sent]).includes('sensitive'));
});

test('high trust follows private and demo defaults with a per-device override',async()=>{
  const {highTrust,intervening,rebasePreference}=await import('../../docs/tutorial/templates/desktop/rebase.mjs');
  const personal={access:'private'},shared={access:'write-anonymous'};
  assert.equal(highTrust({admission:personal}),true);
  assert.equal(highTrust({admission:shared}),false);
  assert.equal(highTrust({admission:shared,demo:true}),true);
  assert.equal(highTrust({admission:{...personal,paranoid:true}}),false);
  assert.equal(highTrust({preference:'strict',demo:true}),false);
  assert.equal(highTrust({preference:'unknown',demo:true}),false);
  const items=new Map(),storage={getItem:k=>items.get(k),setItem:(k,v)=>items.set(k,v)};
  const select={value:'auto'};
  rebasePreference(select,{},storage,'first',true);
  select.value='strict';select.onchange();
  assert.equal(rebasePreference({value:'auto'},{},storage,'first',true).enabled(),false);
  assert.equal(rebasePreference({value:'auto'},{},storage,'other',true).enabled(),true);
  assert.equal(intervening([{id:'a'},{id:'b',parent:'other'}],'a'),null);
  assert.equal(intervening([{id:'b',parent:'a'}],'a'),null);
});

test('high trust keeps remote changes outside a later edit and refuses ambiguous shapes',async()=>{
  assert.equal(mergeGuiText('abc','aXbc','aYbc',true).value,'aYXbc');
  assert.equal(mergeGuiText('abc','aXc','aYc',true).value,'aXc');
  assert.equal(mergeGuiText('abcd','aXd','aYcd',true).conflict,true);
  const base=sprite([clear,clear]), mine=sprite([red,clear],{fps:7}), other=sprite([blue,black],{fps:8});
  const merge=()=>reconcileGuiCheckpoint(bytes(base),bytes(mine),bytes(other),{ordered:true,pixels:fakePng});
  const merged=unpack((await merge()).bytes);
  assert.deepEqual(spritePixels(merged),[...red,...black]);
  assert.equal(merged.project.piskel.fps,7);
  other.project.piskel.width=3;
  assert.match((await merge()).conflicts[0],/geometry changed/);
});

test('desktop startup caches a bounded display index only and ignores corrupt storage', async () => {
  const { desktopIndex, canWarm } = await import('../../docs/tutorial/templates/desktop/startup.mjs');
  const storage=new Map();
  const index=desktopIndex({getItem:key=>storage.get(key),setItem:(key,v)=>storage.set(key,v)});
  index.record([{id:'first',title:'private project',kind:'terminal',secret:'data'},
    {id:'second',kind:'gui',appName:'fifteen'},...Array(90).fill({kind:'terminal',id:'a'})]);
  assert.equal(index.read().length,3);
  assert.deepEqual(index.read()[0],{id:'first',label:'Terminal'});
  assert.equal(index.read()[1].label,'Fifteen');
  assert.doesNotMatch([...storage.values()].join(''),/private project|secret/);
  storage.set([...storage.keys()][0],'{bad');
  assert.deepEqual(index.read(),[]);
  assert.equal(canWarm({size:512,visible:true,connection:{}}),true);
  assert.equal(canWarm({size:512,visible:true,connection:{saveData:true}}),false);
  assert.equal(canWarm({size:512,visible:false}),false);
  assert.equal(canWarm({size:5000000,visible:true}),false);
});
