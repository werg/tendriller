var t="/_tendril/widget.html",e=`
// Calls go past every policy, so there are none. A frame that the widget makes would have them again, but no script runs in one: this is the only one written into a document that may
for (const name of Object.getOwnPropertyNames(window)) if (/^(webkit|moz)?RTC/.test(name)) delete window[name];
addEventListener('message', async function first({ source, data, ports: [port] }) {
  if (source !== parent || !port) return;
  removeEventListener('message', first);
  const it = document.getElementById('it');
  let hear = () => {};
  port.onmessage = event => hear(event.data);
  try {
    const { default: start } = await import(URL.createObjectURL(new Blob([data.code], { type: 'text/javascript' })));
    await start(it, { data: data.data, onData: tell => { hear = tell; }, say: text => port.postMessage(String(text)) });
  } catch (error) { it.textContent = 'This part could not be shown. ' + (error && error.message || error); }
});
`,a="sha256-XctGkvOWNfT+mwdCWGTbnym4hFIO3nmgu7pAqeof8pI=",o=["sandbox allow-scripts","default-src 'none'",`script-src '${a}' 'unsafe-eval' blob:`,"worker-src blob:","style-src 'unsafe-inline' blob: data:","img-src data: blob:","font-src data: blob:","media-src data: blob:","connect-src data: blob:","form-action 'none'","base-uri 'none'","frame-ancestors 'self'"].join("; "),r=`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Widget</title><style>html, body { margin: 0; } body { font: 15px/1.5 system-ui, sans-serif; }</style></head><body><div id="it"></div><script>${e}<\/script></body></html>`;export{r as WIDGET_DOCUMENT,t as WIDGET_PLACE,o as WIDGET_POLICY};
