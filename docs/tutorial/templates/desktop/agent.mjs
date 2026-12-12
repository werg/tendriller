import { openNativePage } from '@tendriller/kit/native-page';
import { importWasmOs } from '@tendriller/kit/helpers/wasm-os-setup';
import { createEffectRuntime } from '@tendriller/kit/helpers/effect-runtime';
import { definition, imports, topics } from './domain.mjs';
export { definition, imports, topics };

export async function openPage(context) {
  const owner = await openNativePage(context, { definition, imports, topics, derive: 'submitters' });
  let driver = null;
  let effectRuntime = null;
  try {
    const { createProcTreeDriver } = await importWasmOs('proc-tree.mjs', { callerDir: import.meta.dirname });
    driver = createProcTreeDriver(owner.app, {
      topic: 'procs',
      domain: 'os',
      busDrive: 'vfs',
      pollMs: null,
      onError: () => {},
    });
    driver.start();
  } catch { /* proc-tree driver optional if wasm-os not resolved */ }
  const allowOrigins = String(process.env.DESKTOP_HTTP_ALLOWLIST ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  if (allowOrigins.length > 0) {
    try {
      const { createEgressGateway } = await importWasmOs('http.mjs', { callerDir: import.meta.dirname });
      effectRuntime = createEffectRuntime(owner.app, {
        signal: context.signal,
        processHttp: {
          createEgressGateway,
          osName: 'desktop',
          procTopic: 'procs',
          approve: req => {
            try { return allowOrigins.includes(new URL(req.url).origin); }
            catch { return false; }
          },
        },
        onError: error => context.report({ effect: 'delivery', ...error }),
      });
      effectRuntime.start();
    } catch {
      context.report({ effect: 'startup', code: 'HTTP_GATEWAY_UNAVAILABLE' });
    }
  }
  // A participant can explicitly offer compute to one exact existing
  // window and build. No listener, discovery service or automatic grants.
  let provider;
  const target=process.env.CHRONOLOG_PROVIDER;
  if (target) {
    try {
      const match=/^([A-Za-z0-9._-]{1,64})@([a-f0-9]{64})$/.exec(target);
      if(!match) throw Error('Expected CHRONOLOG_PROVIDER=window@digest');
      const {offerNodeProvider}=await import('./node-provider.mjs');
      provider=await offerNodeProvider({session:owner.app,id:match[1],build:match[2]});
    } catch (error) {
      console.error('Provider unavailable:',error.message);
    }
  }
  let builds;
  const sysroot=process.env.CHRONOLOG_RUST_SYSROOT;
  if(sysroot){
    const {serveBuildRequests}=await import('@tendriller/kit/helpers/native-build');
    const {compileNativeRust}=await import('@tendriller/kit/helpers/native-rust');
    const {createOsBridge}=await import('@tendriller/core/os-bridge');
    builds=serveBuildRequests({session:owner.app,os:createOsBridge(owner.app),
      compilers:new Map([['rust',options=>compileNativeRust({...options,sysroot})]])});
  }
  const origClose = owner.close.bind(owner);
  owner.close = async (...args) => {
    builds?.close();
    await provider?.close().catch(error=>console.error(error.message));
    await effectRuntime?.close();
    driver?.stop();
    return origClose(...args);
  };
  return owner;
}
