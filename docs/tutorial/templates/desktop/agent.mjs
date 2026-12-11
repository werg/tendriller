import { openNativePage } from '@tendriller/kit/native-page';
import { importWasmOs } from '@tendriller/kit/helpers/wasm-os-setup';
import { definition, imports, topics } from './domain.mjs';
export { definition, imports, topics };

export async function openPage(context) {
  const owner = await openNativePage(context, { definition, imports, topics, derive: 'submitters' });
  let driver = null;
  let httpGateway = null;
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
      const { createHttpGateway } = await importWasmOs('http.mjs', { callerDir: import.meta.dirname });
      httpGateway = createHttpGateway(owner.app, {
        osName: 'desktop',
        procTopic: 'procs',
        approve: req => {
          try {
            const origin = new URL(String(req?.url ?? '')).origin;
            return allowOrigins.includes(origin);
          } catch {
            return false;
          }
        },
        onError: () => {},
      });
      httpGateway.start();
    } catch { /* http gateway optional */ }
  }
  const origClose = owner.close.bind(owner);
  owner.close = async (...args) => {
    httpGateway?.stop();
    driver?.stop();
    return origClose(...args);
  };
  return owner;
}
