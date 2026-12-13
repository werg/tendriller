import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { compileNativeRust } from "../../docs/tutorial/shared/helpers/native-rust.mjs";
import { linkStep } from "../../docs/tutorial/shared/helpers/step-link.mjs";

// A one-page Wasm reducer that paints a 96 × 72 framebuffer.
const RUST_STARTER_SOURCE = `#![no_std]

use core::panic::PanicInfo;
use core::ptr;

#[panic_handler]
fn panic(_info: &PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

#[no_mangle]
pub extern "C" fn step(action: i32, x: i32, y: i32) {
    for row in 0..72u32 {
        for column in 0..96u32 {
            let red = (column.wrapping_mul(2).wrapping_add(x as u32)) & 255;
            let green = (row.wrapping_mul(3).wrapping_add(y as u32)) & 255;
            let blue = (64u32.wrapping_add(action as u32)) & 255;
            let rgba = 0xff000000 | (blue << 16) | (green << 8) | red;
            let address = ((row * 96 + column) * 4) as usize;
            // The first 96 × 72 × 4 bytes of imported Wasm memory are the framebuffer.
            unsafe { ptr::write_volatile(ptr::without_provenance_mut::<u32>(address), rgba) };
        }
    }
}
`;

const sysroot = process.env.TENDRIL_RUST_SYSROOT ?? join(
  homedir(), ".rustup", "toolchains", "1.94.1-x86_64-unknown-linux-gnu",
);
const hasRustSysroot = existsSync(sysroot);

test("native Rust compiles the immutable starter to a one-page Wasm reducer", { skip: !hasRustSysroot && `Rust sysroot not installed at ${sysroot}` }, async () => {
  const source = RUST_STARTER_SOURCE;
  const first = await compileNativeRust({ source, sysroot });
  assert.equal(first.compiler, "rustc 1.94.1 (e408947bf 2026-03-25)");
  assert.equal(first.sourceSha256, createHash("sha256").update(source).digest("hex"));
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1 });
  const { module, instance } = await WebAssembly.instantiate(first.wasm, { env: { memory } });
  assert.deepEqual(WebAssembly.Module.imports(module), [{ module: "env", name: "memory", kind: "memory" }]);
  assert.equal(instance.exports.step(10, 3, 2), undefined);
  assert.deepEqual([...new Uint8Array(memory.buffer, 0, 4)], [3, 2, 74, 255]);
  assert.deepEqual([...new Uint8Array(memory.buffer, (96 * 72 - 1) * 4, 4)], [193, 215, 74, 255]);
  assert.equal(WebAssembly.validate(linkStep(first.wasm, 96 * 72 * 4)), true);
  const rebuilt = await compileNativeRust({ source, sysroot });
  assert.deepEqual(rebuilt.wasm, first.wasm);
});

test("native Rust refuses host file reads and a reducer of the wrong type", { skip: !hasRustSysroot && `Rust sysroot not installed at ${sysroot}` }, async () => {
  await assert.rejects(compileNativeRust({
    source: RUST_STARTER_SOURCE + '\nconst HOST: &[u8] = include_bytes!("/etc/passwd");\n',
    sysroot,
  }), /couldn.t read.*\/etc\/passwd/u);
  await assert.rejects(compileNativeRust({
    source: RUST_STARTER_SOURCE.replace('action: i32', 'action: i64'),
    sysroot,
  }), /Expected scalar Wasm/u);
});

test("native Rust honors cancellation before compilation", async () => {
  const signal = AbortSignal.abort();
  await assert.rejects(compileNativeRust({ source: RUST_STARTER_SOURCE, sysroot, signal }), {
    name: "AbortError",
  });
});

test('a signed Rust request produces a labelled package and a metered first frame', { skip: !hasRustSysroot && `Rust sysroot not installed at ${sysroot}` }, async t=>{
  const {createLog,createLogIdentity,LogApplicationSession,LogService}=await import('@chronolog/peer-session/log-service');
  const {MemoryBytesStore}=await import('@chronolog/peer-session/kernel');
  const {bindPageTopics,pageLogDomains}=await import('../../session/log-page.mjs');
  const {createOsBridge}=await import('../../session/os-bridge.mjs');
  const {imports,topics}=await import('../../docs/tutorial/templates/desktop/domain.mjs');
  const {serveBuildRequests}=await import('../../docs/tutorial/shared/helpers/native-build.mjs');
  const {loadPackage}=await import('../../docs/tutorial/templates/desktop/portable-apps.mjs');
  const {grantStep,auditStep}=await import('../../docs/tutorial/templates/desktop/step-grants.mjs');
  const {submitStep,readStep}=await import('../../docs/tutorial/templates/desktop/step-program.mjs');
  const host=new LogService({identity:createLogIdentity(),store:new MemoryBytesStore()});
  const identity=createLogIdentity();
  const genesis=await createLog(host,{creator:identity,watermarkLagMs:0,domains:pageLogDomains({topics:{...topics,'os/desktop':{domain:'os'}},privateLog:false})});
  const app=await LogApplicationSession.open({host,identity,genesis,store:new MemoryBytesStore(),syncIntervalMs:0,derive:{policy:{mode:'execute'},attest:true}});
  t.after(()=>app.close());
  await app.sync();
  await bindPageTopics(app,{cas:app.cas,topics,imports});
  const os=createOsBridge(app);
  const read=()=>app.query('wm',{query:'wm',arguments:{}});
  async function send(command,args){
    const res=await (await app.submit({domain:'os',updates:[{topic:'wm',command,input:{command,arguments:args}}]})).finalized();
    assert.equal(res.outcome,'accepted',res.rejectionCode);
  }
  const errors=[];
  const provider=serveBuildRequests({session:app,os,compilers:new Map([['rust',options=>compileNativeRust({...options,sysroot})]]),onError:e=>errors.push(e.message)});
  t.after(()=>provider.close());
  await send('requestBuild',{name:'pixels',title:'Pixels',language:'rust',source:RUST_STARTER_SOURCE,
    display:{width:96,height:72,stateBytes:0,buttons:['Step']}});
  for(let n=0;n<200 && !(await read()).packages['pkg-pixels'] && !errors.length;n++)
    await new Promise(resolve=>setTimeout(resolve,50));
  assert.deepEqual(errors,[]);
  const pkg=(await read()).packages['pkg-pixels'];
  assert.equal(pkg.derivation.authority,'release-publisher');
  const {bytes}=await loadPackage(os,pkg);
  await grantStep(app,bytes);
  const id='first';
  await send('openWindow',{id,kind:'gui',appName:pkg.name,build:pkg.build});
  await submitStep(app,(await read()).windows[id],'host',[0,0,0]);
  const point=(await read()).windows[id].points[0];
  const frame=await readStep(app,{id},point);
  assert.deepEqual([...frame.slice(0,4)],[0,0,64,255]);
  assert.ok(point.execution.usage.wasmOps>0);
  assert.equal((await auditStep(app,{id,point:point.id})).digest,point.digest);
});
