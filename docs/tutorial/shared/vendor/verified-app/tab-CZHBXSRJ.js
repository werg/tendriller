import"./tab-C55O5C53.js";import{a as Q,c as L}from"./tab-Z6GUGPEY.js";import"./tab-7SMWOQMF.js";import{I as V,M as B,O as U,ba as $,e as N,h as W,i as E,m as z,n as C,p as M,q as J}from"./tab-I3H6AFFU.js";import"./tab-56APXKIO.js";import{e as S}from"./tab-6ICXCKOX.js";import"./tab-YLYNYZ2W.js";import"./tab-7TAPKPKS.js";import{a as m,e as A,h as k}from"./tab-7JUH2IXL.js";import{b as F}from"./tab-LHDJ4IVO.js";import{c as O,d as T,p as x}from"./tab-2DWAP7VU.js";import"./tab-VAHTDZ3G.js";async function H(t){let e=b(await t),[r,i,{QuickJSWASMModule:o}]=await Promise.all([e.importModuleLoader().then(b),e.importFFI(),import("./tab-FAKDNWLP.js").then(b)]),s=await r();s.type="sync";let l=new i(s);return new o(s,l)}function b(t){return t&&"default"in t&&t.default?t.default&&"default"in t.default&&t.default.default?t.default.default:t.default:t}function K(t,e){return{...t,async importModuleLoader(){let r=b(await t.importModuleLoader());return async function(){let i=e.emscriptenModule?{...e.emscriptenModule}:{},o=e.log??((...a)=>Q("newVariant moduleLoader:",...a)),s=(a,f)=>(o(...a,f),f),l=a=>typeof a=="function"?a():a;(e.wasmLocation||e.wasmSourceMapLocation||e.locateFile)&&(i.locateFile=(a,f)=>{let c={fileName:a,relativeTo:f};if(a.endsWith(".wasm")&&e.wasmLocation!==void 0)return s(["locateFile .wasm: provide wasmLocation",c],e.wasmLocation);if(a.endsWith(".map")){if(e.wasmSourceMapLocation!==void 0)return s(["locateFile .map: provide wasmSourceMapLocation",c],e.wasmSourceMapLocation);if(e.wasmLocation&&!e.locateFile)return s(["locateFile .map: infer from wasmLocation",c],e.wasmLocation+".map")}return e.locateFile?s(["locateFile: use provided fn",c],e.locateFile(a,f)):s(["locateFile: unhandled, passthrough",c],a)}),e.wasmBinary&&(i.wasmBinary=await l(e.wasmBinary)),e.wasmMemory&&(i.wasmMemory=await l(e.wasmMemory));let n=e.wasmModule,u;n&&(i.instantiateWasm=async(a,f)=>{u??(u=Promise.resolve(l(n)));let c=await u;if(!c)throw new L(`options.wasmModule returned ${String(c)}`);let p=await WebAssembly.instantiate(c,a);return f(p),p.exports}),i.monitorRunDependencies=a=>{o("monitorRunDependencies:",a)},i.quickjsEmscriptenInit=()=>te(o);let _=r(i),d=i.quickjsEmscriptenInit?.(o);if(n&&d?.receiveWasmOffsetConverter&&!d.existingWasmOffsetConverter){let a=await l(e.wasmBinary)??new ArrayBuffer(0);u??(u=Promise.resolve(l(n)));let f=await u;if(!f)throw new L(`options.wasmModule returned ${String(f)}`);d.receiveWasmOffsetConverter(a,f)}if(d?.receiveSourceMapJSON){let a=await l(e.wasmSourceMapData);typeof a=="string"?d.receiveSourceMapJSON(JSON.parse(a)):a?d.receiveSourceMapJSON(a):d.receiveSourceMapJSON({version:3,names:[],sources:[],mappings:""})}return _}}}}function te(t){let e="mock called, emscripten module may not be initialized yet";return{mock:!0,removeRunDependency(r){t(`${e}: removeRunDependency called:`,r)},receiveSourceMapJSON(r){t(`${e}: receiveSourceMapJSON called:`,r)},WasmOffsetConverter:void 0,receiveWasmOffsetConverter(r,i){t(`${e}: receiveWasmOffsetConverter called:`,r,i)}}}var re=F;var He=Object.freeze({nodes:1,height:0,normalized:!0,size:4}),Ke=Object.freeze({nodes:1,height:0,normalized:!1,size:4});var ie=0;var ne=2,oe=`
const _defineProperty = Object.defineProperty;
const _setProto = Object.setPrototypeOf;
const _Proxy = Proxy;
const _jsonParse = JSON.parse;
const _uncurry = (f) => Function.prototype.call.bind(f);
const _wmGet = _uncurry(WeakMap.prototype.get);
const _wmSet = _uncurry(WeakMap.prototype.set);
const _hasOwnK = _uncurry(Object.prototype.hasOwnProperty);
const _objCreate = Object.create;
const _R = Reflect;
const _rGet = _R.get, _rHas = _R.has, _rOwnKeys = _R.ownKeys, _rGopd = _R.getOwnPropertyDescriptor;
const _rDefine = _R.defineProperty, _rDelete = _R.deleteProperty, _rSet = _R.set, _rIsExt = _R.isExtensible;
const _rPrevent = _R.preventExtensions, _rSetProto = _R.setPrototypeOf;
/** VM value -> id of every container exposed in this invocation (ids are per occurrence). */
const __viewIds = new WeakMap();
let __viewNode = null;
const __viewBind = (fn) => { __viewNode = fn; };
const __viewLink = (vals, links) => {
  for (let j = 0; j < links.length; j += 3) {
    const i = links[j], id = links[j + 1], mode = links[j + 2];
    const v = mode === ${ie} ? __viewFreeze(vals[i])
      : mode === ${ne} ? new _Proxy([], _setProto({ id }, __viewTraps))
        : new _Proxy({}, _setProto({ id, c: null }, __viewObjectTraps));
    _wmSet(__viewIds, v, id);
    vals[i] = v;
  }
};
/** Deep-freeze freshly parsed JSON without recursion (views may be built at the bottom of deep stacks). */
const __viewFreeze = (root) => {
  const todo = [root];
  while (todo.length > 0) {
    const v = todo.pop();
    _freeze(v);
    if (_isArray(v)) {
      for (let i = 0; i < v.length; i++) { const c = v[i]; if (c !== null && typeof c === 'object') todo.push(c); }
    } else {
      for (const k of _keys(v)) { const c = v[k]; if (c !== null && typeof c === 'object') todo.push(c); }
    }
  }
  return root;
};
const __viewDesc = { value: undefined, writable: true, enumerable: true, configurable: true };
const __viewFill = (h, t, message) => {
  const m = message === undefined ? _jsonParse(__viewNode(h.id)) : message;
  const vals = m[1];
  __viewLink(vals, m[2]);
  const d = __viewDesc;
  if (m[0] === 1) {
    for (let i = 0; i < vals.length; i++) { d.value = vals[i]; _defineProperty(t, i, d); }
  } else {
    // Keys looked up before the fill keep the values the reducer already saw.
    const keys = m[3], c = h.c;
    for (let i = 0; i < vals.length; i++) {
      const k = keys[i];
      d.value = c !== null && _hasOwnK(c, k) ? c[k] : vals[i];
      _defineProperty(t, k, d);
    }
  }
  d.value = undefined;
  _freeze(t);
  _setProto(h, null);
};
const __viewTraps = _setProto({
  get(t, k, r) { __viewFill(this, t); return _rGet(t, k, r); },
  has(t, k) { __viewFill(this, t); return _rHas(t, k); },
  ownKeys(t) { __viewFill(this, t); return _rOwnKeys(t); },
  getOwnPropertyDescriptor(t, k) { __viewFill(this, t); return _rGopd(t, k); },
  defineProperty(t, k, d) { __viewFill(this, t); return _rDefine(t, k, d); },
  deleteProperty(t, k) { __viewFill(this, t); return _rDelete(t, k); },
  set(t, k, v, r) { __viewFill(this, t); return _rSet(t, k, v, r); },
  isExtensible(t) { __viewFill(this, t); return _rIsExt(t); },
  preventExtensions(t) { __viewFill(this, t); return _rPrevent(t); },
  setPrototypeOf(t, p) { __viewFill(this, t); return _rSetProto(t, p); },
}, null);
/**
 * Objects answer single-key reads (get, has, getOwnPropertyDescriptor) one key at a time, so a
 * lookup in a large map costs that entry only. Until the first whole-object trap fills the
 * target, a looked-up key lives in the handler's cache and reports configurable: true.
 */
const __viewLookup = (h, t, k) => {
  let c = h.c;
  if (c === null) c = h.c = _objCreate(null);
  else if (_hasOwnK(c, k)) return c[k];
  const m = _jsonParse(__viewNode(h.id, k));
  // The host answers a lookup with the whole (small) object once a reducer has looked up several
  // of its keys: the target is filled and frozen, and the trap answers from it.
  if (m.length === 4) { __viewFill(h, t, m); return __viewFilled; }
  let v;
  if (m.length === 0) v = __viewAbsent;
  else { __viewLink(m[0], m[1]); v = m[0][0]; }
  c[k] = v;
  return v;
};
const __viewAbsent = _freeze(_objCreate(null));
const __viewFilled = _freeze(_objCreate(null));
const __viewObjectTraps = _setProto({
  get(t, k, r) {
    if (typeof k === 'string') { const v = __viewLookup(this, t, k); if (v !== __viewAbsent && v !== __viewFilled) return v; }
    return _rGet(t, k, r);
  },
  has(t, k) {
    if (typeof k === 'string') { const v = __viewLookup(this, t, k); if (v !== __viewAbsent && v !== __viewFilled) return true; }
    return _rHas(t, k);
  },
  getOwnPropertyDescriptor(t, k) {
    if (typeof k === 'string') {
      const v = __viewLookup(this, t, k);
      if (v === __viewAbsent) return undefined;
      if (v !== __viewFilled) return { value: v, writable: false, enumerable: true, configurable: true };
    }
    return _rGopd(t, k);
  },
  ownKeys(t) { __viewFill(this, t); return _rOwnKeys(t); },
  defineProperty(t, k, d) { __viewFill(this, t); return _rDefine(t, k, d); },
  deleteProperty(t, k) { __viewFill(this, t); return _rDelete(t, k); },
  set(t, k, v, r) { __viewFill(this, t); return _rSet(t, k, v, r); },
  isExtensible(t) { __viewFill(this, t); return _rIsExt(t); },
  preventExtensions(t) { __viewFill(this, t); return _rPrevent(t); },
  setPrototypeOf(t, p) { __viewFill(this, t); return _rSetProto(t, p); },
}, null);
const __viewRoot = (text) => {
  const m = _jsonParse(text);
  __viewLink(m[0], m[1]);
  return m[0][0];
};
/**
 * [rootVals, rootLinks, nodes]: rootVals is [] for undefined, else [value-or-null]; nodes are the
 * containers the result created, children first, as [isArray, vals, links, keys]; links are
 * (index, code) pairs with code >= 0 a node index and code < 0 the view id -1 - code.
 */
const __viewExport = (out) => {
  const nodes = [];
  let count = 0;
  const put = (c, vals, links, depth, path) => {
    if (++count > ${re}) throw new TypeError('INVALID_STATE: Value exceeds depth/node limits at ' + path);
    const t = typeof c;
    if (c === null || t === 'boolean' || t === 'string') { vals[vals.length] = c; return; }
    if (t === 'number') {
      if (!_isFinite(c)) throw new TypeError('INVALID_STATE: Non-finite number at ' + path);
      vals[vals.length] = c;
      return;
    }
    if (t !== 'object') throw new TypeError('INVALID_STATE: Unsupported value (' + t + ') at ' + path);
    const id = _wmGet(__viewIds, c);
    const code = id !== undefined ? -1 - id : walk(c, depth + 1, path);
    links[links.length] = vals.length;
    links[links.length] = code;
    vals[vals.length] = null;
  };
  const walk = (v, depth, path) => {
    if (depth > 32) throw new TypeError('INVALID_STATE: Value exceeds depth/node limits at ' + path);
    const vals = [], links = [];
    if (_isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        const c = v[i];
        if (c === undefined) throw new TypeError('INVALID_STATE: undefined array element at ' + path + '[' + i + ']');
        put(c, vals, links, depth, path + '[' + i + ']');
      }
      nodes[nodes.length] = [1, vals, links];
    } else {
      const proto = _getProto(v);
      if (proto !== _objProto && proto !== null) {
        throw new TypeError('INVALID_STATE: Non-plain object (' + (proto && proto.constructor ? proto.constructor.name : 'Object') + ') at ' + path);
      }
      const keys = [];
      for (const k of _keys(v)) {
        const c = v[k];
        if (c === undefined) continue;
        keys[keys.length] = k;
        put(c, vals, links, depth, path + '.' + k);
      }
      nodes[nodes.length] = [0, vals, links, keys];
    }
    return nodes.length - 1;
  };
  const rootVals = [], rootLinks = [];
  if (out !== undefined) put(out, rootVals, rootLinks, -1, '$');
  return _stringify([rootVals, rootLinks, nodes]);
};
`;var se=`
const __reject = (code, detail) => {
  const err = new Error(detail !== undefined ? String(detail) : String(code || 'rejected'));
  err.__chronologReject = true;
  err.code = typeof code === 'string' && code.length > 0 ? code : 'rejected';
  if (detail !== undefined && detail !== null) err.detail = String(detail);
  throw err;
};
`.trim(),X=`
// A key called __proto__ is data like any other: without this accessor, \`copy[key] = value\` and Object.assign
// set it as the copy's own property, not its prototype. Object.getPrototypeOf and { __proto__: … } work as ever.
delete Object.prototype.__proto__;
Object.defineProperty(globalThis, 'Date', { value: undefined, writable: false, configurable: false });
// No dynamic code: reducers are hash-pinned modules, and the parser behind eval / Function spends the
// most native stack per deterministic stack byte of any path (see QUICKJS_STACK_BYTES). The
// constructors stay in place for \`instanceof\` / \`typeof\` checks but throw when called.
const __noDynamicCode = (C) => {
  const D = function () { throw new EvalError('DYNAMIC_CODE_DISABLED'); };
  Object.defineProperty(D, 'prototype', { value: C.prototype, writable: false, configurable: false });
  Object.defineProperty(D, 'name', { value: C.name });
  Object.defineProperty(C.prototype, 'constructor', { value: D, writable: false, configurable: false });
  return D;
};
Object.defineProperty(globalThis, 'Function', { value: __noDynamicCode(Function), writable: false, configurable: false });
for (const C of [(function* () {}).constructor, (async function () {}).constructor, (async function* () {}).constructor]) __noDynamicCode(C);
Object.defineProperty(globalThis, 'eval', { value: function eval() { throw new EvalError('DYNAMIC_CODE_DISABLED'); }, writable: false, configurable: false });
Object.defineProperty(Math, 'random', { value: () => { throw new Error('NONDETERMINISTIC_MATH_RANDOM'); }, writable: false, configurable: false });
for (const k of ['Intl', 'performance', 'WeakRef', 'FinalizationRegistry']) {
  if (typeof globalThis[k] !== 'undefined') {
    Object.defineProperty(globalThis, k, { value: undefined, writable: false, configurable: false });
  }
}
const _freeze = Object.freeze;
const _isFrozen = Object.isFrozen;
const _keys = Object.keys;
const _getProto = Object.getPrototypeOf;
const _isArray = Array.isArray;
const _isFinite = Number.isFinite;
const _objProto = Object.prototype;
const __deepFreeze = (val) => {
  if (val === null || typeof val !== 'object') return val;
  if (_isFrozen(val)) return val;
  _freeze(val);
  if (_isArray(val)) {
    for (let i = 0; i < val.length; i++) __deepFreeze(val[i]);
  } else {
    for (const k of _keys(val)) __deepFreeze(val[k]);
  }
  return val;
};
${se}
const _stringify = JSON.stringify;
${oe}
[JSON, JSON.parse, _stringify, String, Object.is,
  (topic, query, can, need, inCircle, lawShown, topicLastOpId, authorLastOpId, authorLastOpTime, effectId, results, resultOf, before, deadline, domainTopic, domainQuery, config, logId, hasDomain, txShown) => {
    const _ofMatch = (of, f) => {
      if (!f) return true;
      if (f.source !== undefined) return of === f.source;
      if (f.logId !== undefined && f.domain !== undefined) return _isArray(of) && of.length === 2 && of[0] === f.logId && of[1] === f.domain;
      if (f.domain !== undefined) return _isArray(of) && of.length === 2 && (of[0] === 'self' || f.logId === undefined) && of[1] === f.domain;
      return true;
    };
    const _pathEq = (a, b) => {
      if (!_isArray(a) || !_isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
      return true;
    };
    const _pathStarts = (p, prefix) => {
      if (!_isArray(p) || !_isArray(prefix) || p.length < prefix.length) return false;
      for (let i = 0; i < prefix.length; i++) if (p[i] !== prefix[i]) return false;
      return true;
    };
    const shownRow = (filter) => {
      if (!_isArray(txShown) || !filter || !_isArray(filter.prefix)) return null;
      const prefix = filter.prefix;
      for (let i = 0; i < txShown.length; i++) {
        const entry = txShown[i];
        if (!entry || !_ofMatch(entry.of, filter) || !_isArray(entry.rows)) continue;
        let exact = null;
        let hasExact = false;
        let hasTaken = false;
        const fields = {};
        let fieldCount = 0;
        for (let j = 0; j < entry.rows.length; j++) {
          const r = entry.rows[j];
          if (!r || !_pathStarts(r.path, prefix)) continue;
          if (r.taken !== null && r.taken !== undefined) hasTaken = true;
          if (r.path.length === prefix.length) {
            if (r.found === 'value') { exact = r.value; hasExact = true; }
          } else if (r.path.length === prefix.length + 1 && r.found === 'value') {
            fields[String(r.path[prefix.length])] = r.value;
            fieldCount++;
          }
        }
        if (filter.taken === true && !hasTaken) continue;
        if (fieldCount > 0) return __deepFreeze(fields);
        if (hasExact) return __deepFreeze(exact);
      }
      return null;
    };
    const shownZk = (filter) => {
      if (!_isArray(txShown)) return null;
      for (let i = 0; i < txShown.length; i++) {
        const entry = txShown[i];
        if (!entry || !entry.zk || !_ofMatch(entry.of, filter)) continue;
        const z = entry.zk;
        if (filter) {
          if (filter.verifier !== undefined && z.verifier !== filter.verifier) continue;
          if (filter.shape !== undefined && z.shape !== filter.shape) continue;
          if (filter.anchorPath !== undefined && !_pathEq(z.anchorPath, filter.anchorPath)) continue;
        }
        return z;
      }
      return null;
    };
    return _freeze({ logId, topic, query, can, inCircle, lawShown, before, deadline, reject: __reject, topicLastOpId, authorLastOpId, authorLastOpTime, results, resultOf, shownRow, shownZk, config,
      ...(hasDomain ? { domain: (name) => _freeze({ topic: (t) => domainTopic(name, t), query: (t, q) => domainQuery(name, t, q) }) } : {}),
      // The host keeps what was missing, and makes the refusal of this code. By itself the code says nothing
      need(word, asking) { if (!need(word, asking)) __reject('AUTHORITY_ASK'); },
      effectId(slot) {
        const result = effectId(slot);
        if (result.code) __reject(result.code);
        return result.id;
      }
    });
  },
  __viewExport, __viewRoot, __viewBind];
`;function j(t){return t instanceof m?t:N(t)?new m(t.message,{cause:t}):null}var ae={type:"sync",importFFI:()=>import("./tab-4GDPZVDI.js").then(t=>t.QuickJSFFI),importModuleLoader:()=>import("./tab-GWCTDUNZ.js").then(t=>t.default)},I={initial:64,maximum:32768},G=({wasmModule:t,...e})=>{let r=t===void 0?{}:{emscriptenModule:{instantiateWasm:(i,o)=>{let s;try{s=k(t,i)}catch(l){throw new m("quickjs: the wasmModule given is not this version's build of QuickJS (wasm/quickjs.wasm)",{cause:l})}return o({exports:s.exports}),s.exports}}};return H(K(ae,{wasmMemory:new WebAssembly.Memory(I),...e,...r}))},le=()=>new URL("../wasm/quickjs.wasm",import.meta.url);async function q(t=!1){let e;try{e=le()}catch{return null}if(e.protocol!=="file:"){let i=t?await fetch(e):null;return i?.ok===!0?new Uint8Array(await i.arrayBuffer()):null}let{readFile:r}=await import(["node:fs","promises"].join("/"));return r(e)}var Ge=16<<20;var P="chronolog.interpreter",ce=/^quickjs-bridge@[1-9][0-9]{0,8}$/u,ue="a",fe="a",de="b=iiii: c=iiii:i d=i:i e=ii:i f=ii:i g=iiii:i h=iii:i i=i:i j=id:i k=i:i l=: m=ji: n=iiii: o=ijii:i p=:d q=iji:i r=: s=i: t=iiiii:i u=ii:",pe="v=: w=i:i x=ii:i y=i:i z=ii: A=ii:i B=i:i C=:i D=:i E=ii: F=:i G=:i H=:i I=:i J=ii:i K=i:i L=:i M=i: N=i: O=ii:i P=i: Q=ii: R=ii: S=ii: T=ii: U=ii:i V=i:i W=ii:i X=i:i Y=iii:i Z=id:i _=ii:d $=ii:i aa=ii:i ba=ii:i ca=ii:i da=iii:i ea=ii:i fa=ii:i ga=i:i ha=iii:i ia=iii:i ja=iii:i ka=iiii: la=iiiiiiiii: ma=iiiii:i na=iiiii:i oa=ii:i pa=ii:i qa=iiiiii:i ra=ii:i sa=ii:i ta=iii:i ua=iiii:i va=i:i wa=ii:i xa=ii:i ya=ii:i za=i: Aa=i:i Ba=ii: Ca=:i Da=:i Ea=iiiii:i Fa=ii:i Ga=i: Ha=i: Ia=ii: Ja=i: Ka=ii:i La=ii:i Ma=id: Na=i: Oa=i:i Pa=:i",Y=t=>new Map(t.split(" ").map(e=>e.split("="))),Z=1n<<34n,he=1n<<30n,D=t=>t<128?[t]:[t&127|128,...D(t>>>7)];function ee(t,e=X,r=S.js){let i=O(P),o=O(`${r}
${e}`),s=[...D(i.length),...i],l=[0,...D(s.length+o.length),...s],n=new Uint8Array(t.length+l.length+o.length);return n.set(t),n.set(l,t.length),n.set(o,t.length+l.length),n}async function _e(){let t=await q(!0);return t===null?null:ee(t)}function me(t){let e=c=>{throw new M(`interpreter_${c}`)};(t.length<8||![0,97,115,109,1,0,0,0].every((c,p)=>t[p]===c))&&e("not_wasm");let r=new J(t),i=[],o=[],s=[],l=new Map,n=()=>Array.from({length:r.u32()},()=>({127:"i",126:"j",125:"f",124:"d"})[r.byte()]??e("type")).join(""),u,_=0;for(r.pos=8;!r.done;){let c=r.byte(),p=r.u32(),v=r.pos+p;if(v>t.length&&e("section"),c===0){if(r.name()===P){(u!==void 0||r.pos>v)&&e("section");try{u=T(t.subarray(r.pos,v))}catch{e("text")}}}else if(c===1)for(let h=r.u32();h>0;h--){r.byte()!==96&&e("type");let w=n();i.push(`${w}:${n()}`)}else if(c===2)for(let h=r.u32();h>0;h--){let w=r.name(),g=r.name(),y=r.byte();if((w!==ue||y!==0&&y!==2)&&e("import"),y===0){let R=r.u32();o.push(R),s.push([g,R]);continue}(g!==fe||++_>1||r.byte()!==1||r.u32()!==I.initial||r.u32()!==I.maximum)&&e("memory")}else if(c===3)for(let h=r.u32();h>0;h--)o.push(r.u32());else if(c===5)e("memory");else if(c===7)for(let h=r.u32();h>0;h--){let w=r.name(),g=r.byte(),y=r.u32();g===0&&l.set(w,y)}r.pos=v}let d=u?.indexOf(`
`)??-1,a=u?.slice(0,d);if(u===void 0||d<0||!ce.test(a))return e("section");if(a!==S.js)throw new W(`the interpreter is written for ${a}`,{js:a,builtins:{}},{js:S.js,builtins:{}});let f=Y(de);_!==1&&e("memory");for(let[c,p]of s)(i[p]===void 0||f.get(c)!==i[p])&&e("import");for(let[c,p]of Y(pe))i[o[l.get(c)??-1]??-1]!==p&&e("export");return{prelude:u.slice(d+1)}}async function we(t,e){let{prelude:r}=me(e),i=U(e,{interpreter:{instructions:he},maxCallDepth:V}).bytes;$(i);try{return{prelude:r,module:await A(i,"interpreter")}}catch(o){throw new m(`interpreter ${t} did not compile`,{cause:o})}}async function ye(t,e){let{module:r,prelude:i}=await we(t,e);x("programs.loads");let o=new WeakMap,l={create:async()=>{let n,u=await G({emscriptenModule:{instantiateWasm:(_,d)=>{let a=k(r,{a:ge(_.a,()=>n.ended!==null?!1:(n.left.value=Z,!0))});n={left:a.exports[z],stack:a.exports[Object.keys(a.exports).find(B)],depth:a.exports[C],ended:null};let f=ve(a.exports,n);return d({exports:f}),f}}});return o.set(u,n),u},prelude:i,watch:{begin:n=>{o.get(n).left.value=Z},broke:n=>{let{ended:u}=o.get(n);return u===null?null:u.stuck?"stuck":"stopped"},stack:n=>{let{ended:u,stack:_,depth:d}=o.get(n);return u!==null||d.value!==0?-1:_.value}}};if(!await ke(l))throw new M("interpreter_start");return l}function ve(t,e){return Object.fromEntries(Object.entries(t).map(([r,i])=>[r,typeof i!="function"?i:(...o)=>{let s;if(e.ended===null)try{s=i(...o)}catch(n){if(!(n instanceof WebAssembly.RuntimeError||n?.name==="ExitStatus")||E(n)||j(n)!==null)throw n;e.ended??={err:n,stuck:e.left.value<0n}}let{ended:l}=e;if(l!==null)throw l.err;return s}]))}function ge(t,e){let r=()=>new DataView(t.a.buffer),i=t.i,o=(s,l)=>{for(let n=0;n<l;n++)r().setUint8((s>>>0)+n,0)};return{...t,i:s=>e()?i(s):1,p:()=>0,q:(s,l,n)=>(o(n,8),0),m:(s,l)=>{o(l,44)},n:(s,l,n,u)=>{o(s,4),o(l,4),o(n,1),o(u,1)},e:()=>0,f:(s,l)=>(o(s,4),o(l,4),0),j:()=>0,c:()=>8,d:()=>8,o:()=>8}}async function ke(t){try{let e=(await t.create()).newRuntime(),r=e.newContext(),i=r.evalCode(t.prelude,"__prelude__.js"),o=i.error===void 0;if(i.error===void 0)for(let s=0;s<9;s++)o&&=["object","function"].includes(r.getProp(i.value,s).consume(l=>r.typeof(l)));return(i.error??i.value).dispose(),r.dispose(),e.dispose(),o}catch(e){let r=j(e);if(r!==null)throw r;if(E(e))throw new m("interpreter: the stack of this device ended",{cause:e});return!1}}export{P as INTERPRETER_SECTION,ee as interpreterBody,_e as ownInterpreterBody,ye as startInterpreter};
