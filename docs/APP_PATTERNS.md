# Reuse the application helpers

Start with [setup](BUILD_AN_APP.md), [ownership/bootstrap](SESSION_BOOTSTRAP.md), and [capabilities](CAPABILITIES.md). A rich application needs domain views, not a JSON editor or a form mirroring storage fields.

## Connect the browser

`worker.mjs` calls `servePageWorker` (`@tendriller/kit/helpers/page-worker`), which opens the page's log session with `openLogPage` (`@tendriller/core/log-page`) over the profile's IndexedDB store: a device that holds the page opens locally, then syncs with the page's log service. `page.mjs` uses `openBrowserOwner` and installs `createApplicationBackend(session)` into the runtime. `shared/helpers/browser-profile.mjs` supplies the same stable profile for every document. Never gate Save on network, discovery, or native-provider reachability.

The Worker also serves the page owner's `admission.*` methods (`pageOwnerExtensions` from `@tendriller/core/log-admission`) as the session's `extensions`. A signed-in browser joins the log with the host's attestation and waits until an online member seals it the page's keys; mount `shared/helpers/devices-view.mjs` (`mountDevices({root, session, pageUrl, onAttention})`; `onAttention()` fires when a new device waits for this administrator or an admit/invite link is opened, so a page can bring its Devices sheet forward) for the waiting banner, devices and agents list, New device notices, Remove device (which always rotates every key group the device held), pending Approve, the paranoid-mode switch, invites and invite-link redemption. Device linking is one gesture: a waiting computer shows an "admit me" code and a member device shows a single-use invite, each rendered locally with `tendril.qrSvg(text, { sizePx, label })` and shown as a plain link when the URL is too long for a QR code. A same-account device is usually admitted automatically within seconds, so the code appears only after a short grace period. It re-renders each coherent `{topic:'admission', state}` notice; actions run in the owner. No ordering pause exists. SQL permission grants remain ordinary transactions, separate from crypto membership.

### Match an application-owned palette

Set the connection card's color properties on its mount container or `:root`.
Inherited authored values survive the helper's stylesheet injection and later
state renders. For an app-selected dark palette even while the system prefers
light:

```css
#connection-slot {
  color-scheme: dark;
  --tc-bg: #171b2a;
  --tc-fg: #f3f4ff;
  --tc-muted: #b8bfd9;
  --tc-border: #596581;
  --tc-accent: #c4b5fd;
  --tc-accent-fg: #211942;
  --tc-accent-hover: #ddd6fe;
}
```

The roles cover the surface, title, muted text, borders, spinner/focus accent,
action text and action hover. Omit `--tc-accent-hover` to reuse an overridden
`--tc-accent` on hover. Without overrides the card retains its light and
system-dark defaults. The application owns theme choice: `color-scheme: dark`
alone does not activate a `prefers-color-scheme` media query. These hooks change
colors only; connection actions, accessibility and reduced motion are unchanged.

## URL-addressable facets & hot-swappable slots

One Tendriller page can expose multiple URL-addressable views (**facets**) over the same Chronolog `applicationId` and hot-swap individual UI modules live without reloading the page shell—ideal when an agent continually updates visualizations, whiteboards, slides, or notes during an active WebRTC video call.

### How it fits Tendriller's atomic publication model
- **One atomic signed publication on the host.** The host never tracks independent component versions or partial manifests. Every publish produces one complete, signed, immutable `/_publications/<id>/` tree.
- **Standalone module bundling (`splitting: false`).** Bundle each facet/slot entry (`facets/*.mjs`, `slots/*.mjs`) as its own standalone ES module—separate from `page.mjs` / `worker.mjs`—so editing `facets/stage.mjs` changes **only** its SHA-256 in the publication manifest. If a facet shares code-split chunks with `page.mjs`, changing it will change `page.mjs` or chunk hashes and trigger a full reload instead of a live hot-swap.
- **Live manifest diffing.** When the page's existing hibernating publication watch notifies a new version, the runtime fetches `_tendril/info` once (zero polling or idle traffic) and compares the old and new `PublicationManifest.assets` by SHA-256. If every changed/added/removed path belongs to mounted slots or declared facet prefixes (and neither `runtime` nor `entry` changed), it imports the updated module from `/_publications/<newId>/<path>` and swaps it in-place with zero reload. If offline caching was already enabled on the page, the new publication graph is mirrored into the Service Worker cache in the background.

### 1. Declare `facets.json`

```json
{
  "default": "stage",
  "defaultFor": {
    "role:display": "stage",
    "role:guest+form:phone": "notes"
  },
  "facets": [
    { "id": "stage", "title": "Live stage", "module": "facets/stage.mjs", "description": "Agent-updatable stage" },
    { "id": "notes", "title": "Shared notes", "module": "facets/notes.mjs", "roles": ["owner", "guest"] }
  ]
}
```

Optional `defaultFor` rules (`device:<id>`, `participant:<id>`, `role:<r>+form:<f>`, `role:<r>`, `form:<f>`) and per-facet `roles` let one page route different participants, roles, or form factors to dedicated views automatically; see [Dedicated UIs per participant, role, or device](#dedicated-uis-per-participant-role-or-device-facets) for invite-link target views. When participants need genuinely separate UI codebases or independent personal UI evolution over the same Chronolog state (for example, preparing a `supervisor` overview branch before inviting a supervisor, or giving each collaborator a personal agent-editable branch with read/write ACLs), use **Published Branch Views** (`P~<branch>/`, `window.tendril.identity.branch`, `sessionBranch()`, `mountBranchSwitcher` from `@tendriller/kit`; see [Self-hosted source & Published Branch Views](SELF_HOSTED_SOURCE.md#4-published-branch-views-pbranch-participant-routing--branch-acls)).

### 2. Write a facet or slot module (`facets/stage.mjs`)

Every slot/facet module exports `mount(root, ctx)` and may return a synchronous or async cleanup function:

```js
export function mount(root, ctx) {
  // Default isolation is open Shadow DOM, so styles never leak into the page shell.
  const style = document.createElement('style');
  style.textContent = `.card { font-family: system-ui; padding: 16px; }`;
  const card = document.createElement('div');
  card.className = 'card';

  // Ephemeral UI state (zoom, scroll, local toggle) survives live hot-swaps in ctx.slotState.
  const zoom = ctx.slotState.get('zoom') ?? 1;
  ctx.slotState.set('zoom', zoom);
  card.textContent = `Stage v${ctx.version} (zoom ${zoom}x)`;
  root.append(style, card);

  // Use ctx.signal (aborted automatically before swap/unmount) and return cleanup for subscriptions.
  const off = ctx.app.session.onChange(() => {
    if (ctx.signal.aborted) return;
    /* re-query coherent Chronolog snapshot */
  });
  return () => { off(); };
}
```

### 3. Mount facets (or a single slot) in `page.mjs`

```js
// URL-addressable facets (?view=stage, ?view=notes) with pushState/popstate Back/Forward:
const facets = await window.tendril.publication.mountFacets(document.querySelector('#stage-host'), {
  manifest: 'facets.json', // default
  param: 'view',           // default: ?view=<id>
  context: { session, signals: session.signals, rtc: attachment.rtc },
  onChange({ current, facets: list }) {
    // Update your facet tab bar when the user switches views or the agent adds a new facet in facets.json
  },
  onError(error, { phase }) {
    // If a newly published module fails to import, the previous mounted slot stays alive.
    console.warn('Facet update failed during', phase, error);
  },
});

// Build a shareable URL that opens directly into a specific facet over the same Chronolog state:
const boardLink = facets.url('notes'); // e.g. https://.../s/<page>/?view=notes

// Navigating between views/tabs on a live page:
// Published pages inject `<base href=".../_publications/<id>/">` so relative assets stay immutable.
// Always resolve links and `history.pushState`/`replaceState` targets with `window.tendril.documentUrl(...)`
// (e.g., `history.pushState(null, '', window.tendril.documentUrl('#journal'))`) so tab changes keep
// the canonical live URL instead of accidentally pinning the address to an old `/_publications/<id>/` version.

// Or mount a single standalone hot-swappable slot without URL routing:
const slot = await window.tendril.publication.mountSlot('stage', document.querySelector('#stage-host'), {
  module: 'slots/stage.mjs',
  owns: ['slots/'],
  context: { session },
  isolation: 'shadow', // 'shadow' (default) | 'light'
});
```

### 4. Bundle standalone in `build.mjs`

```js
// Bundle each facet/slot independently (splitting: false) so shell hashes never churn.
await bundle({
  absWorkingDir,
  entryPoints: ['facets/stage.mjs'],
  outfile: 'dist/facets/stage.mjs',
  bundle: true,
  splitting: false,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
});
```

For a facet that shares a live website in a call, see `facets/browser.mjs` in Contrib's `call` template and its guide, *Share a browser in a call or room*. For a bundled facets example, start from `project-hub` (`facets.json`, `facets/stage.mjs`). A call room can use the same pattern to update its stage without dropping video or audio; see the [WebRTC media cookbook](WEBRTC_MEDIA.md).

## Pay for what the visitor looks at

A page costs each visitor in proportion to what that visitor looks at or touches. Every replica
does the first step below. The others happen only when the visitor asks for them:

1. **Fold the signed facts.** Every replica checks signatures, authority and attestations. This
   is cheap and always happens.
2. **Read a view's data only while it is on screen.** Start from the latest checkpoint, not
   from history.
3. **Run programs only when the visitor acts** (types, plays, runs a cell), or when the
   verification policy asks: the Verify button, a page set to `always`, or a sampled audit
   (about 1 in 20).
4. **Fetch files and media when they are about to show.** Prefetch only on intent (a pointer
   resting on a button, or keyboard focus), at most 512 KiB, and never under data saver.

Show how a value was obtained instead of running it again: who signed it, receipts, the notary,
a zk proof. "Signed by Ada · not replayed here" is a complete answer. Verify is one click away.
Never make the display wait for a verification.

`@tendriller/kit/helpers/demand` puts this in one place. Each view declares `visible` and
`interacting`, and the helper does the rest:

```js
import { createDemand, prefetchOnIntent } from '@tendriller/kit/helpers/demand';

const demand = createDemand({ session: () => session });
const view = demand.view('board', { target: { topic: 'board' } });
view.materialize(() => live.subscribe(render));      // subscribed only while shown
router.onShow(shown => view.set({ visible: shown }));
editor.onfocus = () => view.set({ interacting: true });
if (view.executes(step)) await replay(step); else showSigned(step);
verifyButton.onclick = () => view.verify();
prefetchOnIntent(openButton, () => import('./editor.mjs'), { bytes: 90_000 });
```

- A visible view holds a lease on its target. Acting on it acts on the lease. Hiding or closing
  it releases the lease. A background tab counts as hidden.
- `executes(step)` is true only while the visitor acts, or when the verification policy picks
  the step (`never`, `always`, or `{ sample: n }`). It reads the visitor's choice first, then
  the page's `data-verify`.
- `view.attestation()` and `demand.costs()` report how values were obtained and what this
  replica spent: `fetches`, `bytes`, `nodes`, `checkpointBytes`, `instantiations`,
  `executedSteps`, `trustedSteps`, and more.
- The leases, Verify, attestation, costs and evidence come from Chronolog's session. A page's
  session is the page client of its Worker, which serves them as round trips:
  `session.demand.observe`, `act`, `verify` and `checkProof`, plus `session.attestation`,
  `session.costs`, `session.derivationEvidence` and `session.previews`. Verify reports the `fuel`
  it used. If a client is older and lacks a call, `demand-session.mjs` asks the Worker's
  `demand-worker.mjs` instead. That file is also the page's one bridge for `builds.*`. If the
  Worker lacks the call too, the stand-in answers: leases are kept locally, Verify answers
  `unavailable`, attestation is unknown, and costs come from `lazy.counters`.
- `demand.attestation(target)` and `demand.verify(target)` do the same for a target with no view
  (a file, a topic), without taking a lease. `demand.checkProof(target)` checks each proof behind
  the target again here.
- Each result can have its own badge. `demand.factAttestation(factId)` gives the counts that
  `trustBadge` reads, for that one fact's steps, with its `basis`, `claimers` and any `proofRef`.
  `demand.verify({ factId })` re-runs only the claimed steps that fact used. The result is null
  for a fact this replica did not fold: the checkpoint it started from stands for that fact.

`@tendriller/kit/helpers/trust` turns that evidence into plain words, so every page says the same
thing the same way:

```js
import { trustBadge, runVerify, progressText, verifySummary, explainCosts, runCheckProof, checkProofSummary } from '@tendriller/kit/helpers/trust';

const b = trustBadge({ signer: 'Ada', signerKey, mine, attestation: await view.attestation() }, { name });
const one = trustBadge({ signer: 'Ada', attestation: await demand.factAttestation(point.id) }, { name }); // one result
// b.state: 'signed' | 'checked' | 'proved' | 'ran-here' | 'pending' | 'overturned' | 'preview' | …
// b.text:  "Signed by Ada · not checked", "Signed by Ada · checked in your browser", "Proved (zk)"
// b.tone:  a design-system tone; b.detail: one sentence for a tooltip or screen reader
const run = await runVerify({ verify: () => view.verify(), costs: () => demand.costs(), evidence: () => demand.evidence(),
  onProgress: p => { status.textContent = progressText(p); } });   // real counters, read while it runs
status.textContent = verifySummary(run, { signer: 'Ada' });       // matches / overturned, what differed, the fuel it used
if (one.canCheckProof) status.textContent = checkProofSummary(await runCheckProof(() => demand.checkProof({ factId: point.id })));
panel.textContent = explainCosts(await demand.costs()).sentence;   // "You downloaded 1.2 MB; you trusted 14 signed steps and checked 1."
```

A badge says "checked" only when at least one answer ran again here and matched and none is
still taken on trust alone, "proved" only with a checked proof and nothing taken on trust, and
"overturned" whenever any answer did not match. One fact's badge follows its `basis` alone:
"checked" only for `verified`, "proved" only for `proven`, and a plain fact with no step reads
"Signed by Ada" with nothing to verify. "Check the proof again" says the proof holds only when it
checked one and none failed. A peer's preview (`app.previews`) is labelled as
that person's preview, never as checked. `scripts/test/trust.test.mjs` mutates each guard.

**Previews.** A write may carry a small picture of what its author saw, at most 16 KiB. A
visitor who has not opened the view sees that picture rather than running anything. It is
signed with the write, labelled with its author, and never part of the state.
`@tendriller/kit/helpers/previews` handles this:

- `sessionPreviews(session)` gives `list` and `read`. Listing fetches nothing.
- `previewOfWrite(previews, topic, factId)` finds the picture for one write.
- `showPreview(img, preview, { read, shown })` reads its one content node the first time
  `shown()` is true.
- To attach one, pass `preview: { bytes, mediaType }` with the write. `previewAttachment(canvas)`
  makes it from a canvas. Only a public page's writes may carry one, since anyone may read it
  (`PREVIEW_PRIVATE_DOMAIN`).
- Look a picture up by the write's fact id, not its operation id. A reducer that wants its
  state to name the picture records `tx.factId`.

On the Desktop, an app returns one from the frame bridge's optional `preview()`, and a public page
signs it into the save. A point records the save's `factId`. A peer's window summary shows the
point's picture, and Open takes an act lease on the window.

**Builds.** A compile is a build that other devices can reuse instead of compiling again.
`sessionBuilds(session, { domain, topic })` (`@tendriller/kit/helpers/builds-session`) gives
three calls:

- `key(spec)` names the build: Chronolog's `buildKey` of `{ format, source, profile, limits }`.
- `find(key)` gives the program's sha256 that this device may take. That is its own build first,
  else one that enough trusted signers claimed alike. It is null when there is none, when the
  claims disagree, or when the verification policy picked this build to compile again.
- `built(key, ref, format)` records this device's own build. **It writes:** the session keeps the
  build, reports any claim it contradicts, and claims it with this device's next attestations
  when the device attests on a public domain.

The Worker lets only the page's own documents call `built`, never an app frame or a peer. It
also accepts only a key it computed from a spec, in that spec's format. Without builds, `key`
and `find` return null and `built` returns false, so the page shows no comparison. The Desktop's
terminal records each compile this way (`claimCompile` in `build-note.mjs`, domain `os`, topic
`os/desktop`). `scripts/test/builds-session.test.mjs` mutates each of these guards.

Page Workers that trust signed answers (`derive: 'submitters'`) set `prefetch: false`, so a
visitor fetches no program until something runs it. Images below the fold use
`loading="lazy"`, and media from the log uses `whenNearScreen` with `createMediaUrlCache`
(`@tendriller/kit/helpers/lazy-media`).

Three tests check this:

- `scripts/test/lazy-budgets.mjs` gives each template a budget for each stage (background,
  open, interact). `lazy-conformance.test.mjs` replays a second device against that table.
- `lazy-static.test.mjs` reads the templates for eager patterns: warm-ups at start, prefetch
  under trust, eager images, or a second copy of these helpers.
- The same file turns each guard eager, one at a time, and requires the assertion for that
  guard to fail.

The Chronolog OS audit (`docs/notes/lazy-everywhere-audit.md` in Chronolog OS) lists every
remaining eager path, with its reason and size bound.

## Domain views you can import

- **List/detail with stable IDs:** the event notes page derives complete rows from one captured materialized event snapshot. Links select `#note=ID`; the detail is an inspector, while the editor owns separate local drafts per entity. Reordered snapshots do not overwrite textarea values.
- **Relational list/detail/catalog:** the SQL page derives inventory balances, transfer receipts and schema introspection from one captured view. It recomputes counts and detail text; incoming ALTER exposes current fields without publishing code. Missing tables/columns leave the last successful snapshot visible and explicitly **not current**.
- **Reviewed comparison/edit:** use `shared/ui/` list/detail, inspector and reviewed-edit examples for long domain content. Put previous/current/reviewed values beside one another. Submission captures the reviewed guard values; a new snapshot never silently edits the person's pending guard/draft.
- **View-state persistence:** `createViewStore({storage,applicationId,profileId,viewId})` stores independent drafts and original operation references. Wrap unavailable/quota-failing browser storage with an honest visible fallback; do not claim a volatile draft survives reload.

Build new views on the design foundation, `@tendriller/kit/ui/design` (`shared/ui/design.mjs`; guide:
`shared/ui/DESIGN.md`). It provides the app shell with a plain-language sync pill and a ⋯ menu for system
tools, deep-linkable detail sheets, searchable collections, smart inputs with local and agent suggestions,
schema-driven field editors, and `renderValue` for humane values. Serve the extracted starter over local
HTTP and open `/shared/ui/showcase.html` for a living gallery with sample data. The lower-level reviewed-edit
helpers below (`shared/ui/patterns.mjs`) remain available for long-text review and undo.

```js
import {
  mountListDetail, mountInspector, mountComparison, mountInlineReview, mountViewState,
} from '@tendriller/kit/ui/patterns';
```

| Pattern | Interface | Behavior and application responsibility |
| --- | --- | --- |
| Searchable list/detail | `mountListDetail(container, { records, filters, renderDetail, routeKey?, searchLabel? })` | Records contain `id`, `title`, optional `subtitle`, `status` and `searchText`. Filters are `[value, label]` pairs. Search, filter and selected record are URL-addressable; Back and reload restore them. `setRecords(records)` accepts the next coherent query value; `close()` disposes listeners and the active detail. Filtering is over that authorized value, not a second backend query. |
| Inspector | `mountInspector(container, { onClose })` | `show(title, { focus })`, `content`, `hide()` and `close()` support a desktop side panel and narrow detail view. The list/detail composition provides Back to list and restores focus. A standalone inspector supplies its own navigation callback. |
| Compare | `mountComparison(container, { before, after, label? })` | Readable before/after text with explicit headings. Authored values are inserted as text. `close()` removes it. Adapt the presentation for domain fields or line-level code diffs. |
| Inline edit, review and undo | `mountInlineReview(container, { label, value, onSave, onUndo? })` | Keeps an editable draft, previews exact before/after values, saves only reviewed text and offers undo only with an injected callback. The callbacks receive `{ before, after }`; confirm local durable storage (the signed operation exists) before returning `{ confirmed: true, value }`. `observe(value)` handles live values without resolving operations. Failure or uncertainty locks the editor until explicit `reconcile(confirmedValue)`; it does not resubmit or pretend a failed write was cancelled. `close()` stops rendering, not a dispatched command. |
| Empty/loading/error | `mountViewState(container)` then `render({ phase, title, detail?, action? })` | `loading` exposes busy status, `error` exposes an alert, `empty` explains the next action, and `ready` hides the card. An optional action is `{ label, run }`; wire it to a real operation. `close()` removes the view. |
| Connection | `mountConnectionView(container)` from `connect-view.mjs` | Use the real connection state and action. The specimen renders the same component; [the connection route](#connect-the-browser) stays authoritative. |

`renderDetail(record, container)` can return **`{ update(record), close() }`**.
The detail stays mounted while the selected ID is unchanged; fresh coherent
snapshots call `update`, including when their objects have new identities.
Selection changes, record removal and `close()` dispose that detail once. A
renderer returning only a cleanup function (or nothing) still remounts for a
replacement object so a static detail cannot silently show stale data.

A stateful detail updates its display and observes its edited value separately:

```js
function renderSummaryDetail(record, container) {
  const summary = document.createElement('p');
  summary.textContent = record.summary; container.append(summary);
  const editor = mountInlineReview(container, {
    label: 'Summary', value: record.summary,
    // Application handlers capture guards/revision and the original operation ID.
    onSave: change => saveSummary(record.id, change),
    onUndo: change => saveSummary(record.id, change),
  });
  return {
    update(next) {
      record = next;
      summary.textContent = next.summary;
      editor.observe(next.summary);
    },
    close() { editor.close(); },
  };
}
// Pass renderDetail: renderSummaryDetail when mounting the list/detail.
```

`observe(value)` accepts the edited field from the same coherent live view.
Unchanged values preserve draft, confirmation and Undo. A changed value refreshes
a pristine editor; with a draft or saved Undo it keeps that local work, disables
stale Save/Undo, and asks for an explicit review against the latest value or
Discard draft. A background refresh never steals focus or dispatches a command.
The application's command must still guard the exact reviewed baseline.

During a save, observation records the latest value without settling the pending
operation. A matching snapshot can arrive before or after its accepted callback.
A differing concurrent value remains visible as a conflict. A failed or uncertain
callback stays locked even when a later snapshot matches the draft: inspect the
original operation, then deliberately call `reconcile(confirmedValue)`. That
method clears draft/review/Undo; it is not a live-refresh method.

Keep retained drafts and uncertain operation references in the app's existing
draft/submission controller when navigation closes a detail. Closing a renderer
does not cancel a dispatched command. Give independent list/detail instances
distinct `routeKey` values; the helper preserves unrelated URL parameters.

### Compose a map or another companion view

These helpers are application-owned source, not a general component framework.
For a map/list application, adapt the existing `mountListDetail` render path:
compute `route` and filtered `visible` records once, then pass those same values
to the companion. For example, add this call after the existing list rendering:

```js
// paintMap is this application's view adapter, not a Tendriller API.
paintMap(visible, {
  selectedId: route.id,
  onSelect: id => navigate({ item: id }, false, true),
});
```

Keep `locationState()` and `navigate()` as that adapted helper's single route
owner. Its initial render, search/filter changes, `popstate` and `setRecords()`
then update both views without reading private DOM nodes, another backend query
or a second synchronized selection store. The companion must not change route
state while merely rendering it. An application with its own list/router can
instead compose the lower-level `mountInspector`. The shared helper does not
need map-specific options, a state subscription API or another router.

A connected app feeds one declared query through `createLiveView`, adapts those
records for the list, and injects existing command handlers into the editor. Capture
the coherent revision and original operation ID before dispatch. Save and undo
must both use guarded domain commands; an undo is new reviewed work, not deletion
of a journal event. Use the operation/submission helpers below for uncertainty and
recovery. Application content never becomes `innerHTML` in these components.

### Desktop: search, inspector and reviewed comparison

Use keyed entity nodes and explicit selected IDs, not arrival indexes. Reconcile text/rows and order from each snapshot; preserve the active node, focus and scroll. Keep the draft editor separate from inspector rendering. Display changed/retracted outcomes and provenance in the operation inspector rather than incrementing counters from event arrivals.

### Phone: a focused detail with a route back

At 320px use a 16px side gutter with no page horizontal scroll. Stable-ID fragments/deep links and Back must preserve draft state. Keep labels, keyboard focus, long text and cancel/save actions reachable. Hiding an optional agent/media panel must not hide ordinary domain editing.

### Empty, loading, error and connection states

Keep draft fields editable during opening. Enable durable Save when `status.canAuthor` confirms local signing/storage prerequisites, even with zero peers or SQL still materializing. A query error is a view error, not loss of the local intent or a reason to block unrelated offline submissions. Display loading, never-initialized schema, empty domain and stale-last-snapshot states distinctly.

## Agent suggestions (`tendriller.suggest/v1`)

Pages ask the page's connected agent for semantic suggestions: field values, completions, tags, categories and
summaries. The request travels over the [agent request pipe](#durable-agent-requests-and-worker-presence)
(`agentPipe()`), and `createAgentSuggestions(session)` in `@tendriller/kit/ui/design` implements the browser side.
Every agent should answer these requests.

**Request.** One `agentMessage`, sent only when the person taps "✨ Suggest" (never per keystroke):

```js
{ channel: 'chat', room: 'suggest', to: ['<agent public key>'], toHandles: ['<agent handle>'], expectReply: true,
  text: '✨ Suggest 3 tags for “Tags” (name “Oat milk”). Reply with JSON {"suggestions":[{"value":"…","why":"…"}]} — see the suggest convention in APP_PATTERNS.md.',
  data: '{"suggest":{"protocol":"tendriller.suggest/v1","field":"tags","label":"Tags","kind":"tags","want":3,"partial":"","context":{"editing":"tags","values":{"name":"Oat milk"}}}}' }
```

`kind` is `text`, `choice` (with `options`; answer only with listed values) or `tags`. `partial` is what the person
has typed so far. `context` holds the other field values and anything the page adds. The `suggest` room keeps
these requests out of the person's main chat room, while `tendril session inbox`, `tendril hub wait` and
`shouldAgentRespond` still deliver them to the addressed agent.

**Reply.** `{"suggestions":[{"value":"…","label"?:"…","why"?:"one short reason"}]}`, with at most `want` items,
best first. Each value must be ready to drop into the field as-is. Answer in any one of these ways:

- **`tendril agent run` / native code (preferred, nothing durable):** `streamAgentReply(session, { messageAuthor, messageOperationId, text: JSON.stringify({ suggestions }), done: true })`.
- **Durable:** `agentMessage` with `inReplyTo: { author, operationId }` and `data: JSON.stringify({ suggestions })` (or the JSON in `text`).
- **LLM coding agents:** reply to the message with a fenced block, for example `tendril session reply --to <id> '```json {"suggestions":[{"value":"breakfast"}]} ```'` or `tendril hub reply …`.

The browser parses `data`, then a fenced or bare JSON object in `text`, then a bulleted list as a last resort.
Suggestions are shown as chips and applied only when the person picks one. The "✨ Suggest" button appears only
while an agent's card is live in the page presence (its `agent` section) (an agent advertising the `suggest` capability is preferred,
then the primary agent). Requests time out silently after 20 s. Offline, local suggestions keep working.

## Durable agent requests and worker presence

For work an agent must consume, use the executable
[request, receipt, answer and worker-presence pattern](AGENT_REQUESTS.md). It retains
full operation references, author timestamps, durable receipts and answers.
Ephemeral presence belongs to the actual handler's lifetime and implemented topics;
optional durable startup/stop checkpoints remain separate. Match the intended
consumer/topic as well as peer identity when several workers share a signer.

Show stored/materialized operation state separately from seen/answered work, and keep
stopped/stale worker status visible. Verify that stopping only the worker removes
its availability while the native participant stays connected. After a release or owner
replacement, follow the [consumer restart checklist](AGENT_RESTART.md). If the
existing conversation must receive requests while working or after its turn
ends, additionally qualify the actual host through
[same-conversation delivery](CONVERSATION_DELIVERY.md). For Codex this includes
injection into the active turn as well as idle wake; deferred queue admission
alone does not satisfy the active case.

## 1. A coherent reactive query

```js
const live = createLiveView(session, async view => {
  const rows = await view.query('SELECT id,units FROM inventory ORDER BY id');
  return rows.rows.map(([id,units]) => ({id,units}));
}, {onError(error) {
  showLastSnapshotAsNotCurrent(error); // keep drafts untouched
}});
live.subscribe(({value,revision}) => renderDomain(value, revision));
```

A notification invalidates/rederives. It does not append a network arrival to a second mutable UI store. Materialized revisions bind exact effective operation/execution/policy inputs; they are not globally allocated sequences. Provisional event cursors are snapshot-scoped; restart a coherent derivation when the projection changes. Captured reads remain coherent and must be released.

## 2. Independent operation facts

```js
const operation = await session.submit({program,operationId});
showStoredLocally(operation.id); // exact signed intent is durable
const observation = await operation.inspect();
// stored, pending, materialized, status (provisional | accepted | final | refused), excluded
for await (const next of session.operations.subscribe({operationId,signal})) {
  renderOperationFacts(next); // later materialized outcomes can revise
}
```

`materialized()` is the write's outcome as folded here, and that is what an app shows: the write appears at once, and peers see it as soon as it reaches them. It is not irrevocable. `inspection.status` says how far the log has got (`provisional`, `accepted`, `final`, or `refused` as late).

### Finality is an opt-in hook

Finality is a special feature that an app uses for specific transactions. It is never a default
in a page flow, and example code shouldn't wait for it. A write is final once the page log's
signer has anchored it, and no later fact can come before it. By default the signer is the
page's host, minutes after the author time ([Time and finality](TIME_AND_FINALITY.md)).

Wait for it only where everyone must agree before something irreversible happens. Typical cases:

- a payment handed to an outside system;
- a unique name claim;
- an announced vote result;
- a certificate exported to outsiders.

The one example:

```js
// A name claim: two people may claim "maya" at once, and only the first in the log's final
// order gets it. Show the claim at once as pending. Tell the person it is theirs, and hand it
// to outsiders, only once it is final.
const op = await session.command('claimName', { name: 'maya' }, { operationId });
showPending(await op.materialized());          // shown at once, provisional
const final = await op.finalized();             // minutes: the log's signer anchored it
if (final.outcome === 'accepted') confirmClaim(); else showTaken(final.rejectionCode);
```

The kit's `confirmTransaction(op, { onPending, signal })` (`shared/ui/finality.mjs`)
does the same thing in one call.

Everything else, including saves, chat, edits, process input, file writes, installs, key
delivery and agent events, is shown from `materialized()` and never waits.

### Refused writes and page notices

A page can refuse a write after this device showed it: somebody changed the same thing first, access
ended, or it was made offline too long ago. Every page tells the person who made it, without code of
its own: a small notice names the changes that were not saved, why, and offers **Send again** (the
same change as a new write), **Copy** and **Dismiss**. Dismissed, it is gone in every tab and after a
reload. Nothing waits for a verdict to do this.

- Code that reads the outcome of its own write (`(await op.materialized()).outcome`) tells its
  refusal itself; the notice leaves that write alone. Don't read the outcome and stay silent.
- A page with its own place for refusals takes them all with `session.refusedWrites.tell({ show(refusal), hide(operationId) })`.
  `list()`, `dismiss(operationId)` and `sendAgain(operationId)` are beside it. The words the notice uses are in
  `@tendriller/core/refused-writes` (`describeWrite`, `refusalWords`). The Desktop template does this (`refused-writes.mjs`).
- Give a write no person made (a reaction to an event, a report, a transcript) an operation ID that
  starts with `background.`. People are not told when it is refused; diagnostics count it.
- Agents hear of their own refused writes in the next answer of the CLI and MCP; `tendril --page P refusals`
  and the `refused_writes` tool list them.

The notice takes other things a person should know as well:

```js
import { showPageNotice } from '@tendriller/core/page-notices';

const remove = showPageNotice({
  id: 'import:contacts', // one entry per id
  title: 'Two contacts were not imported.',
  advice: 'They have no name. Add one, then import again.',
  actions: [{ label: 'Show them', run: () => openImport() }], // the entry goes when it succeeds
  details: 'rows 14, 92', // folded
  group: 'imports to look at', // what several are called after their number
});
```

Use it for what needs attention and has an answer, not for progress or success.

## 3. Preserve uncertain intent before dispatch

Retain the chosen semantic operation ID and reviewed inputs before the first RPC. After an uncertain response, inspect that original ID. If signed work exists, `session.operations.retry(id)` retries its exact bytes/time/identity and wakes dependencies/replication; it never mints work. If preparation was never stored, only repeat the exact retained command/input/ID. Clear an editor draft only after local durable acknowledgment, and only if it is still the exact text/context that was sent. Keep rejected/excluded originals inspectable. There is no automatic new-identity retimestamping path.

### Keep every action control reactive

Use `createSubmissionState(onChange)` for every write control, including cards
and a persistent detail editor. Eligibility changes when an operation finishes
even if no new data snapshot arrives. Keep record rendering subscribed to the
live view and eligibility subscribed to submission state. Adapt the starter's
existing submission instance and callback with this small multi-control pattern;
do not add a second coordinator alongside it:

```js
// submission-controls-example
import { createSubmissionState } from '@tendriller/kit/helpers/submission-state';

export function createWriteControls(root) {
  const eligibility = { submit: 'canSubmit', retry: 'canRetry' };
  function render(state) {
    for (const button of root.querySelectorAll('[data-write-action]')) {
      button.disabled = !state[eligibility[button.dataset.writeAction]]
        || button.dataset.domainBlocked === 'true';
      button.setAttribute('aria-busy', String(state.working));
    }
    const status = root.querySelector('[data-submission-status]');
    if (status) status.textContent = state.message;
  }
  const submission = createSubmissionState(render);
  const sync = () => render(submission.snapshot);
  sync();
  return { submission, sync };
}
```

For example, both a card's **Save** and the detail editor's **Save** use
`data-write-action="submit"`; retained-operation buttons use `retry` (exact original signed bytes, never a new operation).
Keep a domain-invalid or unauthorized control blocked with
`data-domain-blocked="true"`, and preserve domain checks in its handler too.
After inserting a new card or changing its domain eligibility, call `sync()` to
initialize it from the current snapshot. The callback only updates disabled/busy
state and status text; it does not replace cards, inputs, focus or selection. Use
the [preserved editor lifecycle](#domain-views-you-can-import) for data renders.

Keep the starter's existing local-readiness and operation updates wired to this same
`submission` instance: `submission.update({ attached: true })` once the session is
attached, `submission.application(session.status)` from `session.onStatus` (it sets
`keyReady` from `canAuthor` and `storageReady` from the phase), and
`submission.update({ selected, pending, observed })` from the operation observer. A
view read error is a view error, not a submission gate: `canSubmit` never depends on
peers, a current read or finality. Continue to acquire `release = submission.begin()`
inside the handler's `try` (it throws the current `message` when Save is not
available), retain the signed-operation reference, await local durable storage, and
finish the view refresh before calling `release?.()` exactly once in `finally`. That
final callback re-enables all eligible controls without another query or data
notification. `canRetry` is true only for a selected operation that the journal
actually stored (or that this page saved), and never for an excluded one. Disconnection
does not block **Save**: with no peer reachable, the signed attempt is stored locally
and materialized locally at once; peers receive it when the agent program or another
peer returns, so never gate Save on a peer. Retry of an uncertain operation stays
available for its exact retained original.

Do not move release ahead of refresh to force a data render. The current release
closure is not an operation token: an early call followed by a second call in
`finally` can clear another submission's working state. On errors preserve the
original operation; finishing this UI lifecycle does not cancel, retry or declare
the command accepted. Materialized outcomes remain revisable.

`shared/helpers/submission-state.mjs` deliberately has no peer or current-global-read gate. Use `shared/cli-lifetime.mjs`/owned signals for optional native process cleanup. Detaching a view cancels observation, not the durable proposal.

## 4. Ordinary schema and permission edits

The SQL starter's `initialize`, `addLabels`, and `grantBinWrites` commands submit the same canonical programs as data edits. Authorized DDL/DML/platform grants run through the same pinned interpretation and atomic rollback. There is no static schema digest, special initialization channel or mandatory code publication.

A late earlier DDL transaction can revise an already displayed SQL outcome. Do not dependency-sort DDL ahead of author time. Query the current catalog from each captured snapshot and adapt the next form/query. Existing column grants and approved tool schemas do not silently expand when columns appear. Keep creation-namespace/object ALTER/DROP/index/trigger permissions distinct from ordinary data writing and from the log's roles (checked in reducers with `ctx.can('writer')`, `ctx.can('administrator')` or `ctx.can('scope:<name>')`, and in SQL with `chronolog_can(...)`).

### Dry-run, guard and introspect

- **Dry-run first:** `session.simulate({ updates })` evaluates an operation against the current local state without signing, storing or sending it, and returns `{ ok, outcome, rejectionCode, rejectionDetail?, events, changedTopics, stateRoot }`. The inventory template runs it before **Store delete** and shows a rejection (such as `balance_changed`) instead of authoring. An accepted dry run is a preview only; late earlier work can still revise the signed operation's outcome, so keep its own precondition.
- **Guarded optimistic concurrency:** a `chronolog/sql` transaction carries read-only `preconditions` that record what the person reviewed (`based_on_row` against `_last_op_id`, `row_matches`, or an exact SQL check) and `postconditions`. A changed basis rejects at replay instead of overwriting.
- **SQL introspection:** inside `chronolog:sqlite`, `actor()`, `op_id()`, `operation_id()`, `op_time()`, `tx_visibility()`, `chronolog_can()`, `chronolog_topic()`, `chronolog_topic_last_op()`, `chronolog_op()`, `chronolog_author_last_op()` and `chronolog_topic_query()` read the current transaction and log, and the read-only virtual tables `chronolog_tx`, `chronolog_topics` and query-only `chronolog_history` expose them relationally. `random()`/`randomblob()` are disabled and `datetime('now')` is the operation's UTC `op_time()`, so every replica computes the same rows.
- **Capabilities:** `ctx.can`, `chronolog_can()`, `session.can` and `{kind: 'can'}` queries take one grammar: `reader`, `writer`, `administrator`, `publisher`, `member`, `guardian` or `scope:<name>`. The roster itself is `session.admission.roster()` (owner RPC `admission.roster`).
- **No dynamic code in reducers:** `eval` and `Function` throw `EvalError` (`DYNAMIC_CODE_DISABLED`); the QuickJS stack is a deterministic 276 frames, so keep reducers iterative.

## 5. Access posture, providers and reviewed media

History admission (closing author time behind a signed frontier or quorum) is not on the page log yet, so the kit has no history panel. `shared/helpers/governance.mjs` (`mountGovernanceBanner({ root, session })`) reads the page's `admission.state` and stays hidden on a private, end-to-end encrypted page; it says so when the page has no key groups (members only, not encrypted) or the owner's Hosted MCP is active. It is never a write gate.

Camera/file preview and analysis are separate stages. Keep explicit consent before sharing content with a named inference provider, permit cancellation, and let the person edit suggestions before a declared domain command. Missing agents disable only their tools/analysis. Session signals are disposable previews/progress; they do not persist domain state or establish exclusivity. Provisional claims are not authority for irreversible effects. See [reviewed input](AI_INPUT.md), [sensors](SENSORS.md), [signals](APPLICATION_SIGNALS.md), and optional `shared/ui/`/`shared/media/` modules.

## Full-duplex dashboards

For dashboards where an agent runs on a cloud server or home server and the user
opens the page on a phone, tablet or laptop, compose `shared/ui/dashboard.mjs`,
the page chat (`window.tendril.chat`; every card's "Ask" hands the card to it through `@tendriller/kit/ui/ask`) and `shared/helpers/dev-telemetry.mjs`. Live readings
travel as signals ([Live application signals](APPLICATION_SIGNALS.md)); on-demand or
larger answers use `shared/helpers/signal-request.mjs`.

```js
import { mountDashboardShell, mountMetricCard } from '@tendriller/kit/ui/dashboard';
import { mountDevTelemetry } from '@tendriller/kit/helpers/dev-telemetry';

const shell = mountDashboardShell(document.querySelector('#app'), { title: 'Home Server', session });
// "Ask" on the card opens the page chat about it: the agent gets { label: 'CPU Load', data: { value, unit, history, … } }
const cpuCard = mountMetricCard(shell.grid, { title: 'CPU Load', unit: '%' });
for await (const reading of session.signals.subscribe({ topics: ['metrics/cpu'], mode: 'latest', signal })) {
  cpuCard.update({ value: reading.payload.pct, fetchedAtMs: reading.payload.atMs });
}
const telemetry = mountDevTelemetry({ session, runtime: window.tendril });
```

Signals carry **zero durable Chronolog writes**. Reserve Chronolog commands for durable user
decisions, chat turns, and retained observations.

These are optional presentation/live-signal consumers, not a second persistence framework. Bind them to current coherent snapshots and explicitly approved agent scopes. No agent program is necessary for independent browser authoring.

## Real-time WebRTC calls, media & binary streams

For video/audio calls, screen sharing, or low-latency binary streams (`app:*` DataChannels) over direct WebRTC links between members (`attachment.rtc.connect(peerKey)` on both sides, or `owner.rtc` in a native agent; the call room opens them for you), check the [template catalog](https://cookbooks.tendriller.dev/) for optional starters or compose `shared/ui/call-room.mjs`, `shared/media/call-room.mjs`, and `shared/media/call-agent.mjs` (see the full [WebRTC media cookbook](WEBRTC_MEDIA.md)):

```js
// Browser: drop-in call UI with hair-check lobby, video grid, screen share,
// continuous on-device per-person captions, and explicit agent audio consent.
import { mountCallRoom } from '@tendriller/kit/ui/call-room';
const ui = await mountCallRoom({
  runtime: window.tendril, session, attachment,
  container: document.querySelector('#call-root'),
  transcription: 'model', persistTranscript: false, agentAudio: 'ask',
});

// Browser: a custom low-latency binary stream to another member. Both sides ask for the
// link; it rejects when no direct connection comes up (both stay on the page's log service).
await attachment.rtc.connect(otherMemberKey);
const peer = attachment.rtc.getPeer(otherMemberKey);
const telemetry = peer.streams.open('app:telemetry', { ordered: false, maxRetransmits: 0 });
peer.streams.onStream(incoming => { /* app:* streams the other side opens */ });

// Native agent: follow per-person transcripts (default), or audio over its own links.
import { followCall } from '@tendriller/kit/media/call-agent';
const agent = followCall(owner.session, {
  handle: 'notetaker', mode: 'transcript', // mode: 'audio' also needs rtc: owner.rtc
  onUtterance: u => console.log(`[${u.displayName}] ${u.text}`),
});
```

Call speakers (tiles, captions, notes, `utterance.displayName` in agents) are labelled with the page's member names (`session.members()[].displayName`); the call stores only author keys, and a member without a name shows as `Anonymous · <alias>`.

Direct peer links negotiate mid-session RTP tracks and `app:*` DataChannels in-band via W3C Perfect Negotiation; the call starts as a mesh over held links and moves to the page's SFU past six video senders or after a failed link, when the host has one; a participant no link reaches keeps page data, chat and on-device per-person transcripts, and the call shows it as *No direct connection*.

## On-device speech recognition from page code

Load the lazy voice module via `await window.tendril.loadVoice()` rather than bundling a second WASM model. All callers in a tab share one Cactus Whistle WASM worker pool, and microphone capture streams 16 kHz mono PCM directly via `AudioWorklet` (falling back to `MediaRecorder` only when `AudioWorklet` is unavailable):

```js
const { bindDictation, transcribeAudio } = await window.tendril.loadVoice();

// Drop-in dictation bound to a textarea (tap-to-toggle + hold-to-talk, dispatches 'input'):
const mic = bindDictation(window.tendril, document.querySelector('#notes'), {
  button: document.querySelector('#dictate-btn'),
  mode: 'append', // 'append' | 'replace'
  onStatus: status => { statusEl.textContent = status.message ?? ''; },
});

// One-shot transcription of an uploaded Blob/ArrayBuffer or 16 kHz Float32Array (no mic needed):
const { text } = await transcribeAudio(window.tendril, audioFile, { language: 'en-US' });
```

## Dedicated UIs per participant, role, or device (facets)

Publish multiple view modules over one Chronolog session with `facets.json` and `tendril.publication.mountFacets(...)`. Combine declarative `defaultFor` rules (role, form factor, participant, device), invite-link target views (`POST _tendril/links` with `view` or Share & invite → Target view):

```json
{
  "default": "workspace",
  "defaultFor": {
    "role:display": "kiosk",
    "role:guest+form:phone": "guest-mobile",
    "role:guest": "guest",
    "form:phone": "mobile"
  },
  "facets": [
    { "id": "workspace", "title": "Workspace", "module": "facets/workspace.mjs", "roles": ["owner"] },
    { "id": "guest", "title": "Guest", "module": "facets/guest.mjs", "roles": ["owner", "guest"] },
    { "id": "kiosk", "title": "Wallboard", "module": "facets/kiosk.mjs" }
  ]
}
```

```js
const facets = await window.tendril.publication.mountFacets(document.querySelector('#app'), {
  deviceId: session.status.deviceId,
  participantId: session.status.accountId,
  context: { session },
});
// Render switcher tabs from facets.visible() so role-scoped facets stay clean.
```
