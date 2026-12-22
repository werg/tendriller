import assert from 'node:assert/strict';
import test from 'node:test';
import {
  draftPaths, canvasInputPolicy, terminalInputPolicy as terminalInputPolicyImpl, terminalPreviewBarrier, viewInputPolicy,
} from '../../docs/tutorial/templates/desktop/interaction-policy.mjs';
// The policy reads only what each case gives it.
const terminalInputPolicy = /** @type {(...args: any[]) => ReturnType<typeof terminalInputPolicyImpl>} */ (terminalInputPolicyImpl);

const draft = { barrier: false, flushVfs: false };
const commit = { barrier: true, flushVfs: false };
const write = { barrier: true, flushVfs: true };

test('Nano stages editing, Ctrl-X, save choice and filename edits until confirmation', () => {
  for (const appName of ['nano', '/pkg/nano', 'rnano']) {
    const input = (data, prompt) => terminalInputPolicy({ appName, data, prompt });
    const question = 'Save modified buffer?   ';
    const filename = 'File Name to Write: notes.txt';
    for (const chunk of ['text', 'n', '\r', '\x18', '\x0f', '\x03', 'hello\rworld']) assert.deepEqual(input(chunk), draft);
    for (const chunk of ['Y', 'y', '\x03', '\x18']) assert.deepEqual(input(chunk, question), draft);
    for (const chunk of ['n', '\x03', 'new.txt\rmore']) assert.deepEqual(input(chunk, filename), draft);
    for (const key of ['\r', '\n', '\r\n']) assert.deepEqual(input(key, filename), write);
    assert.deepEqual(input('\r', 'Write to File: another.txt'), write);
    assert.deepEqual(input('N', question), commit);
    assert.deepEqual(input('n', question), commit);
    assert.deepEqual(input('n', 'Save modified buffer?\nCancelled'), draft);
    assert.deepEqual(input('n', 'old Save modified buffer?'), draft);
    assert.deepEqual(input('n', 'Save modified bu'), draft);
    assert.deepEqual(input('no', question), draft);
  }
});

test('preview exit closes the draft even when Ctrl-X never asked a question', () => {
  for (const status of ['waiting', 'ready', 'yielded']) assert.equal(terminalPreviewBarrier({ status }), false);
  assert.equal(terminalPreviewBarrier(null), false);
  const exited = { status: 'exited', exitCode: 0 };
  assert.equal(terminalPreviewBarrier(exited), true);
  assert.equal(terminalPreviewBarrier({ status: 'killed' }), true);
});

test('POSIX REPL input flushes VFS on submit for all programs and commits without flush on interrupts', () => {
  for (const appName of ['bc', 'python', 'sqlite3', 'pi', 'unknown', undefined]) {
    const input = data => terminalInputPolicy({ appName, data });
    for (const chunk of ['1+1', 'n', '\x1b[A', '\x7f']) assert.deepEqual(input(chunk), draft);
    for (const chunk of ['\r', '\n', '1+1\r']) assert.deepEqual(input(chunk), write);
    for (const chunk of ['\x03', '\x04', '\x11', '\x1c']) assert.deepEqual(input(chunk), commit);
  }
});

test('canvas shapes and view edits remain drafts until clear, reset, export or explicit Done', () => {
  for (const type of ['polyline', 'circle', 'rect', 'line', 'undo', 'unknown']) assert.deepEqual(canvasInputPolicy({ type }), { barrier: false });
  assert.deepEqual(canvasInputPolicy({ type: 'clear' }), { barrier: true });
  for (const action of ['filter', 'sort']) assert.deepEqual(viewInputPolicy(action), { barrier: false, replaceKey: 'view:' + action });
  for (const action of ['reset', 'export_csv']) assert.deepEqual(viewInputPolicy(action), { barrier: true, replaceKey: undefined });
  assert.deepEqual(viewInputPolicy('edit'), { barrier: false, replaceKey: undefined });
});

test('Nano dependencies follow the working directory inside the mounted drive', () => {
  const paths = (...argv) => draftPaths({argv, cwd:'/mnt/shared/app'});
  assert.deepEqual(paths('/bin/nano','../a.txt','./b.txt','/mnt/other/c'),['/shared/a.txt','/shared/app/b.txt','/other/c']);
  assert.deepEqual(paths('nano','-w'),[]);
  assert.deepEqual(paths('bc','a.txt'),[]);
});

test('Nano offers a local exit choice only in a modified editing buffer', async () => {
  const {nanoEditor} = /** @type {any} */ (await import('../../docs/tutorial/templates/desktop/interaction-policy.mjs'));
  const editor = {header:' GNU nano 9.3   notes.txt  Modified ', prompt:'', footer:'^X Exit  ^R Read File', cursor:2,rows:24};
  assert.equal(nanoEditor(editor),true);
  assert.equal(nanoEditor({...editor,header:' GNU nano 9.3   notes.txt'}),false);
  assert.equal(nanoEditor({...editor,header:' GNU nano 9.3   notes.txt',typed:true}),true);
  for (const change of [{cursor:21},{header:'other'},{footer:'N No'},{prompt:'Search:'},{prompt:'Write to File: notes.txt'}])
    assert.equal(nanoEditor({...editor,...change}),false);
});

test('only echo-enabled canonical editing can postpone running a terminal preview', () => {
  const input = (data, /** @type {any} */ tty = {echo:true}, appName = 'python') => terminalInputPolicy({appName, data, tty});
  for (const appName of ['python','bc','/bin/python3','cat','custom-repl']) {
    for (const data of ['4',' + 2','\x7f','4+3\x7f2']) assert.deepEqual(input(data,{echo:true},appName),{...draft,deferPreview:true});
  }
  for (const tty of [{echo:false},{raw:true,echo:true},{echo:true,blockingStdin:false},{}]) assert.deepEqual(input('x',tty),draft);
  for (const data of ['\x1b[A','\x15','\t','Ω']) assert.deepEqual(input(data),draft);
  for (const data of ['\x03', '\x04']) assert.deepEqual(input(data), commit);
  for (const data of ['\r', 'x\n']) assert.deepEqual(input(data), write);
  assert.deepEqual(input('x',{echo:true},'nano'),draft);
});

test('both terminal front ends predict only on a recognized editor screen',async()=>{
  const {editorGrid}=await import('../../docs/tutorial/templates/desktop/interaction-policy.mjs');
  const lines=[' GNU nano 9.3   notes.txt','','','','^G Help','^X Exit'];
  const term={rows:6,buffer:{active:{baseY:2,cursorY:1,getLine:i=>({translateToString:()=>lines[i-2]})}}};
  assert.equal(editorGrid('/pkg/nano',term),true);
  assert.equal(editorGrid('private-input',term),false);
  lines[3]='Search:';
  assert.equal(editorGrid('nano',term),false);
  lines[3]='Save modified buffer?';
  assert.equal(editorGrid('rnano',term),false);
});

test('coalesced save keys use the same guarded interaction as individual keys',async()=>{
  const {nanoExitController}=/** @type {any} */ (await import('../../docs/tutorial/templates/desktop/nano-exit.mjs'));
  const lines=[' GNU nano 9.3   notes.txt  Modified','','','','^G Help','^X Exit'];
  const term={rows:6,buffer:{active:{baseY:0,cursorY:1,getLine:i=>({translateToString:()=>lines[i]})}}};
  for (const chunks of [['\x18','y','\r'],['\x18y','\r'],['\x18','Y\r'],['\x18y\r']]) {
    const saves=[];
    const exit=nanoExitController(term,()=>assert.fail('unexpected guest round trip'),{
      show(){},hide(){},transact:(action,name)=>saves.push([action,name]),
    });
    for(const chunk of chunks) assert.equal(exit.input(chunk),true);
    assert.deepEqual(saves,[['save','notes.txt']]);
  }
  const exit=nanoExitController(term,()=>assert.fail(),{show(){},hide(){},transact:()=>assert.fail()});
  assert.equal(exit.input('paste\x18y\r'),false);
  assert.equal(exit.input('\x18y\rmore'),false);
});
