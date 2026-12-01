// The runtime retry: an inline script the host injects right before the deferred runtime tag
// (`<script defer data-tendril-runtime src=".../tendril.js">`). The runtime's own boot recovery
// (runtime/src/boot-retry.ts) cannot help when the runtime itself fails to load (a 502/503 or a
// dropped connection on a flaky first visit): the page's module scripts then run without
// `window.tendril` and the page is stranded half-loaded. This catches that `error`, shows the
// same status notice ("Opening retries in N s…"), backs off with jitter from 1 s doubling to
// 30 s (the attempt count is shared with boot-retry through sessionStorage, so it carries across
// reloads and the runtime clears it once a load completes), retries at once when the device comes
// back online, and reloads the document only once both the runtime and the document answer. That
// probe makes a reload into an error page unlikely, not impossible: on a first visit (no service
// worker yet) the reload itself can still meet a 5xx, which only a person reloading recovers.
// A loaded runtime (`window.tendril`) is left alone.
export const RUNTIME_RETRY_SCRIPT =
  `<script>(function(){var K="tendril:boot-retry",P=location.pathname,h,t,c;` +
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
  `addEventListener("error",function(e){var s=e.target;s.tagName=="SCRIPT"&&s.hasAttribute("data-tendril-runtime")&&!window.tendril&&w(s.src)},true)})()</script>`;
