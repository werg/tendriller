# Live Local Webapp Tunnels & Composable Views

Tendriller lets any admitted device inspect and interact with **any local HTTP + WebSocket web
application** (`npm run dev`, Next.js, Vite, Storybook, Rails, Django, Jupyter, ComfyUI, Grafana,
Home Assistant, or an internal admin tool) end-to-end encrypted through a Tendril — with **zero
exposed ports, zero ngrok / third-party tunnel accounts, and zero plaintext visible to the host**.

Use this both for **general-purpose remote access** (personal home-lab dashboards, local AI studios,
client demos, desktop tools from your phone) and for **coding-agent command centers** (`project-hub`).

---

## Choose the right mode

| Mode | When to use | Works when laptop sleeps? | Live APIs & HMR? |
| --- | --- | --- | --- |
| **Live E2EE Tunnel** (`tendril tunnel start` / `tendril hub tunnel`) | Classic webapps (`npm run dev`, Next/Vite/Rails/Django), local AI UIs (ComfyUI, Jupyter, Marimo), home-lab dashboards (Grafana, Home Assistant), live interactive staging | No (streams from your machine while online) | **Yes** — full HTTP + WebSocket/HMR |
| **Encrypted CAS Asset Tree** (`publishAssetTree` / `mountAssetTree`) | Static builds (`dist/`), rendered HTML previews (like a site copy editor), Storybook exports, reports, or screenshot galleries | **Yes** — cached & encrypted in Chronolog CAS | Static HTML/CSS/JS only |
| **Composable Tool (`tool/<id>`)** | Persistent interactive workflows that share Chronolog state + SQL/CRDT reducers with agents & teammates (`#/tools/<id>`) | **Yes** — full offline-first CRDT state | Full local-first state + host actions |

You can combine them freely: e.g. run a Live Tunnel while iterating on `npm run dev`, and fall back
to an encrypted CAS snapshot when your machine goes offline.

---

## 1. General-purpose tunnels (any Tendril, no Git repo required)

Start a tunnel from any machine running your local webapp into any Tendril page you own:

```sh
# Tunnel an already-running local server (e.g. ComfyUI on :8188, Jupyter on :8888, Grafana on :3000)
tendril tunnel start homelab --port 3000 --name grafana --title "Home Grafana"

# Or spawn and manage a dev server alongside the tunnel (cleaned up on Ctrl-C)
tendril tunnel start client-demo --port 5173 --name app --title "Checkout Prototype" \
  --cmd "npm run dev -- --host 127.0.0.1 --port 5173"

# Allow admitted readers to make GET and HEAD requests
tendril tunnel start client-demo --port 5173 --allow-readers

# Check which tunnels are currently live on a page
tendril tunnel list homelab
```

A reader's requests travel as signed live signals relayed by the page's log service (see
[Security scenarios](SECURITY_SCENARIOS.md#signal-policy)).

### Embed a live tunnel inside any custom Tendril app

Import `mountTunnelPreview` and `watchTunnels` from `@tendriller/kit/helpers/tunnel`:

```js
import { mountTunnelPreview, watchTunnels } from '@tendriller/kit/helpers/tunnel';

const host = document.querySelector('#preview-host');
const preview = mountTunnelPreview(host, session, {
  peers: attachment.rtc, // Optional: enables direct P2P WebRTC DataChannel fast path (automatic fallback to signals)
  emptyCommand: 'tendril tunnel start my-page --port 3000',
  onSendToAgent: ({ markdown }) => {
    // Optional: forward captured console/runtime errors to chat or an agent
    void session.command('agentMessage', { channel: 'chat', to: [], text: markdown });
  },
});

const watcher = watchTunnels(session, {
  onChange: tunnels => preview.update({ tunnels }),
});
```

For lower-level programmatic use in Node or browsers, import `serveLocalTunnel`,
`createTunnelClient`, `watchTunnels`, and `assertLoopbackTarget` from `@tendriller/core/tunnel`.

---

## 2. Project Command Center (`tendril hub tunnel`)

Inside a repository using [Project Command Center](PROJECT_HUB.md):

```sh
tendril hub tunnel --port 5173 --cmd "npm run dev" --handle claude-ui --title "Web App"
```

What happens automatically:
- Registers **🌐 Live Preview** in the Hub (`#/tools/live-preview` and `#/preview`) and pins a launch
  button onto `@claude-ui`'s Overview session card.
- Opens the live dev server side-by-side with the desktop **Split Chat Drawer** (and cleanly on a
  390 px phone screen!).
- Includes a **Desktop / Tablet / Phone (390 px)** viewport switcher, live URL bar, and a
  **Console & Runtime Error** tray with a one-click **`Send to @claude-ui`** button that drops the
  exact stack trace and route straight into chat, waking only that agent.
- Any `.tendriller/tools/<id>/tool.json` can also declare a loopback `"tunnel"` target:
  ```json
  {
    "id": "web-preview",
    "title": "Live Web Preview",
    "kind": "preview",
    "tunnel": { "port": 5173, "host": "127.0.0.1", "path": "/", "cmd": "npm run dev" }
  }
  ```

### Streams and limits

- A response reaches the browser as the local server sends it: server-sent events, token streams and
  long downloads work. The local server has 30 seconds to *start* its response
  (`requestTimeoutMs`); after that it may go on for as long as the browser reads it. When the
  browser stops reading, the request ends at the local server too.
- `client.stream(request)` gives the body as a `ReadableStream`; `client.fetch(request)` waits for
  the whole of it.
- A response has at most 12 MiB (`maxResponseBytes`), a request 4 MiB (`maxRequestBytes`) and a
  WebSocket message 12 MiB. An event stream that reaches the limit breaks off and the browser's
  `EventSource` connects again. Raise `maxResponseBytes` on the host for larger downloads.
- A device whose access ends gets no more of a stream or WebSocket it has open.

---

## 3. Security & isolation architecture

1. **Loopback-only target pinning (zero SSRF):** `serveLocalTunnel` only connects to explicitly
   configured loopback targets (`127.0.0.1`, `::1`, or `localhost` + integer port `1..65535`). Remote
   browsers can only supply relative paths (`/...`); protocol-relative URLs (`//...`) and control
   characters are rejected, and redirects pointing to `http://localhost:<port>/...` are rewritten to
   relative paths.
2. **Page-log role authentication:** Every HTTP request and WebSocket open is authenticated
   against the signed Chronolog sender `authorId`'s role on the page log (writers/admins by default;
   the reader option enables GET and HEAD only). WebSockets and all other HTTP methods still
   require a writer or administrator. Only enable reader access for upstreams whose GET and HEAD
   endpoints are safe to share.
3. **Isolated preview sandbox origin (`preview-<instance>.<PAGE_BASE_DOMAIN>`):**
   - Arbitrary dev-server JavaScript **never** runs on your Tendril's origin. It renders inside a
     fresh, zero-cookie `preview-<instance>.<PAGE_BASE_DOMAIN>` origin for each preview mount (or `preview-<instance>.localhost`
     locally) with zero access to Tendriller auth cookies, IndexedDB, or epoch keys.
   - Because the tunneled app owns `/` on its isolated preview origin, untouched Next.js, Vite,
     Remix, Rails, Django, and FastAPI apps work with **zero base-path rewriting**.
   - A stateless Service Worker (`/_tendril/tunnel-sw.js`) bridges HTTP requests over `MessageChannel`
     to the parent Tendril's E2EE peer link and injects a lightweight WebSocket shim so **Vite HMR,
     Next.js Fast Refresh, and live-reload work over cellular**.
4. **Signed, post-quantum encrypted transport (blind host):**
   - Every HTTP and WebSocket frame uses a fresh ML-KEM-768 encapsulation to the recipient's
     ephemeral tunnel key and travels inside an ML-DSA-65-signed Chronolog signal. Chronolog
     chooses its authenticated P2P connection or the blind host relay.
   - The authenticated wrapping context binds the application, tunnel, topic, sender, recipient,
     and both endpoint key fingerprints. Signed announcements publish the endpoint keys.
     Page members can see tunnel presence, while payloads remain private to the two endpoints.
   - A request, a response or a WebSocket message goes as a series of numbered slices. The first
     carries up to 2048 bytes in its own ML-KEM-768 envelope, with an AES-256-GCM key for the later
     ones of up to 6144 bytes, so each fits Chronolog's 16 KiB wire frame budget.
   - With a direct connection between the two devices the same slices go over an authenticated WebRTC
     DataChannel, up to 48 KiB each, and no relay sees them.
5. **Presence:** `tendril tunnel list` requests a fresh announcement. Presence expires automatically
   and is removed immediately on clean shutdown.
