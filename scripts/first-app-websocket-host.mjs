/**
 * Network boundary for the isolated first-app test host, never deployed code.
 *
 * workerd 1.20261110.1 can exchange both Close frames on a cold hibernatable
 * socket without finishing its external TCP connection. Keeping that object
 * active can retain the connection indefinitely. The packed host and its
 * hibernating Durable Objects still run unchanged behind this ordinary Worker
 * WebSocket endpoint. This forwards actual messages and Close frames; it never
 * adds application traffic, resets an object, or terminates a client transport.
 *
 * The qualifier must still require raw client sockets to reach CLOSED and the
 * native owner process to exit naturally. Passing this adapter's regression is
 * not evidence that the upstream runtime's direct TCP close bug has been fixed.
 *
 * https://github.com/cloudflare/workerd/issues/8185
 * https://github.com/cloudflare/workerd/issues/7566
 *
 * Install as the first Miniflare Worker with PACKED_HOST bound to the unchanged
 * packed Worker. Bindings such as ACCOUNTS remain on that named packed Worker.
 */
// Only fixed labels and receipt metadata leave this test boundary. The URL is
// parsed transiently; no path, query, headers, body, or caller identifiers survive.
export function createFirstAppRequestActivity() {
  const items = [];
  let sequence = 0;
  const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
  function category(path) {
    // One agent program's multiplexed control connection for all of its pages.
    if (path === '/api/agent/hub') return 'agent-hub';
    if (path.endsWith('/peers/discovery/watch')) return 'discovery-watch';
    if (path.endsWith('/peers/rendezvous')) return 'rendezvous';
    if (path.endsWith('/peers/invitations')) return 'invitations';
    if (path.endsWith('/peers/relay')) return 'relay';
    if (path.endsWith('/setup/watch')) return 'setup-watch';
    if (path.endsWith('/publication-ready')) return 'publication-watch';
    // Directory read/advertise/withdraw and invitation sends are facets of
    // this same POST endpoint. Path-only evidence cannot distinguish actions.
    if (path.endsWith('/peers/discovery')) return 'discovery';
    if (path.endsWith('/peers/invite')) return 'invitation-send';
    if (path.endsWith('/peers/enrollment')) return 'enrollment';
    if (/\/sync\/(?:control|mailbox)$/.test(path)) return 'host-sync';
    if (path.endsWith('/peers/bootstrap')) return 'peer-bootstrap';
    if (path.endsWith('/peers/snapshot')) return 'snapshot';
    if (path.endsWith('/peers/publication')) return 'publication';
    if (path.endsWith('/_tendril/icon-raster')) return 'icon-raster';
    if (path.includes('/_tendril/push/')) return 'push';
    if (path.includes('/_tendril/auth/')) return 'auth';
    if (path.endsWith('/peers/pairing')) return 'peer-pairing';
    if (/^\/api\/agent\/pages\/[^/]+\/?$/.test(path)) return 'access-probe';
    if (path.endsWith('/application')) return 'application-control';
    if (path.endsWith('/_tendril/sw.js')) return 'service-worker';
    if (path.endsWith('/favicon.ico')) return 'favicon';
    if (path.includes('/_tendril/runtime/')) return 'runtime-asset';
    if (path.includes('/_publications/')) return 'publication-asset';
    if (/\.(mjs|js|css|wasm|png|svg|ico)$/.test(path)) return 'asset';
    if (/^\/s\/[^/]+\/?$/.test(path)) return 'page';
    if (path.startsWith('/api/')) return 'api-control';
    return 'other';
  }
  // Which surface the request used: agent programs call /api/agent/*, pages their /s/<slug>/ origin
  // path. Derived from the path alone, never from credentials or headers.
  function surface(path) {
    if (path.startsWith('/api/agent/')) return 'agent-api';
    if (path.startsWith('/s/')) return 'page';
    return path.startsWith('/api/') ? 'api' : 'other';
  }
  return {
    record(request) {
      const path = new URL(request.url).pathname;
      const item = { sequence: ++sequence, receivedAt: Date.now(),
        method: methods.has(request.method) ? request.method : 'OTHER',
        category: category(path), surface: surface(path) };
      if (items.length === 256) items.shift();
      items.push(item);
      return item;
    },
    snapshot() {
      return { items: items.map(item => ({ ...item })), dropped: sequence - items.length,
        scope: 'host-request-receipt; no HTTP body bytes or response completion timing' };
    },
  };
}

// The close-boundary worker in front of the packed host: request receipts and relay counters.
export function createFirstAppWebsocketProxyWorker() {
  return `
const requests = (${createFirstAppRequestActivity.toString()})();
const failures=[];
const failed=value=>{if(failures.length===64)failures.shift();failures.push(value);};
const traffic = { instance: null, httpRequests: 0, relayUpgrades: 0,
  relayBinaryFrames: 0, relayBinaryBytes: 0 };
export default {
  async fetch(request, env) {
    traffic.instance ??= crypto.randomUUID();
    if (new URL(request.url).pathname === '/__first_app_transport')
      return Response.json({ ...traffic, requestActivity: requests.snapshot(), failures: failures.map(value=>({...value})) }, { headers: { 'Cache-Control': 'no-store' } });
    traffic.httpRequests++;
    const receipt=requests.record(request);
    const relay = new URL(request.url).pathname.endsWith('/peers/relay');
    const response = await env.PACKED_HOST.fetch(request);
    if (!response.webSocket) {
      if(response.status>=400){
        let code=null;
        if((response.headers.get('Content-Type')??'').includes('json'))try{const value=await response.clone().json();const candidate=value.error?.code;if(typeof candidate==='string'&&/^[A-Za-z0-9_]{1,96}$/.test(candidate))code=candidate;}catch{}
        failed({sequence:receipt.sequence,category:receipt.category,status:response.status,code});
      }
      return response;
    }

    if (relay) traffic.relayUpgrades++;
    const upstream = response.webSocket;
    const [client, server] = Object.values(new WebSocketPair());
    upstream.binaryType = server.binaryType = 'arraybuffer';
    for (const [from, to] of [[upstream, server], [server, upstream]]) {
      from.addEventListener('message', event => {
        if (relay && typeof event.data !== 'string') {
          traffic.relayBinaryFrames++; traffic.relayBinaryBytes += event.data.byteLength;
        }
        to.send(event.data);
      });
      from.addEventListener('close', event => {
        if(event.code!==1000)failed({sequence:receipt.sequence,category:receipt.category,webSocketClose:event.code});
        if (event.code === 1005) to.close();
        else if (event.code === 1006) to.close(1011, 'Test host WebSocket closed abnormally');
        else to.close(event.code, event.reason);
      });
      from.addEventListener('error', () => to.close(1011, 'Test host WebSocket failed'));
    }
    // A Close from one side must wait for the other side's acknowledgment.
    // Default auto-replies would hide a retained upstream half-open socket.
    upstream.accept({ allowHalfOpen: true });
    server.accept({ allowHalfOpen: true });
    return new Response(null, { status: 101, headers: response.headers, webSocket: client });
  },
};
`;
}
export const FIRST_APP_WEBSOCKET_PROXY_WORKER = createFirstAppWebsocketProxyWorker();
