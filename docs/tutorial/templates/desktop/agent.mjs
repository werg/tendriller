import { openNativePage } from '@tendriller/kit/native-page';
import { importWasmOs } from '@tendriller/kit/helpers/wasm-os-setup';
import { definition, imports, topics } from './domain.mjs';
export { definition, imports, topics };

export async function openPage(context) {
  const owner = await openNativePage(context, { definition, imports, topics, derive: 'submitters' });
  let driver = null;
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
  const origClose = owner.close.bind(owner);
  owner.close = async (...args) => {
    driver?.stop();
    return origClose(...args);
  };
  return owner;
}
