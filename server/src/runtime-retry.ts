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
  `<script>(function(){var K="tendril:boot-retry",h,t,c;` +
  `function read(){try{var s=JSON.parse(sessionStorage.getItem(K)||"null");if(s&&s.path===location.pathname&&Date.now()-s.at<6e5&&s.attempt>=0)return s.attempt}catch(e){}return 0}` +
  `function save(n){try{sessionStorage.setItem(K,JSON.stringify({path:location.pathname,attempt:n,at:Date.now()}))}catch(e){}}` +
  `function show(x){if(!h){h=document.createElement("tendril-boot-retry");h.setAttribute("role","status");` +
  `h.style.cssText="position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483647;max-width:calc(100vw - 32px);margin:0;padding:10px 14px;border-radius:10px;font:14px/1.4 system-ui,sans-serif;background:#1f2933;color:#fff;box-shadow:0 4px 16px rgba(0,0,0,.25)";` +
  `(document.body||document.documentElement).appendChild(h)}h.textContent=x}` +
  `function ok(u){return fetch(u,{cache:"reload",credentials:"same-origin"}).then(function(r){return r.ok},function(){return false})}` +
  `function wait(src){var n=read()+1;save(n);var d=Math.round(Math.min(3e4,1e3*Math.pow(2,n-1))*(.5+Math.random()*.5)),due=Date.now()+d;` +
  `function tick(){show("This page did not finish loading. Opening retries in "+Math.max(1,Math.ceil((due-Date.now())/1e3))+" s\\u2026")}` +
  `function now(){clearTimeout(t);clearInterval(c);removeEventListener("online",now);show("This page did not finish loading. Opening again\\u2026");` +
  `Promise.all([ok(src),ok(location.href)]).then(function(r){if(r[0]&&r[1])location.reload();else wait(src)})}` +
  `tick();c=setInterval(tick,1e3);t=setTimeout(now,d);addEventListener("online",now)}` +
  `addEventListener("error",function(e){var s=e.target;if(s&&s.tagName==="SCRIPT"&&s.hasAttribute("data-tendril-runtime")&&!window.tendril)wait(s.src)},true)})()</script>`;
