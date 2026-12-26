// Exact inline script bodies the host Worker injects into served page documents
// (server/src/runtime-retry.ts and server/src/removal-gate.ts). Keeping the raw
// script strings here lets the build record their SHA-256 digests in
// platform-manifest.json so external verifiers and browser extensions can check
// every inline script allowed by a verified page's Content-Security-Policy.

export const RUNTIME_RETRY_CODE =
  `(function(){var K="tendril:boot-retry",P=location.pathname,h,t,c;` +
  `function f(u){return fetch(u,{cache:"reload"}).then(function(r){return r.ok},function(){})}` +
  `function w(s){var n=1,d,due;try{var o=JSON.parse(sessionStorage[K]);if(o.path==P&&Date.now()-o.at<6e5)n+=o.attempt|0}catch(x){}` +
  `try{sessionStorage[K]=JSON.stringify({path:P,attempt:n,at:Date.now()})}catch(x){}` +
  `d=Math.min(3e4,1e3*Math.pow(2,n-1))*(.5+Math.random()/2);due=Date.now()+d;` +
  `if(!h){h=document.createElement("tendril-boot-retry");h.setAttribute("role","status");` +
  `h.style.cssText="position:fixed;left:16px;right:16px;bottom:16px;z-index:2147483647;padding:10px 14px;border-radius:10px;font:14px system-ui;background:#1f2933;color:#fff";` +
  `document.documentElement.appendChild(h)}` +
  `function k(m){h.textContent="This page did not finish loading. Opening "+m}` +
  `function g(){k("retries in "+Math.max(1,Math.ceil((due-Date.now())/1e3))+" s\\u2026")}` +
  `function r(){clearTimeout(t);clearInterval(c);removeEventListener("online",r);k("again\\u2026");` +
  `Promise.all([f(s),f(location.href)]).then(function(a){a[0]&&a[1]?location.reload():w(s)})}` +
  `g();c=setInterval(g,1e3);t=setTimeout(r,d);addEventListener("online",r)}` +
  `addEventListener("error",function(e){var s=e.target;s.tagName=="SCRIPT"&&s.hasAttribute("data-tendril-runtime")&&!window.tendril&&w(s.src)},true)})()`;

export const REMOVAL_GATE_CODE =
  `try{if(localStorage.getItem("tendril:local-removed")!==null&&!new URLSearchParams(location.search).has("_tendril_signin"))` +
  `document.write('<plaintext hidden data-tendril-held>')}catch(e){}`;

export const PLATFORM_INLINE_SCRIPTS = Object.freeze({
  'removal-gate': REMOVAL_GATE_CODE,
  'runtime-retry': RUNTIME_RETRY_CODE,
});
