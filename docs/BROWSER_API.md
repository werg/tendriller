# Browser API

For the complete Worker, device admission and UI files, start with [Build an app](BUILD_AN_APP.md). This is the API reference after that bootstrap; `ready()` alone does not mean a peer is connected.

The browser runtime composes one application session with page-host services and local device utilities. It does not own a second application database, device signer, transport or delivery queue.

## Runtime composition

The default injected `tendril.js` entry assigns `window.tendril` and mounts a small **Page options** utility for Home Screen setup, offline code saving, management and sensor cancellation. The public `@tendriller/runtime/kernel` export instead provides `startRuntime(configuration, options)` without mounting UI. Both return the same `RuntimeApi`.

`configuration.application` is exactly `{id}`. A published document also carries its immutable publication/runtime manifest and its own logical `documentPath`. Startup rejects undeclared document paths before browser side effects.

```js
const runtime = startRuntime(configuration, {
  application: createApplicationBackend(session),
  signals: session.signals,
});
```

The application and signal ports may instead be installed once after startup. Their readiness indicates installation only. The owned session supplies status, operation inspection and its signing identity (`session.identity`: `publicKey`, and `id`, the key's id).

The owning Worker explicitly opens its retained device and application session.
This opens local storage and cached authority; materialization warms independently
of the first page query and can replay authenticated peer operations. Passive
imports and adapter installation do not establish database readiness. The
page-side `@chronolog/peer-session/browser` entry is the Worker facade; the Worker
imports its owner from `@chronolog/peer-session/worker`. Peer connectivity
does not gate ordinary local Save after initialization.
See [the data lifecycle](APPLICATION_BACKENDS.md#owned-local-storage-and-materialization).

An owning Worker can explicitly call `probeBrowserCapabilities()` to check
new-device crypto and durable storage eligibility without opening a signer or
data store. SQLite-CAS shares the same record store as event reducers. The browser may evict
site storage or suspend a Worker; a successful probe is not a durability or
Safari device-qualification guarantee.

## What a page loads

A page loads what few pages need with its first use, so keep imports narrow:

- The content store comes with its first use: `session.content.put` as before, and `await
  app.content.store()` for the store itself (`app` is the Worker's log session).
- `@chronolog/peer-session/kernel` includes what runs processes, some 240 KB more (compressed). Import it
  only in a page that runs them. A Worker that you bundle yourself and that makes its own sandbox takes
  `QuickJsSandbox` from `@chronolog/peer-session/sandbox`; the `/_tendril/sdk/` import map has no entry
  for it.

## Public services

| Service | Purpose |
| --- | --- |
| `application` | Matching single-session backend binding |
| `signals` | Independent ephemeral send/subscribe binding |
| `host.request(path,options)` | Explicit relative host lifecycle request with the page account session |
| `identity` | Page/version/publication identity, base, management URL, plus optional `role` (`owner` \| `guest` \| `display`) and invite `defaultView` |
| `ready()` | Authored UI readiness |
| `perf()` | Local boot timeline: `{ timeOrigin, navigation, marks, spans, entries }` in ms since navigation start, covering the runtime, the browser owner, every session-Worker phase and admission/participation steps (`tendril:*` Performance marks, also shown in DevTools). No network work |
| `qrSvg(text, { quiet?, label?, sizePx? })` | Render a QR code as an inline SVG string locally, for device-linking flows (show the link as text beside it as the fallback) |
| `openDirectP2p(token?)` | Open the page's Direct P2P pairing card (zero-server `clrtc1.*` WebRTC invite and join, in Sync & connections), optionally on an invite link or offer token. A `#clrtc1=` invite link opens it on its own. Pages link to this card rather than building their own |
| `hostUi` | What the page shows of the runtime's own chrome. `configure({ pageOptions: 'page' })` stops the floating Page options button for a page with its own entry, which opens the same menu with `openPageOptions(section?)` (`share`, `agents`, `voice`, `sync`, `app`, `diagnostics`) and shows `status()` / `onStatus(fn)` (`{ attention, tone, reason }`) as its own dot. `configure({ nameNotice: 'page' })` stops the first-connect name notice for a page that asks with `name.state` / `name.choose` itself. `configure` returns an undo; floating cards (new version, urgent notices, sign-in) stay. Hide the floating chat button with `chat.configure({ hidden: true })` and open the chat with `chat.open()` |
| `on(...)` | Local readiness, capability and sensor observations |
| `capabilities(filter?)` | Inspect selected browser APIs and permissions in parallel without requesting access |
| `sensors` | Observe tracked use and cancel active or pending acquisitions |
| `assetUrl(path)` | Resolve an explicit dependency in the pinned runtime, on the page's origin (a worker may start from it) |
| `loadVoice()` | Lazily import the typed runtime voice and streaming ASR module (`dictate`, `bindDictation`, `transcribeAudio`, `createVoice`, `createStreamTranscriber`, `mountVoiceControls`, `decodeAudioToPcm16k`) sharing one per-tab Cactus Whistle v4 streaming WASM worker + origin-scoped `tendril-models-v1` cache |
| `chat.open()`, `close()`, `mount(container, { title, room })`, `configure({ title, room, relays, saveFile, connectAgent, notice, context })`, `snapshot()`, `onChange()` | The page's one conversation (the agent pipe) for people and agents. A page configures how it presents and what it adds; it never supplies messages. `configure` returns an undo. See [Room Chat](ROOM_CHAT.md#use-the-room-in-another-app) |
| `installation` | Observe browser installation state and explicitly request an available native prompt |
| `notifications.status()`, `enable()`, `disable()`, `setBadge(count?)` | Explicit opt-in Web Push subscription and supported app badging; see [notification gates](#web-push-notifications) |
| `documentUrl(reference)` | Build a document or fragment URL in this page’s current live or explicitly pinned context; performs no navigation |
| `publication.saveOffline()` | Explicitly retain the complete current code graph |
| `publication.mountSlot()`, `mountFacets()`, `facetUrl()`, `facets` | Hot-swappable Shadow DOM slots and role/form-factor/invite/Chronolog-binding routed facets over one Chronolog session |
| `transport.install(participation)`, `status()`, `onChange()`, `refresh()` | Bounded local authenticated-link diagnostics; no polling, probes or host queries. See [transport diagnostics](TRANSPORT_DIAGNOSTICS.md) |
| `publication.updateAvailable`, `onUpdate`, `hold()`, `update()`, `pinned`, `policy` | Latest-release behaviour: observe a newer selected release, defer the automatic switch while there is unsaved work, or switch now |

The hosted `tendril.js` entry opens one receive-only publication metadata WebSocket during construction, including on holding and explicitly pinned pages. The bare `startRuntime()` kernel opens it only when passed `watchPublication: true`; otherwise construction starts no host connection or fetch. A healthy publication watch sends no heartbeat or periodic HTTP request; transport failure can trigger bounded recovery reads and reconnects. This watch does not install an application transport. Construction creates no IndexedDB outbox, service worker registration or sensor permission request. Explicit host requests authenticate with existing account cookies. The runtime creates no extra device secret or device authorization headers.

## Published-page security policy

The ordinary authored-page response from `servePageFile` currently adds no host
`Content-Security-Policy` header. This differs from host-owned sign-in,
permission-review, management and report documents, which carry their own
restrictive policies. Those documents' policies do not describe the authored
application page. The implementation is in
[page file serving](https://github.com/werg/tendriller/blob/458082873371daeb890336a997897ba6a06c3584/server/src/files.ts),
[service pages](https://github.com/werg/tendriller/blob/458082873371daeb890336a997897ba6a06c3584/server/src/accounts/ui.ts)
and [page routes](https://github.com/werg/tendriller/blob/458082873371daeb890336a997897ba6a06c3584/server/src/page.ts).

Check the release and route actually loaded before diagnosing a blocked asset:

1. Open the selected authored publication in an authorized browser. In Network,
   inspect the final **200 document response**, its publication/version headers
   and any `Content-Security-Policy` or `Content-Security-Policy-Report-Only`
   headers. A report-only policy reports violations without enforcing them.
2. Inspect the authored HTML for
   `<meta http-equiv="Content-Security-Policy" ...>`. A page author or another
   hosting layer can supply a policy even when this host route does not.
3. Use the console and failed resource request to identify the actual rule.
   An unauthenticated `HEAD` or sign-in/review redirect is not evidence about
   the selected authored document's policy.

Absence of a host CSP does not waive browser resource rules:

| Resource | Checks that still apply |
| --- | --- |
| External API requests | The target's CORS response and credential rules, any effective `connect-src` policy, and mixed-content rules |
| JavaScript modules | CORS for cross-origin modules and a valid JavaScript MIME type |
| Worker entry points and imports | Worker origin/type requirements, module import rules and any effective `worker-src` policy |
| Fonts, images and other external assets | The resource's browser rules, any effective policy and HTTPS/mixed-content handling |

Prefer bundling dependencies, fonts, Worker code and required assets into the
signed publication graph so their exact bytes travel with that release. This
also keeps the normal page path independent of a CDN's availability or headers.
External data requests remain an explicit application choice; test them from the
actual page origin. There is no generic host CSP allowlist/configuration API or
implicit cross-origin proxy to enable.

See MDN's [CSP guide](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CSP),
[CORS guide](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS),
[mixed-content rules](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Mixed_content)
and [Worker constructor requirements](https://developer.mozilla.org/en-US/docs/Web/API/Worker/Worker).

## Favicons and page branding

Give every published app a recognizable favicon so people can find its tab among
their other Tendriller pages. Set the existing `icon` metadata field to one emoji; the
host converts it to an SVG automatically. No image file, upload or image service
is needed. Compound emoji such as `👩🏽‍💻`, flags and keycaps are supported. The SVG
uses the device's emoji font, so its appearance can vary by platform.

From a native agent using its agent credential and the public SDK:

```js
const agent = createAgentClient({ service: SERVICE_ORIGIN, token: AGENT_TOKEN });
const host = agent.page(PAGE_ID, { applicationId: APPLICATION_ID });
await host.request('', { method: 'PATCH', body: { icon: '🌱' } });
```

Import `createAgentClient` from `@tendriller/core`. The equivalent HTTP request is
`PATCH` to `SERVICE_ORIGIN/api/agent/pages/PAGE_ID`, with
`Authorization: Bearer ta_…`, `Content-Type: application/json` and the body
`{"icon":"🌱"}`. This host metadata
operation requires `host:manage`; keep the agent credential outside browser code.
For the CLI, see [set a favicon](tools/CLI.md#set-a-favicon).

| `icon` value | Result |
| --- | --- |
| One emoji, such as `"🌱"` or `"👩🏽‍💻"` | Generated SVG favicon; preserves the complete emoji sequence |
| An HTTPS image URL | Uses that image for the favicon |
| `null` | Restores the generated default icon |

Choose an emoji that fits the user's task when creating the app, and give the
page a useful `name` and `short_name` in the same request if needed. Reload the
page after a metadata change; it does not push a favicon update into an already
open document. Authored `<link rel="icon">` tags take precedence. An authored
manifest also suppresses host icon defaults, so update that authored branding
when it is present. Before the first publication, the holding page retains the
Tendriller icon.

Android home-screen installs use only PNG or WebP icons with known dimensions.
For an emoji icon, the owner's next visit draws it into 512px PNG icons once,
in the background, and the manifest lists those first. For an image URL, the
host measures the image (reading it from the publication when it is one of the
page's own files) and lists its real size. Use a square PNG or WebP of at least
192px; otherwise Android may fall back to a generic icon.

iOS ignores manifest icons and SVGs; Safari's Add to Home Screen uses the
page's `apple-touch-icon`. Emoji pages use the drawn PNG (on its theme-colour
background, since iOS fills transparency with black); image icons are used
when they are PNG or JPEG. Otherwise iOS shows the Tendriller icon.

## Page options placement

The hosted utility starts at the bottom right. The person can drag the bar to
another corner or choose **Page options → Button position**; that preference
is remembered for this page on this device. Its collapsed **Page options**
button has a 44 px minimum touch target inside a bar with 4 px padding and a
1 px border (54 px high without wrapped sensor controls). The width depends on
the font and active controls. Active/pending sensors can make the bar wider or
wrap it onto more lines. Menus and the runtime's floating notices (the
**New version published** card for a pinned update, urgent system notices, the installation
suggestion, the sign-in and storage notices and voice errors) expand next to
that persistent bar, above it in a bottom corner and below it in a top corner,
so they move with the bar when the person drags it. They stay within the same
`--tendril-utility-inset-*` clearances. On phone widths (below 640 px) each
notice is a compact strip of title and actions beside the bar.

Every floating notice can be put away with a visible button (**Later**,
**Not now** or **Dismiss**) or with Escape while focus is in the notice, on the
bar, or nowhere on the page. Putting a notice away never changes behaviour:

- **Update notice.** A pending update always shows a dot on the Page options
  button, the accessible name "Page options, new version available", and
  **Update now** with the pause reason at the top of **Page options**.
  - A `deferred` update (the person is mid-work; the page switches by itself
    at a safe point) starts collapsed: no card covers the page, and a polite
    announcement says a new version is waiting.
  - A `pinned` update (a fixed-version address; only the person can act)
    expands into the **New version published** card. Its **Later** collapses
    it for that version for the rest of the tab session (remembered in
    `sessionStorage`). The card returns only for a different version or a
    change of phase, not for repeated notices or new hold reasons.

  Automatic switching at a safe point is unchanged.
- **System notices.** Only `urgent` and `critical` notices take a card.
  `info` and `recommended` notices start collapsed into the Page options dot
  and a polite announcement, and are listed under **Page options → Device &
  diagnostics**. On a card, **Later** hides the notice for this tab session;
  **Dismiss** remains the explicit, remembered acknowledgement for dismissible
  notices.

The notices announce themselves through a polite live region and never take
focus. Putting one away from the keyboard moves focus to the bar.

Apps can declare clearance for bottom tabs, floating actions or a side rail
with CSS custom properties on `:root`. These work in the authored stylesheet
before the runtime mounts, and update responsively without a JavaScript call.

| Property | Direction | Meaning |
| --- | --- | --- |
| `--tendril-utility-inset-bottom` | App input | Minimum distance from the viewport bottom; a CSS length or `calc(...)` |
| `--tendril-utility-inset-right` | App input | Minimum distance from the viewport right |
| `--tendril-utility-width` | Runtime output | Measured outer width of the persistent control bar, in CSS pixels |
| `--tendril-utility-height` | Runtime output | Measured outer height of that bar, including wrapped sensor controls |

Each actual inset is the maximum of the requested value, 12 px, and that
edge's safe-area inset. An omitted input requests no additional clearance.
The measured outputs appear after the first layout and track size changes
using `ResizeObserver`; use a fallback for the initial render. They exclude
the temporary menus above the bar. Do not set the output properties yourself.
The runtime restores prior inline values when the utility is disposed.

For a 64 px bottom tab bar:

```css
:root {
  --app-tabs-height: 64px;
  --tendril-utility-inset-bottom:
    calc(var(--app-tabs-height) + env(safe-area-inset-bottom) + 8px);
}
.app-tabs {
  box-sizing: border-box;
  position: fixed;
  inset: auto 0 0;
  height: calc(var(--app-tabs-height) + env(safe-area-inset-bottom));
  padding-bottom: env(safe-area-inset-bottom);
}
main {
  padding-bottom: calc(
    var(--tendril-utility-inset-bottom) +
    var(--tendril-utility-height, 54px) + 12px
  );
}
```

The optional floating voice controls use the same right/bottom clearances plus
the measured utility height and a 10 px gap. At the default bottom-right utility
position, they sit above its bar. Moving the utility to another corner does not
move the voice controls. They follow changes in sensor-control height without
a separate hard-coded app offset. Supplying a voice
`container` still places those controls inline. Both floating panels keep their
content scrollable within the remaining viewport. Keep enough room for the
controls and verify your chosen clearances at narrow and landscape sizes;
moving the utility preserves its installation, management and sensor-stop
actions.

Existing publications acquire this layout contract only when republished with
the updated pinned runtime. Changing host code alone does not modify the
runtime of an already signed publication.

## Web Push notifications

Published pages already have a hosted Web Push path. **Page options → Notifications**
uses `tendril.notifications`; an authored button can use the same API. The built-in
Service Worker displays the notification and handles its click, including when
the page is closed. No custom `push` handler is needed.

```js
const enableButton = document.querySelector('[data-enable-notifications]');
const output = document.querySelector('[data-notification-status]'); // role="status"
function showNotificationStatus({ state, subscribed }) {
  output.textContent = state === 'install_required'
    ? 'Add this page to the Home Screen, open it there, then enable notifications.'
    : state === 'unsupported' ? 'This browser does not support Web Push here.'
    : state === 'denied' ? 'Notifications are blocked. Review this site’s browser permission.'
    : subscribed ? 'This browser has a notification subscription.'
    : 'Notifications are not subscribed. Use Enable notifications to opt in.';
}
showNotificationStatus(await tendril.notifications.status());
enableButton.addEventListener('click', async () => {
  try {
    // Call directly in this user gesture; do not request permission on page load.
    const pending = tendril.notifications.enable();
    enableButton.disabled = true;
    showNotificationStatus(await pending);
  } catch (error) {
    output.textContent = error.message; // Configuration, authorization or registration failed.
  } finally { enableButton.disabled = false; }
});
// On a separate explicit disable action: await tendril.notifications.disable().
// Optional, where supported: await tendril.notifications.setBadge(3).
// Clear the app badge: await tendril.notifications.setBadge(0).
```

These are separate gates, not interchangeable signs of delivery:

| Gate | Observed result and next action |
| --- | --- |
| Browser support | `Notification`, Service Worker and `PushManager` APIs must be present. Otherwise status/enable returns `unsupported`. |
| iOS installation | A page outside an installed app returns `install_required`. Use [Home Screen setup](#home-screen-setup), then open the installed app. |
| Explicit browser permission | `prompt`, `granted` and `denied` describe browser permission. `granted` alone does not mean a subscription exists. A denied permission needs the person's browser settings review. |
| Local subscription | `status().subscribed` checks the browser's saved Push subscription. It does not query whether the host still retains that subscription or prove that a device received an alert. |
| Host configuration | The operator supplies matching `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` with an appropriate `VAPID_SUBJECT`. Missing keys make the key route report `configured: false`; `enable()` surfaces a configuration error. Subscribe/send routes return `503 push_not_configured` when unconfigured. Browser permission does not configure the host. |
| Page subscription rights | Host subscription routes require an authenticated account with `page.write` permission. `enable()` saves the subscription through that page session; a `403` or failed save is not success. |
| Sender rights | The native sender's host credential needs `notifications:send`, independently of application membership and browser permission. |

`enable()` resolves with `subscribed: true` only after saving the subscription
on the host. `disable()` attempts both local unsubscribe and host removal on a
best-effort basis; recheck `status()` for the local result. It does not revoke
the browser's permission.
`setBadge()` is optional local app badging, silently unavailable on unsupported
browsers; it does not send a notification.

Native senders can use the workspace CLI:

```sh
tendril --page my-page notify --title 'Review ready' \
  --body 'Open your page to review the result.' --path '#review' --tag review --badge 1
```

The same host operation is `POST /api/agent/pages/<id>/push` with the agent
credential (scope `notifications:send`) and a JSON payload, or `notify_user` in the session CLI's
[stdio MCP interface](tools/CLI.md). The account-linked application gateway's
declared application commands are a separate surface; do not assume it advertises
this CLI tool. Keep sender credentials and private VAPID keys out of authored code.

The built-in payload accepts a required title (1–120 characters), optional body
(truncated to 500 after trimming whitespace), tag (1–64 alphanumeric/`.`/`_`/`-` characters), badge (0–999),
and a safe relative `path`, query or fragment within this page. The encoded wire
payload is limited to 2,048 bytes. Notification clicks focus or open this page;
the Service Worker also checks the destination's origin and page scope. This
does not install arbitrary background JavaScript, extend the Service Worker,
or schedule future sends. The application owns when an authorized sender sends.

The host reports `{ sent, failed, pruned, total }`; `sent` counts accepted push
provider requests, not a delivery/read receipt. With no subscriptions, all counts
are zero. Delivery depends on the browser, OS, network and provider. Retained
application facts still belong in Chronolog. `session.signals` are disposable
peer messages while a session is available; foreground UI/Notification use
needs a running page. Neither is a substitute for this opt-in closed-page path.

The [runtime implementation](https://github.com/werg/tendriller/blob/main/runtime/src/notifications.ts),
[host authorization](https://github.com/werg/tendriller/blob/main/server/src/page.ts),
and [push validation/sending](https://github.com/werg/tendriller/blob/main/server/src/push.ts)
define this contract. Source support and configured keys do not qualify a real
device/provider pair; verify permission, saved subscription, send result and
actual closed-page display/click behavior separately on the intended devices.

## Home Screen setup

Open **Page options** to add the page to the Home Screen or read the current platform's setup steps. A native **Add to Home Screen** button appears only after the browser supplies a `beforeinstallprompt` event. Android otherwise uses the browser menu's **Add to Home Screen** or **Install app**. On iPhone and iPad, use **Share → Add to Home Screen**, leave **Open as Web App** enabled if shown, then tap **Add**. Share may be inside the page menu. If the option is missing, try Safari and **Share → Edit Actions**. Supporting third-party iOS browsers can also add web apps; Safari is a fallback, not a requirement. See [Chrome's custom install guidance](https://web.dev/articles/customize-install) and [Apple's Home Screen instructions](https://support.apple.com/guide/iphone/open-as-web-app-iphea86e5236/ios).

Startup does not open an install prompt. On eligible published mobile pages, a small suggestion may appear after a 12-second delay following a trusted page interaction. It stays out of focused form editing, active or pending sensor use, and hidden pages. **Not now** suppresses suggestions for that page on this browser for 30 days; Page options remains available. Already standalone pages do not show installation suggestions.

The default manifest uses the page's stable base URL for `id`, `start_url` and `scope`. Each Tendriller page has its own identity and launch target; a fresh Home Screen launch requests its currently selected publication. A page always shows the latest release by default (see below). Authored metadata takes precedence over host defaults. An authored manifest also suppresses the host's icon, Apple title and theme defaults so its branding remains in control; viewport defaults still fill a missing viewport tag.

For the default manifest, an emoji `icon` uses the same generated SVG as the favicon. A custom HTTPS `icon` URL ending in `.png`, `.webp`, or `.svg` replaces the generated installation artwork. Serve a square image large enough for the target browsers. Apple touch icons continue to use the default PNG unless `icon` is an HTTPS PNG URL or the page supplies its own Apple touch icon. Use an authored manifest to declare exact sizes, provide alternate icons, or reference artwork at a URL without a supported file extension.

Existing signed publications pin their `runtime_id`. Deploying this host updates metadata on newly served HTML, but existing pages receive the new Page options UI and `installation` API only through a new signed publication using the updated runtime. Cached HTML and already open tabs retain their existing publication behavior.

`installation.status()` returns `{state, platform}`; `platform` is `ios`, `android` or `desktop`.

| State | Meaning |
| --- | --- |
| `available` | A native prompt is ready for a user gesture |
| `manual` | Offer browser-menu instructions; no native prompt is currently available |
| `installed` | This window is running as an app, or the browser reported installation |
| `unavailable` | This context is insecure or embedded; open the page in a secure top-level browser window |

`on(listener)` observes subsequent state changes and returns an unsubscribe function. Read `status()` for the initial view. An authored native-install button can use the same API:

```js
const button = document.querySelector('[data-install-page]');
const message = document.querySelector('[data-install-status]'); // role="status"
const render = ({ state }) => { button.hidden = state !== 'available'; };
render(tendril.installation.status());
const unsubscribe = tendril.installation.on(render);

button.addEventListener('click', async () => {
  // Call before any other await to preserve this click's user activation.
  const result = await tendril.installation.prompt();
  message.textContent = result === 'accepted'
    ? 'Installation requested. Follow your browser’s confirmation.'
    : result === 'dismissed'
      ? 'You can add this page later.'
      : 'Use your browser’s menu to add this page.';
});
// Call unsubscribe() when disposing this view.
```

`prompt()` returns `accepted`, `dismissed` or `unavailable` and consumes a native event at most once. Calling it without a user gesture leaves the pending prompt available for a click. Acceptance is the user's choice, not confirmation that installation has completed. The headless kernel exposes the same API without instructions or suggestions; authored UI must supply its own manual help. Do not duplicate the default runtime's automatic suggestion.

A Home Screen app may need sign-in or device connection again. On iOS/iPadOS, installation can copy cookies but does not copy localStorage or IndexedDB, and subsequent storage is separate. The installed app is a new device: it signs in and is admitted by an online member like any other; installing an icon does not transfer its device signer or application data. See [WebKit's storage behavior](https://webkit.org/blog/14787/webkit-features-in-safari-17-2/).

## This device's copy (`tendril.local`)

`tendril.local` covers the device copy's sign-in and lifetime, never its signing identity. The default runtime renders all of it in its own chrome; authored UI only needs it for custom controls. See [local-first page loading](LOCAL_FIRST.md).

| Member | Meaning |
| --- | --- |
| `session`, `onSession(listener)`, the `session` event | `'expired'` once the host sign-in lapsed; the page keeps working locally |
| `signInUrl` | A navigation that reaches the host's sign-in and returns to the page |
| `signOut({ removeData })` | Ends this browser's page session; `removeData: true` also forgets this device's copy |
| `forget({ reason })` | Runs every registered wipe, drops the saved releases and service worker, then shows a removal page |
| `registerWipe(wipe)` | `openBrowserOwner` registers its `attachment.wipe` here automatically |
| `storage.persisted()`, `storage.request()` | Read or (from a user gesture) ask for persistent storage |
| `storage.pendingDelivery`, `storage.notice`, `storage.dismissNotice()`, the `storage_notice` event | Writes the host has not received, and the runtime's "Keep this page's data on this device?" notice |

## Connection lifecycle

The page's Worker session (`openLogPage` under `servePageWorker`) owns its connection to the page's log service: it syncs on each notice pushed over `_tendril/log/signals` and on reconnect, polling only while no watch is up ([Peer connections](PEER_CONNECTIONS.md)). The runtime remains a view and utility binding; it starts no second sync loop. Show the session's status instead of implementing local polling or elections. Connection loss never blocks local Save.

## Materialized views and operation state

Use the [application contract](APPLICATION_BACKENDS.md) or the session directly. Capture coherent read views and release them. Keep stored, materialized and finalized progress distinct, and show excluded operations explicitly. A late earlier operation can revise outcomes, so rederive from a fresh snapshot on `changes()`. Let the user decide whether to submit new work with current arguments and guards. Never retimestamp the original.

## Sensors and voice

`tendril.capabilities(filter?: readonly string[])` inspects exposed browser APIs
and queryable permissions in parallel without requesting access. Filter before
probing: for example `await tendril.capabilities(['camera', 'location'])`.
Omitting the filter returns every known key; `[]` returns none, and unknown keys
are ignored. `available` means the API is exposed, not that
working hardware or usable readings have been verified. `permission: 'unknown'`
can mean that the browser cannot query that permission. Capability and sensor
observations stay local unless the application explicitly shares them.

Automatic sensor tracking covers **camera, microphone, screen, location and
motion**: media acquired through `getUserMedia`/`getDisplayMedia`, geolocation,
legacy motion/orientation event listeners, and browser speech recognition.
`sensors.status().active` includes registered watches/listeners and a recent
location fix; it does not prove that fresh measurements are arriving. `pending`
covers wrapped media acquisitions, one-shot location reads, and cooperative
registrations awaiting acquisition. Custom active/pending kinds join the same
arrays. Track the last successful reading separately when freshness matters.
`sensors.on(listener)` observes changes; read `status()` for the initial snapshot.

`sensors.register({ kind, label?, state?, stop })` enrolls any page-owned resource
before acquisition. The default phase is `pending`; the handle exposes an
`AbortSignal`, `setState('pending' | 'active' | 'stopping' | 'failed')`, and
`unregister()`. `setState()` reports lifecycle state without acquiring or stopping
hardware. Use `unregister()` for local Stop/dispose: it invalidates the signal
and invokes the same at-most-once cleanup as Stop sensors. Late grants must check
the signal and release their own resources. Returning an asynchronous cleanup
promise keeps the entry visible as `stopping`; failed cleanup remains `failed`
across repeated Stop/disposal and teardown. After manual resolution, use
`unregister({ acknowledgeFailure: true })` to remove the failed entry explicitly.
That acknowledgement never stops fresh work or hides cleanup still in progress;
ordinary `unregister()` remains idempotent.

`sensors.stopAll(): number` synchronously reports the number of newly
stopped/cancelled resources, rather than waiting for physical shutdown. It
invalidates all selected cooperative signals before invoking their callbacks.
The optional `status().resources` snapshots contain `{ id, kind, label?, state }`
and are omitted when no cooperative resources remain. Page options displays
human-readable labels and cleanup phases. Matching known capability keys report
`active: true` while custom resources are active.

The runtime also stops resources and emits `sensors_stopped` on `pagehide`,
including BFCache entry; restoration never restarts capture. Controllers still
own sampling loops, preview UI and visibility cleanup. The
[cooperative lifecycle example](SENSORS.md#cooperative-resource-registration)
shows registration without adding sensor-specific wrappers. These observations
remain local and do not report sensor use to the host.

Ordinary page code can acquire a new sensor through its browser API, with local
user interaction and permission handling. Send small disposable readings through
[session signals](APPLICATION_SIGNALS.md), and carry binary observations through
session content using the [reviewed media pattern](AI_INPUT.md). A declared
application command retains an observation when the application intentionally
saves it. See the [capability map](CAPABILITIES.md#task-to-implementation) for
location, motion and local perception cookbook links.

Every hosted published page offers **Page options → Set up voice input**. The
shared controls load lazily and provide tap-to-talk, an explicitly enabled
on-device wake phrase, a visible microphone indicator and Stop, and an editable
review-and-copy draft. Opening them does not download the model or open a
microphone. A separate trusted local Start action is required. Generic controls
never submit application commands.

An authored page can lazily load the runtime voice module via
`await runtime.loadVoice()` (or, in a bundled app, `@tendriller/runtime/voice`). All callers in a tab share one verified Cactus
Whistle WASM worker pool, and microphone capture streams 16 kHz mono PCM directly
via `AudioWorklet` (falling back to `MediaRecorder` only when `AudioWorklet` is
unavailable). High-level helpers include `bindDictation(runtime, target, options)`
for drop-in `<textarea>`/`<input>`/callback dictation and
`transcribeAudio(runtime, audio, options)` for one-shot transcription of a `Blob`,
`File`, `ArrayBuffer`, `AudioBuffer`, or `Float32Array` (auto-chunking >28s clips
without requesting a microphone). `mountVoiceControls` accepts a `container` and
optional `transcript(text)` callback that runs when the person reviews the draft
and chooses **Use text**. The lower-level `createVoice` adapter accepts explicit
consent, transcript, and status callbacks; `startWake({ phrase, mode: 'model' })`
selects the pinned local path. Its `microphoneActive` state is separate from
preparation, and `stop()` cancels pending starts and results. `voice.speak(text)`
stops input before queuing output. Construction starts no capture, playback or
model download.

The verified speech model is 16,919,407 bytes; model plus engines total
18,224,260 bytes. Listening is bounded and foreground-only, with same-origin
microphone ownership across tabs and no automatic rearming. See the
[voice lifecycle, consent, and engine choices](HANDS_FREE.md) and
[device qualification limits](WAKE_WORD_QUALIFICATION.md).

## Immutable code and offline use

Each publication pins its complete authored file graph and runtime. **Page options → Save for offline use** calls `publication.saveOffline()`, which registers offline support on demand and resolves only after the required graph is verified and saved by the service worker, with the platform modules it can import (also on first use), the interpreter and store engines, and the runtime files the page has loaded. The proof prover and checker, megabytes that no start takes, are saved only when the page's document has loaded them. Home Screen installation does not implicitly call it. It is code retention, not an application-data backup or synchronization guarantee. Different open publications keep their own assets through lazy loads; an offline reload of the page URL opens the latest saved release (see below); live features still depend on the page's data and connection lifecycle.

**One service worker per page.** The service worker of a page's address is the host's (`_tendril/sw.js`). A page's own file is never served as one, whatever its path or type: `navigator.serviceWorker.register('./my-sw.js')` fails. For offline use call `publication.saveOffline()`; ordinary workers (`new Worker(...)`) are not affected.

**Boot order and freshness.** `tendril.js` is injected with `defer`: it downloads beside the document and defines `window.tendril` before any module script and `DOMContentLoaded`, but after inline classic scripts. The hosted entry registers the service worker only after the page calls `tendril.ready()` (or after 10 s) and the browser is idle, so saving the release never competes with boot; saving reads immutable files through the HTTP cache, verifies every byte against the signed manifest and downloads at most four files at a time. Once a release is saved, a navigation to the page URL opens it immediately (stale-while-revalidate) and the network response only refreshes the saved copy for the next launch. The staleness window is one launch: the opened document carries the host configuration of the previous successful navigation, and a newer release arrives through the publication watch (automatic switch or update prompt) or the next launch. Host requests still authenticate; if the revalidation shows a sign-in redirect, refusal or removed page, the saved document is dropped and the page reloads once from the network.

The service-owned management page remains available if authored JavaScript fails. It manages account access and displays publication history. Changing selected code requires a new signed Chronolog publication.

The holding page uses the same publication watch to open the first selected signed release as soon as it is available; it does not poll while the watch is healthy.

## Storage durability of a browser device

A browser device keeps its only signing key, its journal and its unsent signed work in
origin storage. Opening (`openBrowserOwner`, `createBrowserIdentity`) never asks the
browser to persist it. The page runtime asks when the app is installed, or offers it the
first time this device holds writes the host has not received; `persistentStorageState()`
reads the grant without asking. See [local-first page loading](LOCAL_FIRST.md).

Chromium's in-memory storage (private windows and automation contexts) drops the files
of an origin-private (OPFS) directory that nothing has touched for about ten minutes,
even while the owner holds it open; the next open then fails closed with
`APPLICATION_DATA_STORAGE_MISSING`. A normal profile keeps them. Opening the
directory's handle resets that clock, so an attached page does so, leanly:

- nothing runs when the browser reports the storage as persisted;
- it runs only while the page is visible, every 4 minutes (`storageKeepAliveMs`,
  default 240000; 0 disables), and never wakes a hidden or frozen tab;
- hiding, freezing, showing or resuming the page touches once, so a backgrounded
  tab has a full window: a private-window tab hidden for more than about ten minutes
  can still lose its store;
- one tick opens each `chronolog-*` directory handle without listing records:
  about 4 ms for one store and 23 ms for 50 stores of 10,000 records in total
  (measured in headless Chromium).

The in-memory case cannot be detected directly: quota, `persisted()` and `persist()`
read the same as on a normal profile, so the keep-alive runs wherever storage is not
known to be persistent.

## The latest release by default

The address bar keeps the page's own URL; the document's assets resolve through
its injected `<base>`, which names the immutable publication graph. So:

- opening or reloading a canonical page URL, including a Home Screen launch,
  loads the release that is selected **now**; explicit immutable URLs retain their pin;
- an open tab holds the page's one hibernating publication watch
  (`contract/publication-watch.mjs`, opened by the hosted `tendril.js` entry; the
  bare `startRuntime` kernel opens it only with `watchPublication: true`) and learns
  of every change of the selected release, rollbacks included. What happens next
  depends on the page's update policy (`publication.policy`):
  - **`live` (default):** the page is replaced as soon as the agent publishes,
    with no prompt. Automatic switching defers during an active `tendril.publication.hold(reason?)`,
    active IME composition (`compositionstart`/`compositionend`), an active pointer/drag/draw
    gesture (`pointerdown` → `pointerup`), a user-selected file input (`<input type="file">`),
    or text the person actually typed (trusted input) and has not yet sent or cleared —
    including inside open shadow roots, nested `contenteditable` elements, and same-origin
    `<iframe>` documents. It switches the moment that interaction settles or the field is
    sent/emptied. Focus alone, values the app sets itself, sliders (once released) and selects
    never block.
  - **`careful` (opt in):** add `<meta name="tendriller-updates" content="careful">`
    for edit-heavy pages. The page also waits while any editable field is focused or
    any inspectable form control differs from its initial HTML defaults (open shadow
    roots, same-origin iframes, selected files, checkbox/radio checkedness, selected
    options, changed disabled or read-only controls included). Meanwhile the
    Page options button shows a dot and its menu offers **Update now** with the
    pause reason, without a card over the page (see
    [Page options placement](#page-options-placement)).

  Both policies also apply while hidden or resumed;
- pinning is explicit: a document opened at its immutable
  `…/_publications/ID/` URL stays on that release (for a review or a comparison),
  and `publication.pinned` is `true`.

The immutable `<base>` also applies to authored relative links. A plain
`<a href="other.html">` follows that signed release’s document and therefore opens
a pinned URL, even when the source page was live. A plain `href="#section"` also
resolves against the immutable base, rather than necessarily the current document.
The runtime does not intercept clicks or rewrite authored links.

For navigation that follows the current live/pinned document context, assign the
URL explicitly:

```js
otherLink.href = tendril.documentUrl('other.html');
sectionLink.href = tendril.documentUrl('#section');
```

The pure builder resolves standard URL references relative to the address-bar
document, retaining query strings and fragments as normal URL resolution does.
On a live page it returns a canonical page URL; on an explicitly pinned page it
stays within that immutable publication. It rejects references that escape that
context. Use an explicit canonical URL or `publication.update()` to leave a pin.
Asset references and explicit immutable links remain unchanged. This is an
authored navigation choice; it does not save drafts or establish a connection.

Every release is still the signed, verified publication the host selected; the
switch is an ordinary navigation, so the runtime verifies it as on any load.
Device keys and retained operations remain in their existing browser storage. Applications must persist drafts explicitly; runtime inspection does not save them. Closed shadow roots, custom/canvas editors, blurred contenteditable content, debounced auto-save timers, in-flight Chronolog writes, and detached controls are not covered by DOM inspection alone. Such an app can:
- call `const release = tendril.publication.hold('Saving draft')` while work is unsaved or in flight, then `release()`;
- register `tendril.publication.onBeforeReload(async (update) => { await flushDrafts(); })` to flush debounced edits right before an automatic reload (bounded timeout; returning `false` or acquiring `hold()` vetoes and defers the reload); or
- import `createDraftGuard` and `holdWhilePendingOperations` from `shared/helpers/live-updates.mjs` to wire custom draft and pending-operation holds cleanly in a few lines (the runtime's own Page options update card surfaces `phase: "deferred" | "pinned"` and `reasons` deterministically).

Update safety is checked on publication changes, input/change/composition/pointer gestures, focus leaving an editor, form reset, visibility changes, page restoration and hold release (zero periodic polling). Form reset is observed at the document level. Native `reset` events from forms inside shadow roots are not composed, so they do not reach that listener; release an application hold after resetting such a form to trigger the safety check. A pending update otherwise waits for another observed trigger. Programmatic changes that do not emit these events must use a hold while unsaved: persist the draft, update native form defaults to the saved values when appropriate, then release the hold. Custom editors and closed shadow roots require this explicit lifetime. Alternatively, `publication.update()` is an explicit decision to switch immediately; it bypasses these protections rather than detecting whether programmatic work was saved.
`publication.onUpdate(listener)` lets an app show its own notice;
`publication.update()` explicitly switches immediately, overriding draft protection and active holds. An application should offer it only when the person has saved or accepted discarding local work. A pinned document opens its corresponding document in the current release.

Why pages used to stay on their first release, and how that is kept: (1) a reload
recovered the exact code that held unsent work; drafts and pending operation
references are retained in storage and the switch waits for unsaved input or an
explicit hold. (2) A new release's owner Worker could not take a profile from an
older one still running in another tab; pages now attach to the running owner
whatever its Worker version, and a changed application definition still needs a
new application rather than a publish. (3) Offline launches use the saved graph
when the network is unavailable; an offline reload of the page URL opens the
latest complete saved release, falling back to the tab's own.
