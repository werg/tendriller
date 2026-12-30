// Every log this Worker opens runs its programs on the Worker's static QuickJS module: workerd compiles
// no WebAssembly at run time. Whatever opens a log imports this.
import { provideQuickJsWasm } from '@chronolog/peer-session/kernel';
import quickJsWasm from '@chronolog/peer-session/quickjs.wasm';

provideQuickJsWasm(async () => quickJsWasm);
